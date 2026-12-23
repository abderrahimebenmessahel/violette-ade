import { isAbsolute, join } from "node:path";
import { isSlugId, violetteError } from "@violette/contracts";
import type {
  HostProviderConfiguration,
  RuntimeHostConfig,
} from "../composition/types.ts";

/** Flags accepted by the sidecar binary. Every one is explicit; no env read. */
const FLAGS = new Set([
  "storage-root",
  "canon-dir",
  "blob-dir",
  "project-root",
  "project",
  "task",
  "branch",
  "repair-decision",
  "unlock-decision",
  "provider",
  "max-frame-bytes",
  "subscription-queue",
  "composition",
]);

const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_SUBSCRIPTION_QUEUE = 512;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export interface ParsedSidecarArgs {
  config: RuntimeHostConfig;
  /** Module that exports `createRuntimeComposition(config)`. */
  composition: string;
}

/**
 * Parse the sidecar's startup configuration.
 *
 * Storage roots and scope are injected. Provider configuration is explicit and
 * carries a `SecretRef` handle at most -- never a key value, so nothing
 * sensitive can appear in the process listing. Human repair/override decisions
 * are separate flags; their presence *is* the explicit confirmation.
 */
export function parseSidecarArgs(argv: readonly string[]): ParsedSidecarArgs {
  const raw = parseFlags(argv);

  const storageRoot = requiredPath(raw, "storage-root");
  const canonDir = optionalPath(raw, "canon-dir") ?? join(storageRoot, ".violette", "canon");
  const blobDir = optionalPath(raw, "blob-dir") ?? join(storageRoot, ".violette", "blobs");
  const projectRoot = optionalPath(raw, "project-root") ?? storageRoot;

  const projectId = requiredSlug(raw, "project");
  const taskId = requiredSlug(raw, "task");
  const branchId = optionalSlug(raw, "branch") ?? "main";

  const composition = requiredValue(raw, "composition");
  if (composition.length > 4096 || MAX_CONTROL_CHARS.test(composition)) {
    throw invalidParams("composition must be a short path or module specifier");
  }

  const repairDecision = decisionValue(raw, "repair-decision");
  const unlockDecision = decisionValue(raw, "unlock-decision");
  const provider = providerValue(raw, "provider");

  const maxFrameBytes = integerValue(
    raw,
    "max-frame-bytes",
    DEFAULT_MAX_FRAME_BYTES,
    1_024,
    16 * 1024 * 1024,
  );
  const subscriptionQueue = integerValue(
    raw,
    "subscription-queue",
    DEFAULT_SUBSCRIPTION_QUEUE,
    1,
    65_536,
  );

  return {
    composition,
    config: {
      storageRoot,
      canonDir,
      blobDir,
      projectRoot,
      scope: { projectId, taskId, branchId },
      repair: repairDecision === null ? null : { decisionId: repairDecision, confirmed: true },
      leaseOverride: unlockDecision === null ? null : { decisionId: unlockDecision, confirmed: true },
      provider,
      maxFrameBytes,
      subscriptionQueue,
    },
  };
}

function parseFlags(argv: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || token.length === 0) continue;
    if (!token.startsWith("--")) {
      throw invalidParams(`unexpected argument: ${token}`);
    }
    const equals = token.indexOf("=");
    const name = equals >= 0 ? token.slice(2, equals) : token.slice(2);
    if (!FLAGS.has(name)) throw invalidParams(`unknown flag: --${name}`);
    if (flags.has(name)) throw invalidParams(`duplicate flag: --${name}`);
    let value: string | undefined;
    if (equals >= 0) {
      value = token.slice(equals + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw invalidParams(`missing value for --${name}`);
      }
      value = next;
      index += 1;
    }
    if (value.length === 0) throw invalidParams(`empty value for --${name}`);
    flags.set(name, value);
  }
  return flags;
}

function requiredValue(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined) throw invalidParams(`--${name} is required`);
  return value;
}

function requiredPath(flags: Map<string, string>, name: string): string {
  return assertAbsolutePath(requiredValue(flags, name), name);
}

function optionalPath(flags: Map<string, string>, name: string): string | null {
  const value = flags.get(name);
  return value === undefined ? null : assertAbsolutePath(value, name);
}

function assertAbsolutePath(value: string, name: string): string {
  if (!isAbsolute(value)) {
    throw invalidParams(`--${name} must be an absolute path`, { flag: name });
  }
  if (value.length > 32_768 || MAX_CONTROL_CHARS.test(value)) {
    throw invalidParams(`--${name} contains invalid characters`, { flag: name });
  }
  return value;
}

function requiredSlug(flags: Map<string, string>, name: string): string {
  const value = requiredValue(flags, name);
  if (!isSlugId(value)) throw invalidParams(`--${name} is not a valid slug`, { flag: name });
  return value;
}

function optionalSlug(flags: Map<string, string>, name: string): string | null {
  const value = flags.get(name);
  if (value === undefined) return null;
  if (!isSlugId(value)) throw invalidParams(`--${name} is not a valid slug`, { flag: name });
  return value;
}

function decisionValue(flags: Map<string, string>, name: string): string | null {
  const value = flags.get(name);
  if (value === undefined) return null;
  if (value.trim().length === 0 || value.length > 128 || MAX_CONTROL_CHARS.test(value)) {
    throw invalidParams(`--${name} must be a non-empty decision id`, { flag: name });
  }
  return value;
}

function integerValue(
  flags: Map<string, string>,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const value = flags.get(name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw invalidParams(`--${name} must be an integer in [${minimum}, ${maximum}]`, {
      flag: name,
    });
  }
  return parsed;
}

function providerValue(
  flags: Map<string, string>,
  name: string,
): HostProviderConfiguration | null {
  const value = flags.get(name);
  if (value === undefined) return null;
  if (value.length > 8192 || MAX_CONTROL_CHARS.test(value)) {
    throw invalidParams(`--${name} contains invalid characters`, { flag: name });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalidParams(`--${name} must be a JSON object`, { flag: name });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidParams(`--${name} must be a JSON object`, { flag: name });
  }
  const record = parsed as Record<string, unknown>;
  const allowed = new Set([
    "providerId",
    "model",
    "transport",
    "baseUrl",
    "credential",
    "maxOutputBytes",
    "networkEnabled",
    "allowLoopbackHttp",
    "allowPrivateNetwork",
    "timeoutMs",
  ]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      // Rejecting unknown keys is what keeps a raw key from being smuggled in
      // as `apiKey` or similar.
      throw invalidParams(`provider config has an unknown field: ${key}`);
    }
  }

  const providerId = requireNonEmptyString(record, "providerId");
  const model = requireNonEmptyString(record, "model");
  const transport = record["transport"];
  if (transport !== "fake" && transport !== "http") {
    throw invalidParams("provider.transport must be fake or http");
  }
  const networkEnabled = record["networkEnabled"];
  if (networkEnabled !== undefined && typeof networkEnabled !== "boolean") {
    throw invalidParams("provider.networkEnabled must be a boolean");
  }
  const allowLoopbackHttp = record["allowLoopbackHttp"];
  if (allowLoopbackHttp !== undefined && typeof allowLoopbackHttp !== "boolean") {
    throw invalidParams("provider.allowLoopbackHttp must be a boolean");
  }
  const allowPrivateNetwork = record["allowPrivateNetwork"];
  if (allowPrivateNetwork !== undefined && typeof allowPrivateNetwork !== "boolean") {
    throw invalidParams("provider.allowPrivateNetwork must be a boolean");
  }
  const timeoutMs = record["timeoutMs"];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 10 * 60_000)
  ) {
    throw invalidParams("provider.timeoutMs must be an integer in [1, 600000]");
  }
  const maxOutputBytes = record["maxOutputBytes"];
  if (
    maxOutputBytes !== undefined &&
    (typeof maxOutputBytes !== "number" ||
      !Number.isSafeInteger(maxOutputBytes) ||
      maxOutputBytes < 1 ||
      maxOutputBytes > 16 * 1024 * 1024)
  ) {
    throw invalidParams("provider.maxOutputBytes must be a positive integer");
  }
  const baseUrl = record["baseUrl"];
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== "string" || baseUrl.length === 0) {
      throw invalidParams("provider.baseUrl must be a non-empty string");
    }
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw invalidParams("provider.baseUrl must be an absolute URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw invalidParams("provider.baseUrl must use http or https");
    }
  }
  const credential = record["credential"];
  if (credential !== undefined) {
    if (typeof credential !== "object" || credential === null || Array.isArray(credential)) {
      throw invalidParams("provider.credential must be a SecretRef object");
    }
    const ref = credential as Record<string, unknown>;
    const refKeys = Object.keys(ref);
    if (refKeys.length !== 2 || ref["kind"] !== "secret-ref") {
      throw invalidParams("provider.credential must be { kind: 'secret-ref', handle }");
    }
    if (
      typeof ref["handle"] !== "string" ||
      ref["handle"].length === 0 ||
      ref["handle"].length > 256 ||
      MAX_CONTROL_CHARS.test(ref["handle"])
    ) {
      throw invalidParams("provider.credential.handle is invalid");
    }
  }

  if (transport === "http") {
    if (networkEnabled !== true) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "http provider requires networkEnabled: true");
    }
    if (baseUrl === undefined) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "http provider requires an explicit baseUrl");
    }
    if (credential === undefined) {
      throw violetteError("PROVIDER_CONFIG_REQUIRED", "http provider requires a SecretRef credential");
    }
  }

  return {
    networkEnabled: networkEnabled === true,
    ...(allowLoopbackHttp === true ? { allowLoopbackHttp: true } : {}),
    ...(allowPrivateNetwork === true ? { allowPrivateNetwork: true } : {}),
    ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    config: {
      providerId,
      model,
      transport,
      ...(typeof baseUrl === "string" ? { baseUrl } : {}),
      ...(credential === undefined
        ? {}
        : { credential: credential as { kind: "secret-ref"; handle: string } }),
      maxOutputBytes:
        typeof maxOutputBytes === "number" ? maxOutputBytes : DEFAULT_MAX_OUTPUT_BYTES,
    },
  };
}

function requireNonEmptyString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw invalidParams(`provider.${field} must be a non-empty string`);
  }
  return value;
}

function invalidParams(message: string, details?: Record<string, string>): import("@violette/contracts").VioletteError {
  return violetteError("INVALID_PARAMS", message, details === undefined ? {} : { details });
}
