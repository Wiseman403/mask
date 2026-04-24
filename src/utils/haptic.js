/**
 * Haptic feedback. A single mutable `_gate` predicate controls whether
 * the shared `haptic()` actually fires — the App installs a setting-aware
 * gate during boot so every call site (UI, engines, capture) honors the
 * user's preference without threading state references through every module.
 */
let _gate = () => true;

/**
 * Install the gate predicate. Typically called once in main.js after the
 * App instance is created.
 */
export function setHapticsGate(fn) {
    _gate = typeof fn === 'function' ? fn : () => true;
}

/**
 * Fire a vibration pattern if supported and the gate allows.
 * Silently no-ops on iOS Safari (which lacks navigator.vibrate).
 *
 * @param {number | number[]} [pattern=20]
 */
export function haptic(pattern = 20) {
    try {
        if (!_gate()) return;
        if (navigator.vibrate) navigator.vibrate(pattern);
    } catch (_) { /* noop */ }
}
