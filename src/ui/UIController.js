import { CONFIG } from '../config.js';
import { errMsg } from '../utils/errors.js';
import { haptic } from '../utils/haptic.js';
import { clamp, pad } from '../utils/math.js';
import { debounce } from '../utils/dom.js';

/**
 * UIController — wires the DOM to state / engine / capture.
 *
 * Owns:
 *   - Mask selector (listbox + keyboard nav + procedural canvas thumbnails).
 *   - HUD button bindings (capture, flip, mirror, demo, telemetry, fullscreen, settings).
 *   - Keyboard shortcuts (respect modifiers + form focus + dialog).
 *   - Viewport handling (rAF-based --vh, debounced engine resize, pinch-block).
 *   - Idle-timer dimming.
 *   - Cursor reticle (desktop only).
 *   - Settings dialog wiring.
 *   - Telemetry refresh (250ms interval).
 *
 * Every listener is collected in `this.listeners` so `dispose()` is thorough.
 */
export class UIController {
    /**
     * @param {import('../core/AppState.js').AppState} state
     * @param {import('../services/NotificationSystem.js').NotificationSystem} notify
     * @param {import('../services/PerformanceMonitor.js').PerformanceMonitor} perf
     * @param {import('../capture/CaptureEngine.js').CaptureEngine} capture
     */
    constructor(state, notify, perf, capture) {
        this.state = state;
        this.notify = notify;
        this.perf = perf;
        this.capture = capture;
        this.engineRef = null;
        /** @type {Array<() => void>} */
        this.listeners = [];
        this.idleTimer = null;
        this.telemetryRafInterval = null;
        /** @type {(() => Promise<void>) | null} App wires this up for the demo toggle. */
        this.onToggleDemo = null;
    }

    setEngine(engine) { this.engineRef = engine; }

    addListener(el, evt, fn, opts) {
        el.addEventListener(evt, fn, opts);
        this.listeners.push(() => el.removeEventListener(evt, fn, opts));
    }

    init() {
        // Single aggregated DOM sync on every data change — was 6 separate subscriptions
        // fanning out on every mutation. Collapsed into one pass for clarity + perf.
        const syncAll = () => {
            this.syncHudColor();
            this.syncCaptureButton();
            this.syncSearchingOverlay();
            this.syncMaskSelector();
            this.syncTelemetryLabels();
            this.syncToggleButtons();
        };
        this.state.on('data', syncAll);
        this.state.on('state', () => { this.syncHudColor(); this.syncSearchingOverlay(); });
        this.state.on('settings', () => this.syncSettingsToggles());

        this.buildMaskSelector();
        this.bindButtons();
        this.bindKeyboard();
        this.bindViewport();
        this.bindIdle();
        this.bindCursorReticle();
        this.bindSettings();

        syncAll();
        this.syncSettingsToggles();

        this.telemetryRafInterval = setInterval(() => this.updateTelemetry(), 250);
    }

    /** Reflect top-bar toggle-able buttons (mirror/demo) active state. */
    syncToggleButtons() {
        const mirror = document.getElementById('btn-mirror');
        if (mirror) {
            const on = !!this.state.data.mirror;
            mirror.classList.toggle('active', on);
            mirror.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        const demo = document.getElementById('btn-demo');
        if (demo) {
            const on = this.state.data.mode === 'demo';
            demo.classList.toggle('active', on);
            demo.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
    }

    /** HUD accent color follows the current mask preset. */
    syncHudColor() {
        const preset = CONFIG.masks.find(p => p.id === this.state.data.preset) || CONFIG.masks[0];
        document.documentElement.style.setProperty('--hud-color', preset.hud);
        const badge = document.getElementById('mode-badge');
        if (!badge) return;
        badge.textContent = this.state.data.mode === 'demo'
            ? 'DEMO'
            : (this.state.state === 'TRACKING' ? 'LOCK' : this.state.state);
        badge.classList.toggle('demo', this.state.data.mode === 'demo');
    }

    syncCaptureButton() {
        const btn = document.getElementById('btn-capture');
        if (btn) btn.classList.toggle('recording', !!this.state.data.recording);
        const indicator = document.getElementById('rec-indicator');
        if (indicator) indicator.classList.toggle('active', !!this.state.data.recording);
    }

    syncSearchingOverlay() {
        const show = this.state.data.mode === 'ar' &&
                     this.state.state === 'TRACKING' &&
                     !this.state.data.faceDetected;
        const el = document.getElementById('searching-overlay');
        if (!el) return;
        el.classList.toggle('visible', show);
        el.setAttribute('aria-hidden', show ? 'false' : 'true');
    }

    syncMaskSelector() {
        const items = document.querySelectorAll('.mask-item');
        items.forEach(it => {
            const on = it.dataset.preset === this.state.data.preset;
            it.classList.toggle('active', on);
            it.setAttribute('aria-selected', on ? 'true' : 'false');
            // Roving tabindex: active item receives focusability.
            it.tabIndex = on ? 0 : -1;
        });
        const slider = document.getElementById('slider-intensity');
        if (slider) {
            const pct = Math.round(this.state.data.intensity * 100);
            slider.style.setProperty('--p', `${pct}%`);
            if (slider.value !== String(pct)) slider.value = String(pct);
        }
        const valEl = document.getElementById('slider-intensity-val');
        if (valEl) valEl.textContent = pad(this.state.data.intensity * 100, 3);
    }

    syncTelemetryLabels() {
        const qualEl = document.getElementById('t-qual');
        if (qualEl) {
            qualEl.textContent = this.state.data.quality;
            qualEl.classList.toggle('warn', this.state.data.quality === 'LOW');
        }
    }

    syncSettingsToggles() {
        const toggles = document.querySelectorAll('[data-setting]');
        toggles.forEach(t => {
            const key = t.dataset.setting;
            const on = !!this.state.data.settings[key];
            t.classList.toggle('on', on);
            t.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        const sl = document.querySelector('.scanlines');
        if (sl) sl.style.display = this.state.data.settings.scanlines ? '' : 'none';
    }

    buildMaskSelector() {
        const container = document.getElementById('mask-selector');
        if (!container) return;
        container.innerHTML = '';
        CONFIG.masks.forEach((preset, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'mask-item';
            btn.dataset.preset = preset.id;
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-label', `${preset.name} — ${preset.subtitle}`);
            btn.tabIndex = idx === 0 ? 0 : -1;
            const thumb = document.createElement('div');
            thumb.className = 'mask-item-thumb';
            const canvas = document.createElement('canvas');
            canvas.width = 120; canvas.height = 120;
            canvas.setAttribute('aria-hidden', 'true');
            this.drawThumbnail(canvas, preset);
            thumb.appendChild(canvas);
            const label = document.createElement('div');
            label.className = 'mask-item-label';
            label.textContent = preset.name.split(' ')[0];
            btn.appendChild(thumb);
            btn.appendChild(label);
            this.addListener(btn, 'click', () => this.selectPreset(preset.id));
            container.appendChild(btn);
        });
        // Wheel → horizontal scroll.
        this.addListener(container, 'wheel', (e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                e.preventDefault();
                container.scrollLeft += e.deltaY;
            }
        }, { passive: false });
        // Keyboard navigation on listbox.
        this.addListener(container, 'keydown', (e) => {
            const items = Array.from(container.querySelectorAll('.mask-item'));
            if (!items.length) return;
            const currentIdx = Math.max(0, items.findIndex(it => it.dataset.preset === this.state.data.preset));
            let nextIdx = currentIdx;
            switch (e.key) {
                case 'ArrowLeft': case 'ArrowUp': nextIdx = (currentIdx - 1 + items.length) % items.length; break;
                case 'ArrowRight': case 'ArrowDown': nextIdx = (currentIdx + 1) % items.length; break;
                case 'Home': nextIdx = 0; break;
                case 'End': nextIdx = items.length - 1; break;
                case 'Enter': case ' ': {
                    const tgt = e.target.closest?.('.mask-item');
                    if (tgt && tgt.dataset.preset) {
                        e.preventDefault();
                        this.selectPreset(tgt.dataset.preset);
                    }
                    return;
                }
                default: return;
            }
            e.preventDefault();
            const nextItem = items[nextIdx];
            if (nextItem?.dataset.preset) {
                this.selectPreset(nextItem.dataset.preset);
                nextItem.focus();
                nextItem.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
            }
        });
    }

    /** Procedurally draw a mask thumbnail into the given canvas (no image assets). */
    drawThumbnail(canvas, preset) {
        const ctx = canvas.getContext('2d');
        const w = canvas.width, h = canvas.height;
        const primary = `#${preset.primary.toString(16).padStart(6, '0')}`;
        const secondary = `#${preset.secondary.toString(16).padStart(6, '0')}`;
        const g = ctx.createRadialGradient(w / 2, h / 2, 10, w / 2, h / 2, w / 1.5);
        g.addColorStop(0, secondary);
        g.addColorStop(1, '#05070d');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
        ctx.strokeStyle = primary;
        ctx.fillStyle = primary;
        ctx.lineWidth = 1.5;
        switch (preset.id) {
            case 'cipher': {
                ctx.globalAlpha = 0.7;
                for (let i = 0; i < 12; i++) {
                    const x1 = w * (0.2 + Math.sin(i * 1.1) * 0.3);
                    const y1 = h * (0.15 + i * 0.06);
                    const x2 = x1 + 18;
                    const y2 = y1 + 14;
                    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
                    ctx.lineTo(x1 - 12, y2); ctx.closePath(); ctx.stroke();
                }
                ctx.globalAlpha = 0.3;
                ctx.beginPath(); ctx.arc(w / 2, h / 2, 28, 0, Math.PI * 2); ctx.fill();
                ctx.globalAlpha = 1;
                break;
            }
            case 'chrome': {
                const rg = ctx.createRadialGradient(w * 0.4, h * 0.4, 4, w / 2, h / 2, 38);
                rg.addColorStop(0, '#ffffff');
                rg.addColorStop(0.3, primary);
                rg.addColorStop(0.7, secondary);
                rg.addColorStop(1, '#000000');
                ctx.fillStyle = rg;
                ctx.beginPath(); ctx.arc(w / 2, h / 2, 34, 0, Math.PI * 2); ctx.fill();
                break;
            }
            case 'fractured': {
                ctx.globalAlpha = 0.8;
                const pts = Array.from({ length: 8 }, () => [w * Math.random(), h * Math.random()]);
                pts.forEach(([px, py]) => {
                    ctx.beginPath(); ctx.arc(px, py, 2, 0, Math.PI * 2); ctx.fill();
                });
                for (let i = 0; i < pts.length; i++) {
                    for (let j = i + 1; j < pts.length; j++) {
                        const dx = pts[j][0] - pts[i][0], dy = pts[j][1] - pts[i][1];
                        if (Math.sqrt(dx * dx + dy * dy) < 70) {
                            ctx.beginPath();
                            ctx.moveTo(pts[i][0], pts[i][1]);
                            ctx.lineTo(pts[j][0], pts[j][1]);
                            ctx.stroke();
                        }
                    }
                }
                ctx.globalAlpha = 1;
                break;
            }
            case 'storm': {
                for (let i = 0; i < 50; i++) {
                    const px = w * 0.15 + Math.random() * w * 0.7;
                    const py = h * 0.15 + Math.random() * h * 0.7;
                    const sz = 1 + Math.random() * 2.5;
                    ctx.globalAlpha = 0.3 + Math.random() * 0.7;
                    ctx.beginPath(); ctx.arc(px, py, sz, 0, Math.PI * 2); ctx.fill();
                }
                ctx.globalAlpha = 1;
                break;
            }
            case 'holo': {
                for (let i = 0; i < 5; i++) {
                    const hue = (i * 72) % 360;
                    ctx.strokeStyle = `hsla(${hue}, 100%, 65%, 0.6)`;
                    ctx.lineWidth = 1.5;
                    ctx.beginPath();
                    ctx.arc(w / 2, h / 2, 12 + i * 8, 0, Math.PI * 2);
                    ctx.stroke();
                }
                break;
            }
            case 'neural': {
                ctx.globalAlpha = 0.8;
                const nodes = [
                    [w * 0.5, h * 0.2], [w * 0.3, h * 0.45], [w * 0.7, h * 0.45],
                    [w * 0.2, h * 0.75], [w * 0.5, h * 0.7], [w * 0.8, h * 0.75],
                ];
                nodes.forEach(([nx, ny], i) => {
                    for (let j = i + 1; j < nodes.length; j++) {
                        ctx.beginPath();
                        ctx.moveTo(nx, ny);
                        ctx.lineTo(nodes[j][0], nodes[j][1]);
                        ctx.stroke();
                    }
                    ctx.beginPath(); ctx.arc(nx, ny, 3, 0, Math.PI * 2); ctx.fill();
                });
                ctx.globalAlpha = 1;
                break;
            }
        }
    }

    selectPreset(id) {
        if (this.state.data.preset === id) return;
        this.state.set({ preset: id });
        if (this.state.data.settings.haptics) haptic(25);
        if (this.engineRef) this.engineRef.setPreset(id);
        this.syncMaskSelector();
        this.syncHudColor();
        this.showLoreTag(id);
    }

    showLoreTag(presetId) {
        const preset = CONFIG.masks.find(p => p.id === presetId);
        if (!preset) return;
        const el = document.getElementById('lore-tag');
        if (!el) return;
        el.querySelector('.lore-title').textContent = preset.name;
        el.querySelector('.lore-subtitle').textContent = preset.subtitle;
        el.querySelector('.lore-text').textContent = `"${preset.lore}"`;
        el.classList.remove('fire');
        void el.offsetWidth; // reflow
        el.classList.add('fire');
        setTimeout(() => el.classList.remove('fire'), 2500);
    }

    bindButtons() {
        // Capture main button (tap = photo, long-press = video).
        const captureBtn = document.getElementById('btn-capture');
        if (captureBtn) {
            let pressTimer = null;
            this.addListener(captureBtn, 'pointerdown', (e) => {
                e.preventDefault();
                pressTimer = setTimeout(() => {
                    pressTimer = null;
                    this.toggleRecording();
                }, 500);
            });
            this.addListener(captureBtn, 'pointerup', () => {
                if (pressTimer) {
                    clearTimeout(pressTimer);
                    pressTimer = null;
                    this.capture.photoAndDownload();
                }
            });
            this.addListener(captureBtn, 'pointerleave', () => {
                if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
            });
        }

        const btnPhoto = document.getElementById('btn-photo');
        if (btnPhoto) this.addListener(btnPhoto, 'click', () => this.capture.photoAndDownload());

        const btnVideo = document.getElementById('btn-video');
        if (btnVideo) this.addListener(btnVideo, 'click', () => this.toggleRecording());

        const btnFlip = document.getElementById('btn-flip');
        if (btnFlip) {
            this.addListener(btnFlip, 'click', async () => {
                if (this.state.data.mode !== 'ar' || !this.engineRef) return;
                const next = this.state.data.facing === 'user' ? 'environment' : 'user';
                try {
                    this.notify.push('SWITCHING', 'Changing camera...', 'info', 1800);
                    await this.engineRef.setFacing(next);
                    this.capture.setEngine(this.engineRef);
                } catch (e) {
                    this.notify.push('CAMERA ERROR', errMsg(e, 'Switch failed'), 'error');
                }
            });
        }

        const btnMirror = document.getElementById('btn-mirror');
        if (btnMirror) {
            this.addListener(btnMirror, 'click', () => {
                const next = !this.state.data.mirror;
                this.state.set({ mirror: next });
                if (this.engineRef) this.engineRef.setMirror(next);
                if (this.state.data.settings.haptics) haptic(15);
                this.notify.push('MIRROR', next ? 'Mirrored' : 'Unmirrored', 'info', 1600);
            });
        }

        const btnDemo = document.getElementById('btn-demo');
        if (btnDemo) this.addListener(btnDemo, 'click', () => { if (this.onToggleDemo) this.onToggleDemo(); });

        const btnTelemetry = document.getElementById('btn-telemetry');
        if (btnTelemetry) {
            this.addListener(btnTelemetry, 'click', () => {
                const panel = document.getElementById('telemetry-panel');
                panel?.classList.toggle('hidden-util');
            });
        }

        const btnFullscreen = document.getElementById('btn-fullscreen');
        if (btnFullscreen) this.addListener(btnFullscreen, 'click', () => this.toggleFullscreen());

        const btnSettings = document.getElementById('btn-settings');
        if (btnSettings) {
            this.addListener(btnSettings, 'click', () => {
                document.getElementById('settings-dialog')?.showModal();
            });
        }

        // Intensity slider — data-handler updates CSS + label via syncMaskSelector.
        const slider = document.getElementById('slider-intensity');
        if (slider) {
            this.addListener(slider, 'input', (e) => {
                const raw = parseInt(e.target.value, 10);
                if (!isFinite(raw)) return;
                const v = clamp(raw, 0, 100) / 100;
                this.state.set({ intensity: v });
            });
        }
    }

    toggleRecording() {
        if (this.capture.recording) {
            this.capture.stopRecording();
        } else {
            this.capture.startRecording();
        }
    }

    /** Toggle fullscreen; swallows promise rejections (user-dismissed prompt, etc.). */
    toggleFullscreen() {
        try {
            const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
            if (!fsEl) {
                const req = document.documentElement.requestFullscreen ||
                    document.documentElement.webkitRequestFullscreen;
                const p = req?.call(document.documentElement);
                if (p && typeof p.catch === 'function') p.catch(() => { });
            } else {
                const exit = document.exitFullscreen || document.webkitExitFullscreen;
                const p = exit?.call(document);
                if (p && typeof p.catch === 'function') p.catch(() => { });
            }
        } catch (_) { }
    }

    bindKeyboard() {
        this.addListener(document, 'keydown', (e) => {
            // Respect modifier keys — never hijack browser shortcuts.
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            // Ignore when the user is typing in a form control or the mask listbox has focus.
            const tag = e.target?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
            const dialog = document.getElementById('settings-dialog');
            if (dialog?.open && e.key !== 'Escape') return;
            // Arrow keys inside the mask listbox are handled by the listbox itself.
            if (e.target?.closest?.('#mask-selector') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;

            switch (e.key) {
                case ' ':
                    e.preventDefault();
                    this.capture.photoAndDownload();
                    break;
                case 'r': case 'R':
                    this.toggleRecording();
                    break;
                case 'ArrowLeft':
                    e.preventDefault();
                    this.cyclePreset(-1);
                    break;
                case 'ArrowRight':
                    e.preventDefault();
                    this.cyclePreset(1);
                    break;
                case 'f': case 'F':
                    this.toggleFullscreen();
                    break;
                case 'm': case 'M': {
                    const next = !this.state.data.mirror;
                    this.state.set({ mirror: next });
                    if (this.engineRef) this.engineRef.setMirror(next);
                    break;
                }
                case 't': case 'T':
                    document.getElementById('telemetry-panel')?.classList.toggle('hidden-util');
                    break;
                case 'd': case 'D':
                    if (this.onToggleDemo) this.onToggleDemo();
                    break;
            }
        });
    }

    cyclePreset(dir) {
        const idx = CONFIG.masks.findIndex(p => p.id === this.state.data.preset);
        const next = (idx + dir + CONFIG.masks.length) % CONFIG.masks.length;
        this.selectPreset(CONFIG.masks[next].id);
        const container = document.getElementById('mask-selector');
        const items = container?.querySelectorAll('.mask-item');
        if (items?.[next]) items[next].scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }

    bindViewport() {
        // rAF-based VH update (no keyboard-show jitter on iOS).
        let vhRaf = null;
        const updateVh = () => {
            const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
            const vh = h * 0.01;
            document.documentElement.style.setProperty('--vh', `${vh}px`);
            document.documentElement.style.setProperty('--vvh', `${h}px`);
            vhRaf = null;
        };
        const scheduleVh = () => {
            if (vhRaf != null) return;
            vhRaf = requestAnimationFrame(updateVh);
        };
        // Engine resize is expensive; debounce separately.
        const onEngineResize = debounce(() => {
            if (this.engineRef) this.engineRef.resize();
        }, 150);
        const onViewportEvent = () => { scheduleVh(); onEngineResize(); };

        this.addListener(window, 'resize', onViewportEvent);
        this.addListener(window, 'orientationchange', onViewportEvent);
        if (window.visualViewport) {
            this.addListener(window.visualViewport, 'resize', onViewportEvent);
            this.addListener(window.visualViewport, 'scroll', scheduleVh);
        }
        updateVh();

        // Prevent pinch-zoom on AR / demo canvases without breaking pinch in settings panel.
        const arContainer = document.getElementById('ar-container');
        const demoContainer = document.getElementById('demo-container');
        const blockMulti = (e) => { if (e.touches && e.touches.length > 1) e.preventDefault(); };
        if (arContainer) this.addListener(arContainer, 'touchmove', blockMulti, { passive: false });
        if (demoContainer) this.addListener(demoContainer, 'touchmove', blockMulti, { passive: false });

        // iOS Safari pinch gesture events (non-standard but needed).
        const blockGesture = (e) => {
            const t = e.target;
            if (t && (t.closest?.('#ar-container') || t.closest?.('#demo-container'))) {
                e.preventDefault();
            }
        };
        this.addListener(document, 'gesturestart', blockGesture, { passive: false });
        this.addListener(document, 'gesturechange', blockGesture, { passive: false });
        this.addListener(document, 'gestureend', blockGesture, { passive: false });

        // Lock to portrait if API available.
        try {
            screen.orientation?.lock?.('portrait-primary').catch(() => { });
        } catch (_) { }
    }

    bindIdle() {
        const root = document.getElementById('root');
        if (!root) return;
        const resetIdle = () => {
            root.classList.remove('idle');
            clearTimeout(this.idleTimer);
            this.idleTimer = setTimeout(() => root.classList.add('idle'), CONFIG.app.idleTimeoutMs);
        };
        ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel'].forEach(evt => {
            this.addListener(document, evt, resetIdle, { passive: true });
        });
        resetIdle();
    }

    bindCursorReticle() {
        const ret = document.getElementById('cursor-reticle');
        if (!ret || window.matchMedia('(hover: none)').matches) return;
        let visible = false;
        this.addListener(document, 'mousemove', (e) => {
            ret.style.transform = `translate(${e.clientX - 14}px, ${e.clientY - 14}px)`;
            const target = e.target.closest('button, a, [role="option"], input, .toggle, .hud-btn');
            if (target && !visible) { ret.classList.add('visible'); visible = true; }
            if (!target && visible) { ret.classList.remove('visible'); visible = false; }
        });
    }

    bindSettings() {
        const dialog = document.getElementById('settings-dialog');
        if (!dialog) return;

        const close = document.getElementById('settings-close');
        if (close) this.addListener(close, 'click', () => dialog.close());
        this.addListener(dialog, 'click', (e) => {
            if (e.target === dialog) dialog.close();
        });

        const toggles = dialog.querySelectorAll('[data-setting]');
        toggles.forEach(toggle => {
            this.addListener(toggle, 'click', () => {
                const key = toggle.dataset.setting;
                const newVal = !this.state.data.settings[key];
                this.state.setSetting(key, newVal);

                if (this.engineRef) this.engineRef.setSettings(this.state.data.settings);
                if (key === 'scanlines') {
                    const sl = document.querySelector('.scanlines');
                    if (sl) sl.style.display = newVal ? '' : 'none';
                }
                if (key === 'orientation' && newVal) this.requestOrientationPermission();
                if (this.state.data.settings.haptics) haptic(12);
            });
        });
    }

    /** Request device orientation permission (iOS 13+). */
    async requestOrientationPermission() {
        try {
            if (typeof DeviceOrientationEvent !== 'undefined' &&
                typeof DeviceOrientationEvent.requestPermission === 'function') {
                const perm = await DeviceOrientationEvent.requestPermission();
                if (perm !== 'granted') {
                    this.notify.push('DENIED', 'Orientation permission denied. Re-enable in browser settings if desired.', 'warn', 4500);
                    this.state.setSetting('orientation', false);
                } else {
                    this.notify.push('ORIENTATION', 'Device motion linked to scene lighting.', 'success', 2000);
                }
            }
            // Non-iOS: permission already granted implicitly; the listener in App handles events.
        } catch (e) {
            this.notify.push('ORIENTATION ERR', errMsg(e, 'Not available'), 'warn');
            this.state.setSetting('orientation', false);
        }
    }

    updateTelemetry() {
        if (!this.perf) return;
        const fpsEl = document.getElementById('t-fps');
        const renderEl = document.getElementById('t-render');
        const dprEl = document.getElementById('t-dpr');
        const vpEl = document.getElementById('t-vp');

        if (fpsEl) {
            fpsEl.textContent = pad(this.perf.fps, 3);
            fpsEl.classList.toggle('warn', this.perf.fps < 30 && this.perf.fps > 0);
            fpsEl.classList.toggle('err', this.perf.fps < 20 && this.perf.fps > 0);
        }
        if (renderEl) renderEl.textContent = this.perf.renderMs.toFixed(1).padStart(4, '0');
        if (dprEl) dprEl.textContent = (window.devicePixelRatio || 1).toFixed(2);
        if (vpEl) vpEl.textContent = `${window.innerWidth}x${window.innerHeight}`;

        if (this.capture.recording) {
            this.capture.tickTimerDisplay(t => {
                const rt = document.getElementById('rec-time');
                if (rt && rt.textContent !== t) rt.textContent = t;
            });
        }
    }

    dispose() {
        this.listeners.forEach(unsub => { try { unsub(); } catch (_) { } });
        this.listeners = [];
        clearInterval(this.telemetryRafInterval);
        clearTimeout(this.idleTimer);
    }
}
