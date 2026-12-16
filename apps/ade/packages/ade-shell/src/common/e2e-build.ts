/**
 * Compile-time constant for the packaged E2E control surface.
 *
 * The committed normal build compiles `E2E_BUILD === false`. The explicitly
 * designated E2E build (`scripts/build-e2e.mjs`) temporarily replaces this
 * module (and the E2E-only modules) with the build-time template under
 * `packages/ade-shell/e2e/`, builds, and restores this stub afterwards.
 *
 * The normal package therefore contains no E2E control surface at all, not
 * merely a false runtime gate.
 */
export const E2E_BUILD = false;
