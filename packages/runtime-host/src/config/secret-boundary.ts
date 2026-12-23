import { violetteError, type SecretRef } from "@violette/contracts";
import type { SecretBoundary, SecretSource } from "../composition/types.ts";

/**
 * The host configuration boundary for credentials.
 *
 * This module is the only place in the runtime host that can turn a
 * `SecretRef` into a value. It has no default source: the sidecar binary
 * supplies none (so an `http` provider fails closed), and an embedding host
 * must inject an explicit source (for example an OS keychain adapter). It
 * never reads an environment variable and never logs, serializes, or returns a
 * value through an event.
 */
export function createInjectedSecretBoundary(source: SecretSource | null): SecretBoundary | null {
  if (source === null) return null;
  return {
    async resolve(ref: SecretRef): Promise<string> {
      if (ref.kind !== "secret-ref" || ref.handle.length === 0) {
        throw violetteError("PROVIDER_CONFIG_REQUIRED", "invalid SecretRef");
      }
      const value = await source.read(ref.handle);
      if (typeof value !== "string" || value.length === 0) {
        throw violetteError("PROVIDER_CONFIG_REQUIRED", "credential is not available", {
          details: { handle: ref.handle },
        });
      }
      return value;
    },
  };
}
