/**
 * main.js — single entry point.
 *
 * Loaded by <script type="module" src="./src/main.js"> in index.html.
 * Responsibilities:
 *   1. Expose THREE globally so MindAR's UMD bundle binds to our instance.
 *   2. Install the haptics gate so the shared `haptic()` honors the user setting.
 *   3. Hydrate persisted settings from localStorage (pre-boot).
 *   4. Construct the App and wire cross-cutting concerns:
 *        - localStorage persistence (debounced)
 *        - settings → active-engine fan-out
 *        - visibility pause (battery saver)
 *        - WebGL context-loss recovery toast
 *   5. Boot the app. Any fatal boot error surfaces a critical-failure toast.
 */

import * as THREE from 'three';

import { CONFIG } from './config.js';
import { debounce } from './utils/dom.js';
import { errMsg } from './utils/errors.js';
import { setHapticsGate } from './utils/haptic.js';
import { clamp } from './utils/math.js';
import { App } from './app/App.js';

// Expose THREE globally so MindAR's UMD bundle binds to our instance (not its own).
window.THREE = THREE;

/* ── APP INSTANCE ───────────────────────────────────────────────── */
const app = new App();

/* ── Haptics gate — every call site honors the Settings toggle. ──── */
setHapticsGate(() => !!app.state.data.settings.haptics);

/* ── PERSISTED SETTINGS (localStorage) — hydrate before boot. ────── */
const LS_KEY = 'nmp.settings.v1';
try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
        const saved = JSON.parse(raw);
        if (saved && typeof saved === 'object') {
            for (const k of Object.keys(app.state.data.settings)) {
                if (typeof saved[k] === 'boolean') app.state.data.settings[k] = saved[k];
            }
            if (typeof saved.preset === 'string' &&
                CONFIG.masks.some(p => p.id === saved.preset)) {
                app.state.data.preset = saved.preset;
            }
            if (typeof saved.intensity === 'number' && isFinite(saved.intensity)) {
                app.state.data.intensity = clamp(saved.intensity, 0, 1);
            }
            if (typeof saved.mirror === 'boolean') app.state.data.mirror = saved.mirror;
        }
    }
} catch (_) { /* localStorage may be unavailable (private mode) */ }

const persist = debounce(() => {
    try {
        const s = app.state.data;
        localStorage.setItem(LS_KEY, JSON.stringify({
            ...s.settings,
            preset: s.preset,
            intensity: s.intensity,
            mirror: s.mirror,
        }));
    } catch (_) { /* quota / private-mode — silent is fine */ }
}, 250);
app.state.on('data', persist);
app.state.on('settings', persist);

/* ── ENGINE SETTINGS SYNC — single source of truth.
      selectPreset already propagates to the engine directly;
      settings-panel toggles fan out through this listener. ── */
app.state.on('settings', (s) => {
    if (app.activeEngine) app.activeEngine.setSettings(s);
});

/* ── VISIBILITY PAUSE — stop driving the animation loop when hidden.
      Saves battery + prevents spurious huge dt on resume. Recording
      is left running; MediaRecorder handles it. ── */
document.addEventListener('visibilitychange', () => {
    const hidden = document.visibilityState === 'hidden';
    const eng = app.activeEngine;
    if (!eng) return;
    const renderer = eng.getRenderer?.();
    if (!renderer) return;
    if (hidden) {
        try { renderer.setAnimationLoop(null); } catch (_) { }
    } else {
        try { renderer.setAnimationLoop(() => eng.frame()); } catch (_) { }
        // Reset perf window so the first visible frame doesn't trip low-FPS.
        app.perf.reset();
    }
});

/* ── CONTEXT LOSS — surface a toast (browsers auto-restore on their schedule). ── */
window.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    app.notify.push('GPU CONTEXT LOST', 'Attempting recovery…', 'warn', 4000);
}, true);

/* ── BOOT ────────────────────────────────────────────────────────── */
app.boot().catch(e => {
    console.error('[NMP] Fatal boot error:', e);
    const statusEl = document.getElementById('boot-status');
    if (statusEl) statusEl.textContent = 'CRITICAL FAILURE';
    app.notify.push('FATAL', errMsg(e, 'Boot sequence failed'), 'error', 8000);
});

/* Expose for dev-tools poking. No stability guarantees. */
if (CONFIG.debug) window.__nmp = app;
