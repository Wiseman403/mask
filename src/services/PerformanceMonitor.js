import { CONFIG } from '../config.js';
import { err } from '../utils/logger.js';

/**
 * PerformanceMonitor — rolling FPS + hysteresis-based auto-quality.
 *
 * Samples frame deltas into a 120-entry window (~2 s at 60 fps).
 * Downgrades when FPS stays below CONFIG.performance.lowFpsThreshold
 * for CONFIG.performance.windowMs. Upgrades when FPS holds well above
 * (threshold + 24) for 6 s. A 5 s cooldown between transitions
 * prevents ping-pong under borderline load.
 *
 * Callbacks `onDowngrade` / `onUpgrade` are invoked on transitions;
 * the App wires them to the active engine's quality-path methods.
 */
export class PerformanceMonitor {
    /**
     * @param {import('../core/AppState.js').AppState} state
     * @param {import('./NotificationSystem.js').NotificationSystem} notify
     */
    constructor(state, notify) {
        this.state = state;
        this.notify = notify;
        /** @type {number[]} rolling window of frame deltas (ms) */
        this.frameTimes = [];
        this.lastFrame = performance.now();
        this.renderMs = 0;
        this.fps = 0;
        this.lowSince = 0;
        this.highSince = 0;
        this.downgraded = false;
        this.lastTransition = 0;
        /** @type {null | (() => void)} */
        this.onDowngrade = null;
        /** @type {null | (() => void)} */
        this.onUpgrade = null;
    }

    /** Call at end of frame, receiving elapsed render-ms for this frame. */
    tick(renderMs) {
        const now = performance.now();
        const dt = now - this.lastFrame;
        this.lastFrame = now;
        this.renderMs = renderMs;
        // Skip spurious huge dt (tab was hidden/resumed)
        if (dt > 0 && dt < 1000) {
            this.frameTimes.push(dt);
            if (this.frameTimes.length > 120) this.frameTimes.shift();
        }
        if (this.frameTimes.length === 0) return;
        const avg = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
        this.fps = avg > 0 ? 1000 / avg : 0;

        if (!this.state.data.settings.autoquality) return;
        // Debounce transitions (minimum 5s between up/down swaps).
        const minInterval = 5000;
        if (!this.downgraded) {
            if (this.fps < CONFIG.performance.lowFpsThreshold) {
                if (!this.lowSince) this.lowSince = now;
                if (now - this.lowSince > CONFIG.performance.windowMs &&
                    now - this.lastTransition > minInterval) {
                    this.downgrade();
                }
            } else {
                this.lowSince = 0;
            }
        } else {
            // Recovery window: FPS must hold well above threshold for 6s.
            const recoverTarget = CONFIG.performance.lowFpsThreshold + 24;
            if (this.fps >= recoverTarget) {
                if (!this.highSince) this.highSince = now;
                if (now - this.highSince > 6000 &&
                    now - this.lastTransition > minInterval) {
                    this.upgrade();
                }
            } else {
                this.highSince = 0;
            }
        }
    }

    /** Force performance degradation. */
    downgrade() {
        if (this.downgraded) return;
        this.downgraded = true;
        this.lastTransition = performance.now();
        this.lowSince = 0;
        this.highSince = 0;
        this.state.set({ quality: 'LOW' });
        try { this.onDowngrade && this.onDowngrade(); } catch (e) { err('downgrade cb', e); }
        this.notify.push('QUALITY ADJUSTED', 'Performance mode active to preserve framerate.', 'warn', 4200);
    }

    /** Restore high quality once sustained headroom is available. */
    upgrade() {
        if (!this.downgraded) return;
        this.downgraded = false;
        this.lastTransition = performance.now();
        this.lowSince = 0;
        this.highSince = 0;
        this.state.set({ quality: 'HIGH' });
        try { this.onUpgrade && this.onUpgrade(); } catch (e) { err('upgrade cb', e); }
        this.notify.push('QUALITY RESTORED', 'Headroom detected — full fidelity re-enabled.', 'success', 3200);
    }

    /** Forget history (e.g. after engine swap / visibility resume). */
    reset() {
        this.frameTimes.length = 0;
        this.lowSince = 0;
        this.highSince = 0;
        this.lastFrame = performance.now();
    }
}
