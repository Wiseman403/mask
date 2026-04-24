import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import { CONFIG } from '../config.js';
import { err } from '../utils/logger.js';
import { clamp } from '../utils/math.js';
import { disposeTree } from '../utils/three-helpers.js';
import { buildComposer } from '../render/composer.js';
import { MaskEngine } from '../render/MaskEngine.js';

/**
 * DemoEngine — WebGL fallback with a procedurally-displaced head proxy.
 *
 * Used when MindAR fails to load, camera permission is denied, or the user
 * toggles demo mode manually. OrbitControls spins the head so every mask
 * preset is visible end-to-end without a face.
 */
export class DemoEngine {
    /**
     * @param {HTMLElement} container
     * @param {import('../core/AppState.js').AppState} state
     */
    constructor(container, state) {
        this.container = container;
        this.state = state;
        this.renderer = null;
        this.scene = null;
        this.camera = null;
        this.composer = null;
        this.bloomPass = null;
        this.rgbPass = null;
        this.filmPass = null;
        this.controls = null;
        this.running = false;
        this.lastTick = 0;
        /** @type {MaskEngine|null} */
        this.maskEngine = null;
        /** @type {((data: {renderMs: number, confidence: number}) => void) | null} */
        this.onFrame = null;
        /** @type {(() => void) | null} */
        this.onFaceFirstLock = null;
        this.hasLocked = false;
        this.head = null;
        this.lightRig = null;
        /** @type {{alpha:number, beta:number, gamma:number} | null} */
        this.orientation = null;
        this._grid = null;
    }

    init() {
        this.renderer = new THREE.WebGLRenderer({
            antialias: true,
            alpha: false,
            powerPreference: 'high-performance',
        });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, CONFIG.performance.pixelRatioCap));
        this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.05;
        this.container.innerHTML = '';
        this.container.appendChild(this.renderer.domElement);

        this.scene = new THREE.Scene();
        this.scene.fog = new THREE.FogExp2(0x050710, 0.3);
        this.camera = new THREE.PerspectiveCamera(
            40,
            this.container.clientWidth / this.container.clientHeight,
            0.1,
            100,
        );
        this.camera.position.set(0, 0, 3.2);

        // Lights.
        this.lightRig = new THREE.Group();
        this.scene.add(this.lightRig);
        this.lightRig.add(new THREE.AmbientLight(0x334455, 0.4));
        const key = new THREE.DirectionalLight(0xffffff, 1.0);
        key.position.set(1, 1.2, 2);
        this.lightRig.add(key);
        const rim = new THREE.PointLight(CONFIG.palette.cyan, 3, 6);
        rim.position.set(-1.5, 0.5, -1.5);
        this.lightRig.add(rim);
        const fill = new THREE.PointLight(CONFIG.palette.magenta, 2, 6);
        fill.position.set(1.3, -0.6, -1);
        this.lightRig.add(fill);

        // Parametric head proxy.
        const headGeom = this.buildHeadGeometry();
        const headMesh = new THREE.Mesh(headGeom, new THREE.MeshBasicMaterial({ visible: false }));
        this.scene.add(headMesh);
        this.head = headMesh;

        // Mask engine attaches to the head proxy.
        this.maskEngine = new MaskEngine(this.scene, this.state);
        this.maskEngine.setTarget(headMesh, headGeom);
        this.maskEngine.applyPreset(this.state.data.preset);

        // Post-fx composer.
        const fx = buildComposer(this.renderer, this.scene, this.camera, this.state.data.settings);
        this.composer = fx.composer;
        this.bloomPass = fx.bloomPass;
        this.rgbPass = fx.rgbPass;
        this.filmPass = fx.filmPass;

        // Orbit controls.
        this.controls = new OrbitControls(this.camera, this.renderer.domElement);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.08;
        this.controls.enablePan = false;
        this.controls.minDistance = 2.2;
        this.controls.maxDistance = 5;
        this.controls.autoRotate = true;
        this.controls.autoRotateSpeed = 0.6;

        // Ground grid.
        const grid = new THREE.GridHelper(10, 20, CONFIG.palette.cyan, 0x112030);
        grid.position.y = -1.2;
        grid.material.transparent = true;
        grid.material.opacity = 0.25;
        this.scene.add(grid);
        this._grid = grid;

        this.hasLocked = false;
    }

    /** Subdivided icosahedron sculpted into a head silhouette + 3D noise displacement. */
    buildHeadGeometry() {
        const geom = new THREE.IcosahedronGeometry(1.0, 4);
        const pos = geom.attributes.position;
        const tmp = new THREE.Vector3();
        for (let i = 0; i < pos.count; i++) {
            tmp.set(pos.getX(i), pos.getY(i), pos.getZ(i));
            const y = tmp.y;
            let r = 1.0;
            // Narrower at top & bottom, wider in middle.
            r *= 1 - Math.pow(Math.max(0, y - 0.4) / 0.6, 2) * 0.35;
            r *= 1 - Math.pow(Math.max(0, -y - 0.5) / 0.5, 2) * 0.3;
            const x = tmp.x * r * 0.85;
            const yy = tmp.y * 1.2 + (y < -0.3 ? 0.08 : 0);
            const z = tmp.z * r * 1.05 + (y < -0.1 ? 0.05 : 0);
            // Noise displacement.
            const n = (
                Math.sin(tmp.x * 7 + tmp.y * 3.2) +
                Math.sin(tmp.y * 5 - tmp.z * 4.1) +
                Math.sin(tmp.z * 6 + tmp.x * 2)
            ) / 3;
            const d = 1 + n * 0.04;
            pos.setXYZ(i, x * d, yy * d, z * d);
        }
        geom.computeVertexNormals();
        geom.computeBoundingSphere();
        return geom;
    }

    start() {
        if (this.running) return;
        if (!this.renderer) this.init();
        this.running = true;
        this.lastTick = performance.now();
        this.renderer.setAnimationLoop(() => this.frame());
    }

    frame() {
        if (!this.running || !this.renderer) return;
        const now = performance.now();
        const dt = (now - this.lastTick) / 1000;
        this.lastTick = now;
        if (this.controls) this.controls.update();
        // Rotate light rig gently if orientation provided.
        if (this.lightRig && this.orientation) {
            const beta = (this.orientation.beta || 0) * Math.PI / 180;
            const gamma = (this.orientation.gamma || 0) * Math.PI / 180;
            this.lightRig.rotation.y = clamp(gamma * 0.3, -0.5, 0.5);
            this.lightRig.rotation.x = clamp(beta * 0.2, -0.5, 0.5);
        }
        if (this.maskEngine) this.maskEngine.update(dt, this.state.data.intensity);
        if (!this.hasLocked) {
            this.hasLocked = true;
            if (this.onFaceFirstLock) this.onFaceFirstLock();
            this.state.set({ faceDetected: true });
        }
        const t0 = performance.now();
        try {
            this.composer.render();
        } catch (e) {
            err('demo composer.render', e);
        }
        const rMs = performance.now() - t0;
        if (this.onFrame) this.onFrame({ renderMs: rMs, confidence: 1.0 });
    }

    setPreset(id) { if (this.maskEngine) this.maskEngine.applyPreset(id); }

    setSettings(s) {
        if (this.bloomPass) this.bloomPass.enabled = !!s.bloom;
        if (this.rgbPass) this.rgbPass.enabled = !!s.rgbshift;
        if (this.filmPass) this.filmPass.enabled = !!s.film;
    }

    /** Demo doesn't need mirror — preserved for interface parity with AREngine. */
    setMirror(_) { /* noop */ }

    setOrientation(o) { this.orientation = o; }

    resize() {
        if (!this.renderer) return;
        const w = this.container.clientWidth;
        const h = this.container.clientHeight;
        if (!w || !h) return;
        this.renderer.setSize(w, h, false);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        const dpr = this.renderer.getPixelRatio();
        if (this.composer) {
            this.composer.setSize(w, h);
            this.composer.setPixelRatio(dpr);
        }
        if (this.maskEngine) this.maskEngine.setDpr(dpr);
    }

    downgrade() {
        if (this.renderer) this.renderer.setPixelRatio(CONFIG.performance.pixelRatioLow);
        if (this.bloomPass) this.bloomPass.enabled = false;
        if (this.maskEngine) this.maskEngine.setLowQuality(true);
        this.resize();
    }

    upgrade() {
        if (this.renderer) this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, CONFIG.performance.pixelRatioCap));
        if (this.bloomPass && this.state.data.settings.bloom) this.bloomPass.enabled = true;
        if (this.maskEngine) this.maskEngine.setLowQuality(false);
        this.resize();
    }

    stop() {
        this.running = false;
        if (this.renderer) {
            try { this.renderer.setAnimationLoop(null); } catch (_) { }
        }
    }

    dispose() {
        this.stop();
        if (this.controls) {
            try { this.controls.dispose(); } catch (_) { }
            this.controls = null;
        }
        if (this.maskEngine) { this.maskEngine.dispose(); this.maskEngine = null; }
        if (this.head) { disposeTree(this.head); this.head = null; }
        if (this._grid) { disposeTree(this._grid); this._grid = null; }
        if (this.lightRig && this.lightRig.parent) {
            this.lightRig.parent.remove(this.lightRig);
            this.lightRig = null;
        }
        if (this.composer) {
            try { this.composer.dispose?.(); } catch (_) { }
            this.composer = null;
        }
        if (this.renderer) {
            try { this.renderer.dispose(); } catch (_) { }
            try { this.renderer.forceContextLoss?.(); } catch (_) { }
            if (this.renderer.domElement?.parentNode) {
                this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
            }
            this.renderer = null;
        }
        this.scene = null; this.camera = null;
        this.bloomPass = this.rgbPass = this.filmPass = null;
        while (this.container.firstChild) this.container.removeChild(this.container.firstChild);
    }

    getRenderer() { return this.renderer; }
    getVideo() { return null; }
}
