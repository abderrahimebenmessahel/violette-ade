import type { HostProviderFactory } from "@violette/runtime-core";

/**
 * Build-time injection point for the explicitly designated E2E bundle.
 *
 * The normal `src/index.ts` entry never imports the deterministic provider
 * module, so the normal bundle contains no reference to it at all. The E2E
 * entry (`src/index.e2e.ts`) installs the factory before the composition is
 * opened.
 */
let hostProviderFactory: HostProviderFactory | undefined;

export function setHostProviderFactory(factory: HostProviderFactory | undefined): void {
  hostProviderFactory = factory;
}

export function getHostProviderFactory(): HostProviderFactory | undefined {
  return hostProviderFactory;
}
