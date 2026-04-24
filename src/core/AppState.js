import { CONFIG, VALID_STATES } from '../config.js';
import { log, warn, err } from '../utils/logger.js';

/**
 * AppState — finite state machine with pub/sub.
 * Valid state labels: IDLE → CALIBRATING → TRACKING → CAPTURING → ERROR
 *
 * `data` carries the user-visible mutable slice (current preset, intensity,
 * mirror, facing, quality flags, recording, nested settings).
 * `state` carries the lifecycle label only.
 *
 * Subscribers receive a shallow clone of `data` (or settings), so they can
 * safely diff without worrying about state mutation between event fires.
 */
export class AppState {
    constructor() {
        /** @type {'IDLE'|'CALIBRATING'|'TRACKING'|'CAPTURING'|'ERROR'} */
        this.state = 'IDLE';
        this.data = {
            preset: CONFIG.masks[0].id,
            intensity: 0.6,
            mirror: true,
            facing: 'user',
            mode: 'ar', // 'ar' | 'demo'
            quality: 'HIGH',
            faceDetected: false,
            recording: false,
            settings: {
                bloom: true,
                rgbshift: true,
                film: true,
                scanlines: true,
                haptics: true,
                autoquality: true,
                orientation: false,
            },
        };
        /** @type {Map<string, Set<Function>>} */
        this.listeners = new Map();
    }

    /** Subscribe to a state event. Returns unsub function. */
    on(event, cb) {
        if (!this.listeners.has(event)) this.listeners.set(event, new Set());
        this.listeners.get(event).add(cb);
        return () => this.listeners.get(event)?.delete(cb);
    }

    /** Fire an event with optional payload. Listeners are dispatched on a
     *  snapshot so handlers may unsubscribe safely mid-dispatch. */
    emit(event, payload) {
        const set = this.listeners.get(event);
        if (!set) return;
        for (const cb of Array.from(set)) {
            try { cb(payload); } catch (e) { err('listener', event, e); }
        }
    }

    /** Transition to a new state label (validated against VALID_STATES). */
    setState(next) {
        if (!VALID_STATES.includes(next)) {
            warn('Illegal state transition requested:', next);
            return;
        }
        if (next === this.state) return;
        const prev = this.state;
        this.state = next;
        log('state', prev, '→', next);
        this.emit('state', { prev, next });
    }

    /** True if current state equals one of the supplied labels. */
    is(...labels) { return labels.includes(this.state); }

    /** Merge into data and emit 'data' with a shallow clone. */
    set(partial) {
        Object.assign(this.data, partial);
        this.emit('data', { ...this.data });
    }

    /** Mutate a nested `settings` key and emit 'settings'. */
    setSetting(key, value) {
        this.data.settings[key] = value;
        this.emit('settings', { ...this.data.settings });
    }
}
