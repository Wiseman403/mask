import { CONFIG } from '../config.js';
import { log, warn, err } from '../utils/logger.js';
import { errMsg } from '../utils/errors.js';
import { haptic } from '../utils/haptic.js';
import { AppState } from '../core/AppState.js';
import { NotificationSystem } from '../services/NotificationSystem.js';
import { PerformanceMonitor } from '../services/PerformanceMonitor.js';
import { CaptureEngine } from '../capture/CaptureEngine.js';
import { UIController } from '../ui/UIController.js';
import { AREngine } from '../engines/AREngine.js';
import { DemoEngine } from '../engines/DemoEngine.js';

// MindAR 1.2.5 ships `dist/mindar-face-three.prod.js` as an ES module (not UMD),
// so it must be loaded via dynamic import() — a classic <script src> throws
// SyntaxError on the top-level `import` statements and never attaches
// window.MINDAR.FACE. The module imports "three" which our importmap resolves.
const MINDAR_ESM_URL = 'https://cdn.jsdelivr.net/npm/mind-ar@1.2.5/dist/mindar-face-three.prod.js';

/**
 * App — orchestrator. Owns the singleton instances of every subsystem and
 * controls the boot sequence, mode switching, first-lock flash, and the
 * orientation-sensor bridge.
 *
 * toggleMode() is serialised via `_switching` so a second tap while a
 * switch is mid-flight doesn't tear down the engine the first tap is
 * still wiring up.
 */
export class App {
    constructor() {
        this.state = new AppState();
        this.notify = new NotificationSystem(document.getElementById('toast-container'));
        this.perf = new PerformanceMonitor(this.state, this.notify);
        this.capture = new CaptureEngine(this.state, this.notify);
        this.ui = new UIController(this.state, this.notify, this.perf, this.capture);
        /** @type {AREngine|null} */
        this.arEngine = null;
        /** @type {DemoEngine|null} */
        this.demoEngine = null;
        /** @type {AREngine|DemoEngine|null} */
        this.activeEngine = null;
        /** @type {((e: DeviceOrientationEvent) => void) | null} */
        this.orientationHandler = null;
        this.mindARLoaded = false;
        this._switching = false;
        /** @type {(() => void) | null} */
        this._permCleanup = null;
    }

    async boot() {
        const bootEl = document.getElementById('boot-screen');
        const statusEl = document.getElementById('boot-status');

        const updateBoot = (msg) => {
            if (statusEl) statusEl.textContent = msg;
            log('boot:', msg);
        };

        try {
            updateBoot(CONFIG.app.boot.stages[0].msg);
            await this.delay(CONFIG.app.boot.stages[0].minDuration);

            updateBoot(CONFIG.app.boot.stages[1].msg);
            const loadStart = performance.now();
            try {
                const mod = await import(/* @vite-ignore */ MINDAR_ESM_URL);
                // The module sets window.MINDAR.FACE.MindARThree as a side effect,
                // but defensively fall back to the module's own export if needed.
                if (!(window.MINDAR && window.MINDAR.FACE)) {
                    window.MINDAR = window.MINDAR || {};
                    window.MINDAR.FACE = window.MINDAR.FACE || {};
                }
                if (!window.MINDAR.FACE.MindARThree && mod?.MindARThree) {
                    window.MINDAR.FACE.MindARThree = mod.MindARThree;
                }
                this.mindARLoaded = !!(window.MINDAR?.FACE?.MindARThree);
                if (!this.mindARLoaded) warn('MindAR module loaded but MindARThree export missing');
            } catch (e) {
                warn('MindAR load failed, demo mode only:', errMsg(e));
            }
            const elapsed = performance.now() - loadStart;
            if (elapsed < CONFIG.app.boot.stages[1].minDuration) {
                await this.delay(CONFIG.app.boot.stages[1].minDuration - elapsed);
            }

            updateBoot(CONFIG.app.boot.stages[2].msg);
            await this.delay(CONFIG.app.boot.stages[2].minDuration);

            updateBoot(CONFIG.app.boot.stages[3].msg);
            this.ui.init();
            this.ui.onToggleDemo = () => this.toggleMode();
            this.perf.onDowngrade = () => { if (this.activeEngine?.downgrade) this.activeEngine.downgrade(); };
            this.perf.onUpgrade = () => { if (this.activeEngine?.upgrade) this.activeEngine.upgrade(); };
            await this.delay(CONFIG.app.boot.stages[3].minDuration);

            if (bootEl) bootEl.classList.add('hidden');
            await this.delay(400);

            if (this.mindARLoaded) {
                // Camera AR requires a secure context (HTTPS or localhost). Warn
                // explicitly — MindAR would otherwise fail later with an opaque
                // permission/getUserMedia error.
                if (!window.isSecureContext) {
                    this.notify.push(
                        'INSECURE CONTEXT',
                        'Camera AR requires HTTPS. Serve over https:// or localhost.',
                        'warn',
                        6000,
                    );
                }
                this.showPermissionOverlay();
            } else {
                const reason = !window.isSecureContext
                    ? 'Needs HTTPS to load AR module. Running demo mode.'
                    : 'MindAR failed to load. Running demo mode.';
                this.notify.push('AR UNAVAILABLE', reason, 'warn', 4000);
                await this.startDemo();
            }
        } catch (e) {
            err('Boot failed:', e);
            updateBoot('BOOT FAILED');
            this.notify.push('FATAL ERROR', errMsg(e, 'Boot sequence failed'), 'error', 6000);
        }
    }

    /** Permission overlay — idempotent listener management. */
    showPermissionOverlay() {
        const overlay = document.getElementById('permission-overlay');
        const grantBtn = document.getElementById('perm-grant');
        const demoBtn = document.getElementById('perm-demo');
        if (!overlay || !grantBtn || !demoBtn) return;

        if (this._permCleanup) { try { this._permCleanup(); } catch (_) { } this._permCleanup = null; }
        overlay.classList.add('visible');

        const onGrant = async () => { cleanup(); await this.startAR(); };
        const onDemo = () => { cleanup(); this.startDemo(); };
        const cleanup = () => {
            overlay.classList.remove('visible');
            grantBtn.removeEventListener('click', onGrant);
            demoBtn.removeEventListener('click', onDemo);
            this._permCleanup = null;
        };
        this._permCleanup = cleanup;
        grantBtn.addEventListener('click', onGrant);
        demoBtn.addEventListener('click', onDemo);
        try { grantBtn.focus({ preventScroll: true }); } catch (_) { }
    }

    async startAR() {
        try {
            this.state.setState('CALIBRATING');
            this.state.set({ mode: 'ar' });
            this.perf.reset();

            const arCont = document.getElementById('ar-container');
            const demoCont = document.getElementById('demo-container');
            arCont?.classList.remove('hidden-util');
            arCont?.setAttribute('aria-hidden', 'false');
            demoCont?.classList.add('hidden-util');
            demoCont?.setAttribute('aria-hidden', 'true');

            if (this.demoEngine) this.demoEngine.stop();

            if (!this.arEngine) {
                this.arEngine = new AREngine(arCont, this.state, this.notify);
            }

            this.arEngine.onFrame = (data) => {
                this.perf.tick(data.renderMs);
                const confEl = document.getElementById('t-conf');
                if (confEl) confEl.textContent = data.confidence.toFixed(2);
            };
            this.arEngine.onFaceFirstLock = () => this.triggerSystemOnline();

            await this.arEngine.start();

            this.activeEngine = this.arEngine;
            this.capture.setEngine(this.arEngine);
            this.ui.setEngine(this.arEngine);

            this.state.setState('TRACKING');
            this.notify.push('AR ACTIVE', 'Face tracking engaged.', 'success', 2200);

            this.startOrientationListener();
        } catch (e) {
            err('AR start failed:', e);
            this.notify.push('AR FAILED', `${errMsg(e, 'Camera error')}. Switching to demo.`, 'error', 4000);
            // Jump straight to demo — don't linger in a transient ERROR state.
            await this.startDemo();
        }
    }

    async startDemo() {
        try {
            this.state.set({ mode: 'demo' });
            this.state.setState('TRACKING');
            this.perf.reset();

            const arCont = document.getElementById('ar-container');
            const demoCont = document.getElementById('demo-container');
            demoCont?.classList.remove('hidden-util');
            demoCont?.setAttribute('aria-hidden', 'false');
            arCont?.classList.add('hidden-util');
            arCont?.setAttribute('aria-hidden', 'true');

            if (this.arEngine) await this.arEngine.stop();

            if (!this.demoEngine) {
                this.demoEngine = new DemoEngine(demoCont, this.state);
            }

            this.demoEngine.onFrame = (data) => {
                this.perf.tick(data.renderMs);
                const confEl = document.getElementById('t-conf');
                if (confEl) confEl.textContent = data.confidence.toFixed(2);
            };
            this.demoEngine.onFaceFirstLock = () => this.triggerSystemOnline();

            this.demoEngine.start();

            this.activeEngine = this.demoEngine;
            this.capture.setEngine(this.demoEngine);
            this.ui.setEngine(this.demoEngine);

            this.ui.syncHudColor();
            this.notify.push('DEMO MODE', 'Procedural head proxy active. Orbit to inspect.', 'info', 3000);

            this.startOrientationListener();
        } catch (e) {
            err('Demo start failed:', e);
            this.notify.push('DEMO FAILED', errMsg(e), 'error');
        }
    }

    /** Toggle between AR and Demo (serialised — a second click while
     *  a switch is mid-flight would tear down state the first click
     *  is still wiring up). */
    async toggleMode() {
        if (this.state.data.recording) {
            this.notify.push('BUSY', 'Stop recording before switching modes.', 'warn');
            return;
        }
        if (this._switching) {
            this.notify.push('BUSY', 'Mode switch already in progress.', 'warn', 1800);
            return;
        }
        this._switching = true;
        haptic(30);
        try {
            if (this.state.data.mode === 'ar') {
                await this.startDemo();
            } else if (this.mindARLoaded) {
                await this.startAR();
            } else {
                this.notify.push('AR UNAVAILABLE', 'MindAR not loaded. Camera AR requires HTTPS.', 'warn');
            }
        } finally {
            this._switching = false;
        }
    }

    /** SYSTEM ONLINE flash + bloom ramp. */
    triggerSystemOnline() {
        const flash = document.getElementById('system-online-flash');
        if (flash) {
            flash.classList.remove('fire');
            void flash.offsetWidth;
            flash.classList.add('fire');
            setTimeout(() => flash.classList.remove('fire'), 1500);
        }
        // Ramp bloom 0 → target over 800ms. Bail out if user swapped modes mid-ramp.
        const pass = this.activeEngine?.bloomPass;
        if (pass && this.state.data.settings.bloom) {
            const target = CONFIG.postFx.bloomStrength;
            pass.strength = 0;
            const start = performance.now();
            const ramp = () => {
                const t = Math.min(1, (performance.now() - start) / 800);
                const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
                if (this.activeEngine?.bloomPass !== pass) return;
                pass.strength = target * ease;
                if (t < 1) requestAnimationFrame(ramp);
            };
            requestAnimationFrame(ramp);
        }
    }

    startOrientationListener() {
        if (this.orientationHandler) return;
        this.orientationHandler = (e) => {
            if (!this.state.data.settings.orientation) return;
            const data = { alpha: e.alpha, beta: e.beta, gamma: e.gamma };
            if (this.activeEngine?.setOrientation) this.activeEngine.setOrientation(data);
        };
        window.addEventListener('deviceorientation', this.orientationHandler, { passive: true });
    }

    delay(ms) { return new Promise(r => setTimeout(r, ms)); }

    async dispose() {
        if (this.orientationHandler) {
            window.removeEventListener('deviceorientation', this.orientationHandler);
            this.orientationHandler = null;
        }
        if (this._permCleanup) { try { this._permCleanup(); } catch (_) { } this._permCleanup = null; }
        if (this.arEngine) { try { await this.arEngine.dispose(); } catch (_) { } this.arEngine = null; }
        if (this.demoEngine) { try { this.demoEngine.dispose(); } catch (_) { } this.demoEngine = null; }
        try { this.capture.dispose(); } catch (_) { }
        try { this.ui.dispose(); } catch (_) { }
        try { this.notify.clear(); } catch (_) { }
        this.activeEngine = null;
    }
}
