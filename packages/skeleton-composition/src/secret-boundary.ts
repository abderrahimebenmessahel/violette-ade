/**
 * Application-composition credential boundary.
 *
 * The sidecar receives only an explicit `SecretRef` handle in its provider
 * configuration. This module resolves that handle inside the sidecar from the
 * OS keychain through the existing keytar native dependency. It never reads a
 * credential from an environment variable, argv, JSON-RPC frame, or response,
 * and it never logs or serializes the resolved value.
 *
 * A separate development/test source exists only for explicitly injected
 * tests. It is selected only when `VIOLETTE_TEST_HOOKS=1` and an absolute
 * `VIOLETTE_TEST_KEYCHAIN_FILE` path is supplied by the test harness; the
 * normal production path uses the OS keychain source exclusively.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { violetteError } from "@violette/contracts";
import {
  createInjectedSecretBoundary,
  type SecretBoundary,
  type SecretSource,
} from "@violette/runtime-host";

export const PROVIDER_KEYCHAIN_SERVICE = "violette.ade.provider";

export interface KeytarLike {
  getPassword(service: string, account: string): Promise<string | null>;
}

export type KeytarLoader = () => KeytarLike | Promise<KeytarLike>;

export interface KeytarSecretSourceOptions {
  loadKeytar?: KeytarLoader;
  service?: string;
}

interface TestKeychainFile {
  version: 1;
  entries: Array<{ service: string; account: string; secret: string }>;
}

function validateHandle(handle: string): void {
  if (
    typeof handle !== "string" ||
    handle.length === 0 ||
    handle.length > 256 ||
    !/^[A-Za-z0-9._:-]+$/.test(handle)
  ) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", "invalid SecretRef");
  }
}

function unavailable(message = "OS keychain is unavailable"): never {
  throw violetteError("PROVIDER_CONFIG_REQUIRED", message, {
    details: { reason: "keychain_unavailable" },
  });
}

function defaultLoadKeytar(): KeytarLike {
  const require = createRequire(import.meta.url);
  // Dynamic resolution by a string variable keeps the composition bundle from
  // trying to bundle the native dependency; it is resolved from the Electron
  // app's unpacked node_modules at runtime.
  const keytarName = "keytar";
  try {
    const loaded = require(keytarName) as Partial<KeytarLike>;
    if (typeof loaded.getPassword === "function") return loaded as KeytarLike;
  } catch {
    // Fall through to explicit packaged-resource candidates below.
  }
  const resourcesRoot = packagedResourcesRoot();
  if (resourcesRoot !== null) {
    const candidates = [
      path.join(resourcesRoot, "app.asar.unpacked", "node_modules", keytarName),
      path.join(resourcesRoot, "app.asar", "node_modules", keytarName),
    ];
    for (const candidate of candidates) {
      try {
        const loaded = require(candidate) as Partial<KeytarLike>;
        if (typeof loaded.getPassword === "function") return loaded as KeytarLike;
      } catch {
        // Try the next candidate.
      }
    }
  }
  return unavailable();
}

function packagedResourcesRoot(): string | null {
  const explicit = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof explicit === "string" && explicit.length > 0 && path.isAbsolute(explicit)) {
    return explicit;
  }
  try {
    // <resources>/runtime/skeleton-composition/dist/index.js
    const here = fileURLToPath(import.meta.url);
    return path.resolve(path.dirname(here), "..", "..", "..");
  } catch {
    return null;
  }
}

/** OS-keychain source. The only production implementation. */
export function createKeytarSecretSource(options: KeytarSecretSourceOptions = {}): SecretSource {
  const service = options.service ?? PROVIDER_KEYCHAIN_SERVICE;
  const loadKeytar = options.loadKeytar ?? defaultLoadKeytar;
  let keytar: KeytarLike | null = null;
  return {
    async read(handle: string): Promise<string | null> {
      validateHandle(handle);
      if (keytar === null) {
        try {
          keytar = await loadKeytar();
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            (error as { code?: unknown }).code === "PROVIDER_CONFIG_REQUIRED"
          ) {
            throw error;
          }
          return unavailable();
        }
        if (keytar === null || typeof keytar.getPassword !== "function") {
          return unavailable();
        }
      }
      try {
        const value = await keytar.getPassword(service, handle);
        if (typeof value !== "string" || value.length === 0) return null;
        return value;
      } catch {
        return unavailable();
      }
    },
  };
}

/** Test-only file-backed secret source; never selected by default. */
export function createTestFileSecretSource(
  filePath: string,
  service = PROVIDER_KEYCHAIN_SERVICE,
): SecretSource {
  if (!path.isAbsolute(filePath)) {
    throw violetteError("PROVIDER_CONFIG_REQUIRED", "test keychain path must be absolute");
  }
  return {
    async read(handle: string): Promise<string | null> {
      validateHandle(handle);
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw violetteError("PROVIDER_CONFIG_REQUIRED", "test keychain is unavailable", {
          details: { reason: "keychain_unavailable" },
        });
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as Partial<TestKeychainFile>).version !== 1 ||
        !Array.isArray((parsed as Partial<TestKeychainFile>).entries)
      ) {
        throw violetteError("PROVIDER_CONFIG_REQUIRED", "test keychain is unavailable", {
          details: { reason: "keychain_unavailable" },
        });
      }
      for (const entry of (parsed as TestKeychainFile).entries) {
        if (
          typeof entry === "object" &&
          entry !== null &&
          entry.service === service &&
          entry.account === handle &&
          typeof entry.secret === "string" &&
          entry.secret.length > 0
        ) {
          return entry.secret;
        }
      }
      return null;
    },
  };
}

/**
 * The boundary injected into the sidecar composition. Normal production uses
 * the OS-keychain source; the test source is an explicit, separate opt-in for
 * the packaged test harness only.
 */
export function createRuntimeSecretBoundary(
  env: NodeJS.ProcessEnv = process.env,
  options: KeytarSecretSourceOptions = {},
): SecretBoundary {
  const testFile = env["VIOLETTE_TEST_KEYCHAIN_FILE"];
  if (
    env["VIOLETTE_TEST_HOOKS"] === "1" &&
    typeof testFile === "string" &&
    testFile.length > 0 &&
    path.isAbsolute(testFile)
  ) {
    return createInjectedSecretBoundary(createTestFileSecretSource(testFile))!;
  }
  return createInjectedSecretBoundary(createKeytarSecretSource(options))!;
}
