import * as THREE from 'three';

import { CONFIG, MASK_TUNING } from '../config.js';
import { err } from '../utils/logger.js';
import { clamp } from '../utils/math.js';
import { prefersReducedMotion } from '../utils/motion.js';
import { disposeTree, FRAG_PRECISION_HEADER } from '../utils/three-helpers.js';

/**
 * MaskEngine — builds + animates the six mask presets on a shared face anchor.
 *
 * LIFECYCLE
 *   - setTarget(anchor, geometry) is called once after the AR / demo anchor exists.
 *   - applyPreset(id) swaps to a new preset, dissolving the previous in place.
 *   - update(dt, intensity) runs every frame from the owning engine.
 *   - dispose() releases per-preset resources + the media-query listener.
 *
 * GEOMETRY SHARING
 *   We re-use MindAR's live face geometry reference (renamed `faceClone` only
 *   for code-read clarity — there is no clone). Per-frame MindAR writes to
 *   `attributes.position` propagate to every mask mesh this way, keeping them
 *   tracked to the face. Meshes are flagged `__sharedGeometry = true` so our
 *   cleanup never calls `dispose()` on that geometry.
 *
 * REDUCED MOTION
 *   A `matchMedia` listener keeps `reducedMotion` live. Each preset's updater
 *   respects the flag and freezes or silences the most vestibular animations.
 */
export class MaskEngine {
    /**
     * @param {THREE.Scene} scene
     * @param {import('../core/AppState.js').AppState} state
     */
    constructor(scene, state) {
        this.scene = scene;
        this.state = state;
        /** @type {THREE.Group|null} */
        this.anchor = null;
        /** @type {THREE.BufferGeometry|null} */
        this.faceGeometry = null;
        /** @type {THREE.BufferGeometry|null} alias for shared live geometry */
        this.faceClone = null;
        /** @type {THREE.Group|null} */
        this.currentGroup = null;
        /** @type {THREE.Group|null} */
        this.dissolveGroup = null;
        /** @type {Array<(t: number, intensity: number) => void>} */
        this.updaters = [];
        this.time = 0;
        this.dissolveStart = 0;
        this.dissolveDuration = MASK_TUNING.dissolveMs;
        this.lowQuality = false;
        this.reducedMotion = prefersReducedMotion();
        // Cache DPR — only refreshed on resize / quality changes via setDpr().
        this.dpr = Math.min(window.devicePixelRatio || 1, CONFIG.performance.pixelRatioCap);

        // Reactively recompute reduced-motion preference.
        try {
            const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
            this._rmHandler = (e) => { this.reducedMotion = !!e.matches; };
            if (mq.addEventListener) mq.addEventListener('change', this._rmHandler);
            else if (mq.addListener) mq.addListener(this._rmHandler);
            this._rmMedia = mq;
        } catch (_) { /* older browsers */ }
    }

    /**
     * Set the target anchor (group where mask meshes live) and face geometry.
     *
     * IMPORTANT: we share the MindAR geometry directly so the per-frame position
     * updates MindAR writes to `attributes.position` propagate to every mask mesh.
     * A static clone would freeze the mask at its initial topology and break
     * face tracking. For presets that sample vertices into their own buffer
     * (Particle Storm, Neural Web edges), we derive from the shared geometry
     * at build-time — that's fine because MindAR transforms the anchor matrix
     * each frame, which positions the whole rig.
     */
    setTarget(anchorGroup, faceGeometry) {
        this.cleanup();
        this.anchor = anchorGroup;
        this.faceGeometry = faceGeometry;
        this.faceClone = faceGeometry;
        if (faceGeometry && !faceGeometry.attributes.normal) {
            try { faceGeometry.computeVertexNormals(); } catch (_) { }
        }
    }

    /** Clean up all mask contents. */
    cleanup() {
        if (this.currentGroup) disposeTree(this.currentGroup);
        if (this.dissolveGroup) disposeTree(this.dissolveGroup);
        this.currentGroup = null;
        this.dissolveGroup = null;
        this.updaters = [];
    }

    /** Full disposal — release media-query listener. (Shared geometry is owned by MindAR.) */
    dispose() {
        this.cleanup();
        this.faceClone = null;
        this.faceGeometry = null;
        try {
            if (this._rmMedia && this._rmHandler) {
                if (this._rmMedia.removeEventListener) this._rmMedia.removeEventListener('change', this._rmHandler);
                else if (this._rmMedia.removeListener) this._rmMedia.removeListener(this._rmHandler);
            }
        } catch (_) { }
        this._rmMedia = null; this._rmHandler = null;
    }

    /** Apply a preset by id, with dissolve transition from the previous preset. */
    applyPreset(presetId) {
        if (!this.anchor || !this.faceClone) return;
        const preset = CONFIG.masks.find(p => p.id === presetId);
        if (!preset) return;

        // Dissolve previous
        if (this.dissolveGroup) disposeTree(this.dissolveGroup);
        if (this.currentGroup) {
            this.dissolveGroup = this.currentGroup;
            this.dissolveStart = this.time;
        }
        // Fresh updaters for the new preset only.
        this.updaters = [];

        const group = new THREE.Group();
        group.name = `mask_${preset.id}`;
        group.userData.spawn = this.time;
        this.anchor.add(group);

        try {
            switch (preset.id) {
                case 'cipher': this.buildCipher(group, preset); break;
                case 'chrome': this.buildChrome(group, preset); break;
                case 'fractured': this.buildFractured(group, preset); break;
                case 'storm': this.buildStorm(group, preset); break;
                case 'holo': this.buildHolo(group, preset); break;
                case 'neural': this.buildNeural(group, preset); break;
            }
        } catch (e) {
            err('Mask build failed', preset.id, e);
        }
        this.currentGroup = group;
    }

    /* ── PRESET 1: CIPHER ─────────────────────────────────────────── */
    buildCipher(group, preset) {
        const RO = MASK_TUNING.renderOrder;
        const S = MASK_TUNING.scales;
        const baseMat = new THREE.MeshStandardMaterial({
            color: preset.secondary,
            metalness: 0.85,
            roughness: 0.35,
            emissive: 0x020308,
            emissiveIntensity: 0.4,
            transparent: true,
            opacity: 0.9,
        });
        const base = new THREE.Mesh(this.faceClone, baseMat);
        base.renderOrder = RO.base;
        base.userData.__sharedGeometry = true;
        group.add(base);

        const wireMat = new THREE.MeshBasicMaterial({
            color: preset.primary,
            wireframe: true,
            transparent: true,
            opacity: 0.55,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        });
        const wire = new THREE.Mesh(this.faceClone, wireMat);
        wire.renderOrder = RO.mid;
        wire.scale.setScalar(S.cipherWire);
        wire.userData.__sharedGeometry = true;
        group.add(wire);

        const glowMat = new THREE.MeshBasicMaterial({
            color: preset.primary,
            transparent: true,
            opacity: 0.08,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.BackSide,
        });
        const glow = new THREE.Mesh(this.faceClone, glowMat);
        glow.renderOrder = RO.bg;
        glow.scale.setScalar(S.cipherGlow);
        glow.userData.__sharedGeometry = true;
        group.add(glow);

        const bpm = CONFIG.app.heartbeatBpm;
        const omega = 2 * Math.PI * (bpm / 60);
        this.updaters.push((t, intensity) => {
            // 72 bpm heartbeat pulse. Reduced-motion: pin to steady midpoint.
            const beat = this.reducedMotion
                ? 0.35
                : Math.pow(0.5 + 0.5 * Math.sin(t * omega), 3);
            wireMat.opacity = (0.35 + beat * 0.45) * intensity;
            glowMat.opacity = (0.05 + beat * 0.12) * intensity;
            baseMat.emissiveIntensity = 0.3 + beat * 0.5 * intensity;
        });
    }

    /* ── PRESET 2: LIQUID CHROME ──────────────────────────────────── */
    buildChrome(group, preset) {
        const RO = MASK_TUNING.renderOrder;
        const S = MASK_TUNING.scales;
        const mat = new THREE.MeshPhysicalMaterial({
            color: 0xffffff,
            metalness: 1.0,
            roughness: 0.04,
            iridescence: 1.0,
            iridescenceIOR: 1.35,
            iridescenceThicknessRange: [100, 800],
            clearcoat: 1.0,
            clearcoatRoughness: 0.02,
            transmission: 0.35,
            thickness: 0.5,
            ior: 1.45,
            reflectivity: 1.0,
            envMapIntensity: 1.1,
            transparent: true,
            opacity: 0.92,
        });
        const mesh = new THREE.Mesh(this.faceClone, mat);
        mesh.renderOrder = RO.base;
        mesh.userData.__sharedGeometry = true;
        group.add(mesh);

        // Faint rim highlight
        const rimMat = new THREE.MeshBasicMaterial({
            color: preset.secondary,
            transparent: true,
            opacity: 0.12,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.BackSide,
        });
        const rim = new THREE.Mesh(this.faceClone, rimMat);
        rim.renderOrder = RO.bg;
        rim.scale.setScalar(S.chromeRim);
        rim.userData.__sharedGeometry = true;
        group.add(rim);

        // Pre-allocated thickness tuple to avoid GC churn.
        const thicknessBuf = [100, 400];
        this.updaters.push((t, intensity) => {
            const slow = this.reducedMotion ? 0 : t;
            mat.iridescence = 0.8 + 0.2 * Math.sin(slow * 0.4);
            thicknessBuf[1] = 400 + 400 * Math.sin(slow * 0.3);
            mat.iridescenceThicknessRange = thicknessBuf;
            rimMat.opacity = 0.08 + 0.1 * intensity;
        });
    }

    /* ── PRESET 3: FRACTURED ──────────────────────────────────────── */
    buildFractured(group, preset) {
        const RO = MASK_TUNING.renderOrder;
        const S = MASK_TUNING.scales;
        const primary = new THREE.Color(preset.primary);
        const secondary = new THREE.Color(preset.secondary);
        const uniforms = {
            uTime: { value: 0 },
            uPrimary: { value: primary },
            uSecondary: { value: secondary },
            uIntensity: { value: 1 },
            uCrackDensity: { value: 4.8 },
        };
        const shaderMat = new THREE.ShaderMaterial({
            uniforms,
            transparent: true,
            blending: THREE.NormalBlending,
            vertexShader: /* glsl */`
                varying vec3 vNormal;
                varying vec2 vUv;
                void main() {
                    vNormal = normalize(normalMatrix * normal);
                    vUv = uv;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
            `,
            fragmentShader: FRAG_PRECISION_HEADER + /* glsl */`
                varying vec3 vNormal;
                varying vec2 vUv;
                uniform float uTime;
                uniform vec3 uPrimary;
                uniform vec3 uSecondary;
                uniform float uIntensity;
                uniform float uCrackDensity;

                vec2 hash22(vec2 p) {
                    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
                    return fract(sin(p) * 43758.5453);
                }

                // F2 - F1 Voronoi edge distance.
                float voronoiEdge(vec2 uv) {
                    vec2 i = floor(uv);
                    vec2 f = fract(uv);
                    float f1 = 10.0, f2 = 10.0;
                    for (int y = -1; y <= 1; y++) {
                        for (int x = -1; x <= 1; x++) {
                            vec2 n = vec2(float(x), float(y));
                            vec2 r = n + hash22(i + n) - f;
                            float d = dot(r, r);
                            if (d < f1) { f2 = f1; f1 = d; }
                            else if (d < f2) { f2 = d; }
                        }
                    }
                    return sqrt(f2) - sqrt(f1);
                }

                void main() {
                    vec2 uv = vUv * uCrackDensity;
                    uv.y += uTime * 0.05;
                    float edge = voronoiEdge(uv);
                    float crack = 1.0 - smoothstep(0.0, 0.06, edge);
                    float plasma = pow(crack, 2.0);

                    // Base obsidian shaded by camera-facing normal.
                    vec3 base = uSecondary * (0.25 + 0.25 * clamp(vNormal.z, 0.0, 1.0));

                    // Pulsing plasma glow through cracks.
                    float pulse = 0.6 + 0.4 * sin(uTime * 4.0 + uv.x * 6.0 + uv.y * 6.0);
                    vec3 plasmaCol = uPrimary * pulse * 2.2;

                    // Fresnel rim.
                    float fres = pow(1.0 - abs(vNormal.z), 2.5);

                    vec3 color = mix(base, plasmaCol, plasma * uIntensity);
                    color += uPrimary * fres * 0.4 * uIntensity;
                    float alpha = 0.9 + plasma * 0.1;
                    gl_FragColor = vec4(color, alpha);
                }
            `,
        });
        const mesh = new THREE.Mesh(this.faceClone, shaderMat);
        mesh.renderOrder = RO.base;
        mesh.userData.__sharedGeometry = true;
        group.add(mesh);

        // Secondary additive plasma halo.
        const haloMat = new THREE.MeshBasicMaterial({
            color: preset.primary,
            transparent: true,
            opacity: 0.15,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.BackSide,
        });
        const halo = new THREE.Mesh(this.faceClone, haloMat);
        halo.renderOrder = RO.glow;
        halo.scale.setScalar(S.fracturedHalo);
        halo.userData.__sharedGeometry = true;
        group.add(halo);

        this.updaters.push((t, intensity) => {
            // Freeze time advance under reduced-motion (keeps static plasma look).
            uniforms.uTime.value = this.reducedMotion ? 0 : t;
            uniforms.uIntensity.value = intensity;
            haloMat.opacity = 0.1 + intensity * 0.25;
        });
    }

    /* ── PRESET 4: PARTICLE STORM ─────────────────────────────────── */
    buildStorm(group, preset) {
        const RO = MASK_TUNING.renderOrder;
        const srcGeom = this.faceClone;
        const srcPos = srcGeom.getAttribute('position');
        const srcNormal = srcGeom.getAttribute('normal');
        const srcCount = srcPos.count;
        const multiplier = this.lowQuality
            ? MASK_TUNING.stormMultiplier.low
            : MASK_TUNING.stormMultiplier.high;
        const count = Math.max(1, srcCount * multiplier);

        const positions = new Float32Array(count * 3);
        const normals = new Float32Array(count * 3);
        const seeds = new Float32Array(count);
        for (let i = 0; i < count; i++) {
            const srcIdx = Math.floor(i / multiplier);
            positions[i * 3 + 0] = srcPos.getX(srcIdx);
            positions[i * 3 + 1] = srcPos.getY(srcIdx);
            positions[i * 3 + 2] = srcPos.getZ(srcIdx);
            if (srcNormal) {
                normals[i * 3 + 0] = srcNormal.getX(srcIdx);
                normals[i * 3 + 1] = srcNormal.getY(srcIdx);
                normals[i * 3 + 2] = srcNormal.getZ(srcIdx);
            }
            seeds[i] = Math.random();
        }
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
        geom.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));

        const basePointSize = this.dpr * 2.5;
        const uniforms = {
            uTime: { value: 0 },
            uSize: { value: basePointSize },
            uColorA: { value: new THREE.Color(preset.primary) },
            uColorB: { value: new THREE.Color(preset.secondary) },
            uIntensity: { value: 1 },
            uReducedMotion: { value: this.reducedMotion ? 1.0 : 0.0 },
        };
        const shaderMat = new THREE.ShaderMaterial({
            uniforms,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            vertexShader: /* glsl */`
                attribute float aSeed;
                varying float vSeed;
                varying float vLife;
                uniform float uTime;
                uniform float uSize;
                uniform float uReducedMotion;
                void main() {
                    vSeed = aSeed;
                    float motion = 1.0 - uReducedMotion;
                    float phase = fract(uTime * 0.35 + aSeed);
                    // Under reduced-motion, lock at static seeded offset — no animation.
                    float staticPhase = aSeed;
                    float eff = mix(phase, staticPhase, uReducedMotion);
                    vLife = eff;
                    vec3 offset = normal * (0.006 + 0.06 * eff);
                    offset += vec3(
                        sin(uTime * 1.6 + aSeed * 28.0) * 0.004,
                        cos(uTime * 1.3 + aSeed * 14.0) * 0.004,
                        sin(uTime * 2.1 + aSeed * 34.0) * 0.004
                    ) * motion;
                    vec3 pos = position + offset;
                    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
                    gl_Position = projectionMatrix * mv;
                    gl_PointSize = uSize * (1.6 - eff) * (200.0 / max(0.001, -mv.z));
                }
            `,
            fragmentShader: FRAG_PRECISION_HEADER + /* glsl */`
                varying float vSeed;
                varying float vLife;
                uniform vec3 uColorA;
                uniform vec3 uColorB;
                uniform float uIntensity;
                void main() {
                    vec2 c = gl_PointCoord - 0.5;
                    float r = length(c);
                    if (r > 0.5) discard;
                    float a = smoothstep(0.5, 0.0, r);
                    vec3 col = mix(uColorA, uColorB, vSeed);
                    col *= (1.2 - vLife);
                    gl_FragColor = vec4(col * uIntensity, a * (1.0 - vLife) * uIntensity);
                }
            `,
        });
        const points = new THREE.Points(geom, shaderMat);
        points.frustumCulled = false;
        points.renderOrder = RO.glow;
        group.add(points);

        // Subtle silhouette under the storm.
        const silMat = new THREE.MeshBasicMaterial({
            color: preset.secondary,
            transparent: true,
            opacity: 0.18,
            depthWrite: false,
        });
        const sil = new THREE.Mesh(this.faceClone, silMat);
        sil.renderOrder = RO.base;
        sil.userData.__sharedGeometry = true;
        group.add(sil);

        this.updaters.push((t, intensity) => {
            uniforms.uTime.value = t;
            uniforms.uIntensity.value = intensity;
            // Size scales with intensity only — DPR cached.
            uniforms.uSize.value = basePointSize * (0.6 + intensity * 0.8);
            uniforms.uReducedMotion.value = this.reducedMotion ? 1.0 : 0.0;
            silMat.opacity = 0.12 + intensity * 0.2;
        });
    }

    /* ── PRESET 5: HOLOGRAPHIC FOIL ───────────────────────────────── */
    buildHolo(group, preset) {
        const RO = MASK_TUNING.renderOrder;
        const S = MASK_TUNING.scales;
        const uniforms = {
            uTime: { value: 0 },
            uIntensity: { value: 1 },
        };
        const shaderMat = new THREE.ShaderMaterial({
            uniforms,
            transparent: true,
            vertexShader: /* glsl */`
                varying vec3 vNormal;
                varying vec3 vView;
                varying vec2 vUv;
                void main() {
                    vec4 mv = modelViewMatrix * vec4(position, 1.0);
                    vNormal = normalize(normalMatrix * normal);
                    vView = normalize(-mv.xyz);
                    vUv = uv;
                    gl_Position = projectionMatrix * mv;
                }
            `,
            fragmentShader: FRAG_PRECISION_HEADER + /* glsl */`
                varying vec3 vNormal;
                varying vec3 vView;
                varying vec2 vUv;
                uniform float uTime;
                uniform float uIntensity;
                void main() {
                    float ndv = clamp(dot(vNormal, vView), 0.0, 1.0);
                    float fres = pow(1.0 - ndv, 2.0);
                    float phase = fres * 6.28318 + uTime * 0.8 + vUv.y * 5.0 + vUv.x * 3.0;
                    vec3 hue = 0.5 + 0.5 * cos(phase + vec3(0.0, 2.094, 4.188));
                    vec3 base = hue;
                    // Oil-slick band shift.
                    float band = 0.5 + 0.5 * sin(phase * 2.0);
                    base = mix(base, 1.0 - base, band * 0.3);
                    // Reinforce rim.
                    base += vec3(1.0) * fres * 0.3;
                    float alpha = 0.85 + fres * 0.15;
                    gl_FragColor = vec4(base * (0.7 + 0.3 * uIntensity), alpha);
                }
            `,
        });
        const mesh = new THREE.Mesh(this.faceClone, shaderMat);
        mesh.renderOrder = RO.base;
        mesh.userData.__sharedGeometry = true;
        group.add(mesh);

        // Faint specular highlight layer.
        const specMat = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            transparent: true,
            opacity: 0.1,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        });
        const spec = new THREE.Mesh(this.faceClone, specMat);
        spec.renderOrder = RO.mid;
        spec.scale.setScalar(S.holoSpec);
        spec.userData.__sharedGeometry = true;
        group.add(spec);

        this.updaters.push((t, intensity) => {
            uniforms.uTime.value = this.reducedMotion ? 0 : t;
            uniforms.uIntensity.value = intensity;
            specMat.opacity = 0.06 + intensity * 0.12;
        });
    }

    /* ── PRESET 6: NEURAL WEB ────────────────────────────────────── */
    buildNeural(group, preset) {
        const RO = MASK_TUNING.renderOrder;
        const S = MASK_TUNING.scales;
        // Base dark shell.
        const baseMat = new THREE.MeshBasicMaterial({
            color: preset.secondary,
            transparent: true,
            opacity: 0.25,
            depthWrite: false,
        });
        const base = new THREE.Mesh(this.faceClone, baseMat);
        base.renderOrder = RO.base;
        base.userData.__sharedGeometry = true;
        group.add(base);

        // Edges — EdgesGeometry creates its OWN buffer; it does NOT track the live face.
        // Acceptable trade-off: the neural lattice stays visible even as the face wobbles,
        // and it still rides the anchor's transform.
        const edgeGeom = new THREE.EdgesGeometry(this.faceClone, 1);

        const uniforms = {
            uTime: { value: 0 },
            uColor: { value: new THREE.Color(preset.primary) },
            uIntensity: { value: 1 },
        };
        const lineMat = new THREE.ShaderMaterial({
            uniforms,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            vertexShader: /* glsl */`
                varying float vDist;
                void main() {
                    // Spatial seed derived from vertex position — deterministic dash flow.
                    vDist = position.x * 2.17 + position.y * 1.63 + position.z * 1.91;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
            `,
            fragmentShader: FRAG_PRECISION_HEADER + /* glsl */`
                varying float vDist;
                uniform float uTime;
                uniform vec3 uColor;
                uniform float uIntensity;
                void main() {
                    float flow = fract(vDist * 8.0 - uTime * 0.9);
                    float packet = smoothstep(0.75, 1.0, flow) - smoothstep(0.0, 0.05, fract(flow + 0.01));
                    float base = 0.35;
                    float a = base + packet * 2.0;
                    gl_FragColor = vec4(uColor * (0.8 + 1.2 * packet) * uIntensity, clamp(a, 0.0, 1.0));
                }
            `,
        });
        const lines = new THREE.LineSegments(edgeGeom, lineMat);
        lines.renderOrder = RO.glow;
        lines.scale.setScalar(S.neuralLines);
        group.add(lines);

        // Pulse wave: expanding transparent sphere.
        const pulseGeom = new THREE.SphereGeometry(0.05, 24, 16);
        const pulseMat = new THREE.MeshBasicMaterial({
            color: preset.primary,
            transparent: true,
            opacity: 0,
            wireframe: true,
            depthWrite: false,
        });
        const pulse = new THREE.Mesh(pulseGeom, pulseMat);
        pulse.renderOrder = RO.overlay;
        group.add(pulse);

        this.updaters.push((t, intensity) => {
            uniforms.uTime.value = this.reducedMotion ? 0 : t;
            uniforms.uIntensity.value = intensity;
            if (this.reducedMotion) {
                pulse.scale.setScalar(1);
                pulseMat.opacity = 0.15 * intensity;
            } else {
                const phase = (t % 2) / 2;
                const scale = 0.04 + phase * 0.35;
                pulse.scale.setScalar(scale / 0.05);
                pulseMat.opacity = (1 - phase) * 0.35 * intensity;
            }
        });
    }

    /* ── PER-FRAME UPDATE ─────────────────────────────────────────── */
    /**
     * @param {number} dt seconds
     * @param {number} intensity 0..1
     */
    update(dt, intensity) {
        // Clamp dt to avoid huge jumps after tab-switch.
        const safeDt = clamp(dt, 0, 0.1);
        this.time += safeDt;
        // Dissolve animation (fade + scale outward).
        if (this.dissolveGroup) {
            const age = (this.time - this.dissolveStart) * 1000;
            const t = Math.min(1, age / this.dissolveDuration);
            const s = 1 + t * 0.15;
            this.dissolveGroup.scale.setScalar(s);
            this.dissolveGroup.traverse(o => {
                const material = o.material;
                if (!material) return;
                const mats = Array.isArray(material) ? material : [material];
                for (const m of mats) {
                    if (!m || m.opacity === undefined) continue;
                    if (m.userData.__startOpacity === undefined) {
                        m.userData.__startOpacity = m.opacity ?? 1;
                    }
                    m.transparent = true;
                    m.opacity = Math.max(0, m.userData.__startOpacity * (1 - t));
                }
            });
            if (t >= 1) {
                disposeTree(this.dissolveGroup);
                this.dissolveGroup = null;
            }
        }
        // Spawn animation.
        if (this.currentGroup) {
            const age = this.time - (this.currentGroup.userData.spawn || 0);
            const t = Math.min(1, age * (1000 / this.dissolveDuration));
            const s = 0.94 + t * 0.06;
            this.currentGroup.scale.setScalar(s);
        }
        // Run preset updaters.
        for (const fn of this.updaters) {
            try { fn(this.time, intensity); } catch (e) { err('updater', e); }
        }
    }

    /** Refresh cached DPR (call on resize or pixel-ratio change). */
    setDpr(dpr) {
        if (dpr && dpr > 0) this.dpr = dpr;
    }

    /** Called on quality downgrade. Rebuilds the Storm preset only if active. */
    setLowQuality(low) {
        if (this.lowQuality === low) return;
        this.lowQuality = low;
        if (this.currentGroup && this.state.data.preset === 'storm') {
            this.applyPreset('storm');
        }
    }
}
