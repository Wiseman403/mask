/**
 * CONFIG — every tunable number in the app.
 *
 * Single source of truth for:
 *   - boot stages and minimum durations
 *   - performance thresholds (auto-quality downgrade/upgrade)
 *   - post-FX parameters
 *   - AR anchor landmark
 *   - color palette
 *   - mask preset catalog
 *
 * Frozen to guarantee no mutation at runtime.
 */
export const CONFIG = Object.freeze({
    debug: false,
    app: {
        boot: {
            stages: [
                { msg: 'INITIALIZING NEURAL MESH', minDuration: 280 },
                { msg: 'LOADING TOPOLOGY LIBRARY', minDuration: 260 },
                { msg: 'CALIBRATING BIOMETRIC SENSORS', minDuration: 260 },
                { msg: 'BINDING SHADER PIPELINE', minDuration: 260 },
            ],
        },
        idleTimeoutMs: 60000,
        faceLostGraceMs: 2000,
        heartbeatBpm: 72,
    },
    performance: {
        windowMs: 3000,
        lowFpsThreshold: 24,
        pixelRatioCap: 2,
        pixelRatioLow: 1.25,
    },
    capture: {
        maxVideoDurationMs: 30000,
        videoFps: 30,
        videoBitsPerSecond: 4_500_000,
    },
    postFx: {
        bloomStrength: 0.85,
        bloomRadius: 0.55,
        bloomThreshold: 0.55,
        rgbShiftAmount: 0.0014,
        filmIntensity: 0.25,
    },
    ar: {
        landmarkIndex: 168, // nose bridge
    },
    palette: {
        obsidian: 0x05070d,
        cyan: 0x00f0ff,
        magenta: 0xff00aa,
        amber: 0xffb300,
        green: 0x00ff88,
        white: 0xffffff,
    },
    masks: [
        {
            id: 'cipher',
            name: 'CIPHER',
            subtitle: 'PROTOCOL 01',
            hud: '#00f0ff',
            primary: 0x00f0ff,
            secondary: 0x0a0e18,
            lore: 'Obsidian substrate, cyan lattice — the default veil.',
        },
        {
            id: 'chrome',
            name: 'LIQUID CHROME',
            subtitle: 'PROTOCOL 02',
            hud: '#c0ddff',
            primary: 0xdbe9ff,
            secondary: 0x4488ff,
            lore: 'Iridescent mercury — your face, rendered as a poured mirror.',
        },
        {
            id: 'fractured',
            name: 'FRACTURED',
            subtitle: 'PROTOCOL 03',
            hud: '#ff0055',
            primary: 0xff0066,
            secondary: 0x260011,
            lore: 'Voronoi fissures leak plasma — the mask fails beautifully.',
        },
        {
            id: 'storm',
            name: 'PARTICLE STORM',
            subtitle: 'PROTOCOL 04',
            hud: '#ffb300',
            primary: 0xffb300,
            secondary: 0xff4400,
            lore: 'Ten thousand motes bound to your topology by an unseen gravity.',
        },
        {
            id: 'holo',
            name: 'HOLOGRAPHIC FOIL',
            subtitle: 'PROTOCOL 05',
            hud: '#a855f7',
            primary: 0xff66cc,
            secondary: 0x00ffdd,
            lore: 'Fresnel-tuned iridescence — every angle, a new identity.',
        },
        {
            id: 'neural',
            name: 'NEURAL WEB',
            subtitle: 'PROTOCOL 06',
            hud: '#00ff88',
            primary: 0x00ff88,
            secondary: 0x00441a,
            lore: 'Data packets racing along the synaptic mesh of your face.',
        },
    ],
});

/**
 * MASK_TUNING — per-preset geometric scales, LOD multipliers, render-order lanes.
 * Kept separate from CONFIG so mask-internal knobs don't pollute the user-facing config.
 */
export const MASK_TUNING = Object.freeze({
    dissolveMs: 400,
    stormMultiplier: { low: 2, high: 5 },
    scales: {
        cipherWire: 1.003, cipherGlow: 1.08,
        chromeRim: 1.04,
        fracturedHalo: 1.07,
        holoSpec: 1.005,
        neuralLines: 1.004,
    },
    renderOrder: { bg: -1000, base: 1, mid: 2, glow: 3, overlay: 4 },
});

/** Valid AppState labels — keep in sync with AppState.setState validation. */
export const VALID_STATES = Object.freeze(['IDLE', 'CALIBRATING', 'TRACKING', 'CAPTURING', 'ERROR']);
