/**
 * Compile-time constant for the packaged E2E control surface.
 *
 * The normal build compiles `E2E_BUILD === false`, so the renderer can never
 * install `window.__violetteE2E`. `scripts/build-e2e.mjs` rewrites this file to
 * `true` for the duration of an explicitly designated E2E build and restores it
 * afterwards; the committed value is always `false`.
 *
 * The surface is additionally gated at runtime: the Theia backend must report
 * `enabled` (E2E build + `VIOLETTE_E2E=1`) before the frontend installs it.
 */
export const E2E_BUILD = false;

/** Name of the test-only window surface (A6 `e2e.controlSurface`). */
export const E2E_CONTROL_SURFACE = "__violetteE2E";
