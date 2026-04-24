/**
 * DOM + network-adjacent utilities.
 */

/**
 * Debounce a function — trailing-edge. Subsequent calls within `delay`
 * reset the timer; only the final call's args are applied.
 */
export function debounce(fn, delay) {
    let t = null;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), delay);
    };
}

/**
 * Trigger a Blob download by creating a temporary <a href="blob:">.
 * The object URL is revoked after a short grace window so in-flight
 * browser downloads don't race the GC.
 */
export function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 400);
}

/**
 * Load an external UMD script with a hard timeout + explicit error reporting.
 * Resolves on `load`; rejects on `error`, `abort`, or timeout.
 *
 * @param {string} src
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<void>}
 */
export function loadScript(src, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.async = true;
        s.crossOrigin = 'anonymous';
        let done = false;
        const settled = (ok, e) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            ok ? resolve() : reject(e);
        };
        const timer = setTimeout(
            () => settled(false, new Error(`Script timeout after ${timeoutMs}ms: ${src}`)),
            timeoutMs,
        );
        s.onload = () => settled(true);
        s.onerror = (ev) => settled(false, new Error(`Script load error: ${src}${ev?.message ? ' — ' + ev.message : ''}`));
        s.onabort = () => settled(false, new Error(`Script load aborted: ${src}`));
        document.head.appendChild(s);
    });
}
