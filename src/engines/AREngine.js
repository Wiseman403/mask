import * as THREE from 'three';

import { CONFIG } from '../config.js';
import { warn, err } from '../utils/logger.js';
import { clamp } from '../utils/math.js';
import { errMsg } from '../utils/errors.js';
import { disposeTree } from '../utils/three-helpers.js';
import { buildComposer } from '../render/composer.js';
import { makeVideoBackground } from '../render/videoBackground.js';
import { MaskEngine } from '../render/MaskEngine.js';

/**
 * AREngine — wraps MindAR's face tracker + Three.js composer + MaskEngine.
 *
 * Lifecycle: init() → start() → (frame loop) → stop() / dispose().
 * `start()` and `stop()` are idempotent; concurrent calls are rejected by
 * `starting`/`stopping` guards so double-clicks never leak two MindAR sessions.
 *
 * MindAR is a UMD bundle loaded at boot; by the time init() runs,
 * `window.MINDAR.FACE` must be available (the App checks this).
 */
export class AREngine {
    /**
     * @param {HTMLElement} container
     * @param {import('../core/AppState.js').AppState} state
     * @param {import('../services/NotificationSystem.js').NotificationSystem} notify
     */
    constructor(container, state, notify) {
        this.container = container;
        this.state = state;
        this.notify = notify;
        this.mindarThree = null;
        this.composer = null;
        this.bloomPass = null;
        this.rgbPass = null;
        this.filmPass = null;
        /** @type {MaskEngine|null} */
        this.maskEngine = null;
        this.running = false;
        this.starting = false;
        this.stopping = false;
        this.lastTick = 0;
        this.lastFaceSeen = 0;
        /** @type {((data: {renderMs: number, confidence: number}) => void) | null} */
        this.onFrame = null;
        /** @type {(() => void) | null} */
        this.onFaceFirstLock = null;
        this.hasLocked = false;
        this.videoBg = null;
        this.anchor = null;
        this.faceMesh = null;
        /** @type {AbortController | null} */
        this.abort = null;
        this.lightRig = null;
        /** @type {{alpha:number, beta:number, gamma:number} | null} */
        this.orientation = null;
        // Cached scratch objects (avoid per-frame allocations).
        this._sizeVec = new THREE.Vector2();
    }

    async init() {
        if (!(window.MINDAR && window.MINDAR.FACE)) {
            throw new Error('MindAR face module not available');
        }
        const { MindARThree } = window.MINDAR.FACE;
        this.mindarThree = new MindARThree({
            container: this.container,
            shouldFaceUser: this.state.data.facing === 'user',
        });
        const { renderer, scene } = this.mindarThree;
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, CONFIG.performance.pixelRatioCap));
        scene.background = null;

        // Lighting rig — key + cyan rim + magenta fill + ambient.
        this.lightRig = new THREE.Group();
        this.lightRig.add(new THREE.AmbientLight(0x334455, 0.4));
        const key = new THREE.DirectionalLight(0xffffff, 1.1);
        key.position.set(0.5, 0.8, 1.2);
        this.lightRig.add(key);
        const rim = new THREE.PointLight(CONFIG.palette.cyan, 1.6, 3);
        rim.position.set(-0.8, 0.4, -0.6);
        this.lightRig.add(rim);
        const fill = new THREE.PointLight(CONFIG.palette.magenta, 1.0, 3);
        fill.position.set(0.8, -0.4, -0.4);
        this.lightRig.add(fill);
        scene.add(this.lightRig);

        // Anchor + face mesh.
        this.anchor = this.mindarThree.addAnchor(CONFIG.ar.landmarkIndex);
        this.faceMesh = this.mindarThree.addFaceMesh();
        // Suppress MindAR's default white face mesh material without removing the mesh
        // (we still need it as a tracking anchor).
        if (this.faceMesh.material) {
            const raw = this.faceMesh.material;
            const mats = Array.isArray(raw) ? raw : [raw];
            mats.forEach(mm => {
                if (!mm) return;
                mm.transparent = true;
                mm.opacity = 0;
                mm.colorWrite = false;
                mm.depthWrite = false;
            });
        }
        scene.add(this.faceMesh);

        // Mask engine attaches to the face mesh.
        this.maskEngine = new MaskEngine(scene, this.state);
        this.maskEngine.setTarget(this.faceMesh, this.faceMesh.geometry);
        this.maskEngine.applyPreset(this.state.data.preset);
    }

    /**
     * Start the camera + animation loop. Idempotent — concurrent callers bail
     * out via `starting`/`running` guards so we never leak MindAR sessions.
     */
    async start() {
        if (this.running || this.starting) {
            warn('AREngine.start ignored: already running/starting');
            return;
        }
        this.starting = true;
        try {
            if (!this.mindarThree) await this.init();
            this.abort = new AbortController();
            try {
                await this.mindarThree.start();
            } catch (e) {
                throw new Error(`Camera start failed: ${errMsg(e)}`);
            }
            // After start, the video element exists.
            const video = this.mindarThree.video;
            this.videoBg = makeVideoBackground(video, this.state.data.mirror);
            this.mindarThree.scene.add(this.videoBg.mesh);
            // Build composer (after renderer exists + size known).
            const fx = buildComposer(
                this.mindarThree.renderer,
                this.mindarThree.scene,
                this.mindarThree.camera,
                this.state.data.settings,
            );
            this.composer = fx.composer;
            this.bloomPass = fx.bloomPass;
            this.rgbPass = fx.rgbPass;
            this.filmPass = fx.filmPass;

            // Override MindAR's animation loop to drive our composer.
            this.running = true;
            this.lastTick = performance.now();
            this.mindarThree.renderer.setAnimationLoop(() => this.frame());

            this.resize();
        } finally {
            this.starting = false;
        }
    }

    frame() {
        if (!this.running || !this.mindarThree) return;
        const now = performance.now();
        const dt = (now - this.lastTick) / 1000;
        this.lastTick = now;

        // Video aspect — reuse scratch Vector2.
        if (this.videoBg) {
            const v = this.mindarThree.video;
            if (v?.videoWidth && v?.videoHeight) {
                this.videoBg.uniforms.uVideoAspect.value = v.videoWidth / v.videoHeight;
            }
            const s = this.mindarThree.renderer.getSize(this._sizeVec);
            if (s.y > 0) this.videoBg.uniforms.uScreenAspect.value = s.x / s.y;
            this.videoBg.uniforms.uMirror.value = this.state.data.mirror ? 1 : 0;
        }

        // Face detection status.
        const faceVisible = this.faceMesh?.visible === true;
        const confidence = faceVisible ? 0.9 : 0;
        if (faceVisible) {
            this.lastFaceSeen = now;
            if (!this.hasLocked) {
                this.hasLocked = true;
                if (this.onFaceFirstLock) this.onFaceFirstLock();
            }
            if (!this.state.data.faceDetected) this.state.set({ faceDetected: true });
        } else if (this.state.data.faceDetected && now - this.lastFaceSeen > CONFIG.app.faceLostGraceMs) {
            this.state.set({ faceDetected: false });
        }

        if (this.maskEngine) this.maskEngine.update(dt, this.state.data.intensity);

        // Orientation lights.
        if (this.lightRig && this.orientation) {
            const beta = (this.orientation.beta || 0) * Math.PI / 180;
            const gamma = (this.orientation.gamma || 0) * Math.PI / 180;
            this.lightRig.rotation.y = clamp(gamma * 0.3, -0.5, 0.5);
            this.lightRig.rotation.x = clamp(beta * 0.2, -0.5, 0.5);
        }

        const t0 = performance.now();
        try {
            this.composer.render();
        } catch (e) {
            err('composer.render', e);
        }
        const rMs = performance.now() - t0;
        if (this.onFrame) this.onFrame({ renderMs: rMs, confidence });
    }

    resize() {
        if (!this.mindarThree?.renderer) return;
        const w = this.container.clientWidth;
        const h = this.container.clientHeight;
        if (!w || !h) return;
        this.mindarThree.renderer.setSize(w, h, false);
        if (this.mindarThree.camera?.isPerspectiveCamera) {
            this.mindarThree.camera.aspect = w / h;
            this.mindarThree.camera.updateProjectionMatrix();
        }
        const dpr = this.mindarThree.renderer.getPixelRatio();
        if (this.composer) {
            this.composer.setSize(w, h);
            this.composer.setPixelRatio(dpr);
        }
        if (this.maskEngine) this.maskEngine.setDpr(dpr);
    }

    setPreset(id) {
        if (this.maskEngine) this.maskEngine.applyPreset(id);
    }

    setSettings(settings) {
        if (this.bloomPass) this.bloomPass.enabled = !!settings.bloom;
        if (this.rgbPass) this.rgbPass.enabled = !!settings.rgbshift;
        if (this.filmPass) this.filmPass.enabled = !!settings.film;
    }

    setMirror(mirror) {
        if (this.videoBg) this.videoBg.uniforms.uMirror.value = mirror ? 1 : 0;
    }

    async setFacing(facing) {
        // Hard restart so MindAR reacquires the camera with the new facingMode.
        await this.dispose();
        this.state.set({ facing });
        await this.init();
        await this.start();
    }

    setOrientation(o) { this.orientation = o; }

    /** Force low-quality path. */
    downgrade() {
        if (!this.mindarThree) return;
        this.mindarThree.renderer.setPixelRatio(CONFIG.performance.pixelRatioLow);
        if (this.bloomPass) this.bloomPass.enabled = false;
        if (this.maskEngine) this.maskEngine.setLowQuality(true);
        this.resize();
    }

    /** Restore high-quality path. */
    upgrade() {
        if (!this.mindarThree) return;
        this.mindarThree.renderer.setPixelRatio(Math.min(window.devicePixelRatio, CONFIG.performance.pixelRatioCap));
        if (this.bloomPass && this.state.data.settings.bloom) this.bloomPass.enabled = true;
        if (this.maskEngine) this.maskEngine.setLowQuality(false);
        this.resize();
    }

    async stop() {
        if (this.stopping) return;
        this.stopping = true;
        this.running = false;
        try {
            if (this.mindarThree?.renderer) {
                // Clear animation loop FIRST so in-flight frames stop immediately.
                this.mindarThree.renderer.setAnimationLoop(null);
            }
            if (this.mindarThree) {
                try { this.mindarThree.stop(); } catch (_) { }
            }
        } finally {
            if (this.abort) { try { this.abort.abort(); } catch (_) { } this.abort = null; }
            this.stopping = false;
        }
    }

    async dispose() {
        await this.stop();
        if (this.lightRig && this.lightRig.parent) {
            this.lightRig.parent.remove(this.lightRig);
            this.lightRig = null;
        }
        if (this.maskEngine) { this.maskEngine.dispose(); this.maskEngine = null; }
        if (this.videoBg) {
            try { this.videoBg.texture.dispose(); } catch (_) { }
            disposeTree(this.videoBg.mesh);
            this.videoBg = null;
        }
        if (this.composer) {
            try { this.composer.dispose?.(); } catch (_) { }
            this.composer = null;
        }
        if (this.mindarThree?.renderer) {
            try { this.mindarThree.renderer.setAnimationLoop(null); } catch (_) { }
            try { this.mindarThree.renderer.dispose(); } catch (_) { }
            try { this.mindarThree.renderer.forceContextLoss?.(); } catch (_) { }
        }
        this.mindarThree = null;
        this.bloomPass = this.rgbPass = this.filmPass = null;
        this.anchor = this.faceMesh = null;
        this.hasLocked = false;
        while (this.container.firstChild) this.container.removeChild(this.container.firstChild);
    }

    getRenderer() { return this.mindarThree?.renderer; }
    getVideo() { return this.mindarThree?.video; }
}
