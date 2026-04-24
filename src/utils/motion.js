/**
 * Runtime reduced-motion detection.
 * Reads the `prefers-reduced-motion: reduce` media query each call so the
 * result always reflects the current system preference.
 */
export const prefersReducedMotion = () =>
    !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
