/**
 * Backend provider configuration, OS-keychain credential storage, and explicit
 * connection testing for the normal app.
 *
 * The API key is accepted from the renderer once, stored only through the
 * injected keychain adapter, and never returned to the renderer or written to
 * the provider metadata file, logs, Canon, blobs, or error messages.
 *
 * The normal production adapter uses keytar. A separate file-backed adapter is
 * selected only when the test harness explicitly sets `VIOLETTE_TEST_HOOKS=1`
 * and an absolute `VIOLETTE_TEST_KEYCHAIN_FILE` path; it is never implicit.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { VioletteError } from "../../common/contracts";
import { validateProviderEndpoint } from "../../common/provider-policy";
import type {
  ProviderCredentialStatus,
  ProviderSettingsInput,
  ProviderSettingsMetadata,
  ProviderSettingsResult,
  ProviderSettingsView,
  ProviderTestResult,
} from "../../common/rpc";
import type { RuntimeProviderConfig } from "../runtime/client-sdk-adapter";

export const PROVIDER_KEYCHAIN_SERVICE = "violette.ade.provider";
export const PROVIDER_CONFIG_FILENAME = "provider-config.json";
export const PROVIDER_ID = "openai-compatible" as const;
export const DEFAULT_PROVIDER_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000;
const TEST_CONNECTION_TIMEOUT_MS = 15_000;

export interface KeychainAdapter {
  available(): Promise<boolean>;
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
}

interface KeytarLike {
  getPassword(service: string, account: string): Promise<string | null>;
  setPassword(service: string, account: string, password: string): Promise<void>;
  deletePassword(service: string, account: string): Promise<boolean>;
}

interface TestKeychainFile {
  version: 1;
  entries: Array<{ service: string; account: string; secret: string }>;
}

export interface StoredProviderConfig {
  version: 1;
  providerId: typeof PROVIDER_ID;
  label: string;
  baseUrl: string;
  model: string;
  networkEnabled: boolean;
  allowLoopbackHttp: boolean;
  allowPrivateNetwork: boolean;
  credentialHandle: string;
  updatedAt: string;
}

export interface ProviderSettingsServiceOptions {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  keychain?: KeychainAdapter;
  fetchImpl?: TestFetchLike;
  connectionTimeoutMs?: number;
}

export interface TestFetchInit {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect: "manual";
}

export interface TestFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly redirected?: boolean;
  readonly body?: { cancel?(): Promise<void> | void } | null;
}

export type TestFetchLike = (url: string, init: TestFetchInit) => Promise<TestFetchResponse>;

class KeychainUnavailableError extends Error {
  constructor() {
    super("OS keychain is unavailable");
    this.name = "KeychainUnavailableError";
  }
}

export function providerConfigError(
  message: string,
  reason: string,
): VioletteError {
  return {
    code: "PROVIDER_CONFIG_REQUIRED",
    message,
    retryable: false,
    details: { reason },
  };
}

export function credentialHandleFor(baseUrl: string, model: string): string {
  const digest = createHash("sha256")
    .update(`${PROVIDER_ID}\n${baseUrl.trim()}\n${model.trim()}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `provider-${digest}`;
}

function keychainError(error: unknown): VioletteError {
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "PROVIDER_CONFIG_REQUIRED"
  ) {
    return error as VioletteError;
  }
  return providerConfigError("OS keychain is unavailable", "keychain_unavailable");
}

function keytarLoaderPaths(): string[] {
  const candidates: string[] = [];
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resources === "string" && resources.length > 0 && path.isAbsolute(resources)) {
    candidates.push(path.join(resources, "app.asar.unpacked", "node_modules", "keytar"));
    candidates.push(path.join(resources, "app.asar", "node_modules", "keytar"));
  }
  return candidates;
}

/** OS keychain adapter backed by the existing keytar native dependency. */
export function createKeytarKeychainAdapter(
  keytarLoader?: () => unknown,
): KeychainAdapter {
  const loadKeytar = (): KeytarLike => {
    if (keytarLoader !== undefined) {
      const loaded = keytarLoader() as Partial<KeytarLike> | null;
      if (
        loaded !== null &&
        typeof loaded === "object" &&
        typeof loaded.getPassword === "function" &&
        typeof loaded.setPassword === "function" &&
        typeof loaded.deletePassword === "function"
      ) {
        return loaded as KeytarLike;
      }
      throw new KeychainUnavailableError();
    }
    const requireFromHere = createRequire(
      typeof __filename === "string" && __filename.length > 0
        ? __filename
        : path.join(process.cwd(), "provider-service.js"),
    );
    const keytarName = "keytar";
    const moduleCandidates: Array<() => unknown> = [
      () => requireFromHere(keytarName),
      ...keytarLoaderPaths().map(candidate => () => requireFromHere(candidate)),
    ];
    for (const load of moduleCandidates) {
      try {
        const loaded = load() as Partial<KeytarLike> | null;
        if (
          loaded !== null &&
          typeof loaded === "object" &&
          typeof loaded.getPassword === "function" &&
          typeof loaded.setPassword === "function" &&
          typeof loaded.deletePassword === "function"
        ) {
          return loaded as KeytarLike;
        }
      } catch {
        // Try the next resolution path.
      }
    }
    throw new KeychainUnavailableError();
  };
  let keytar: KeytarLike | null = null;
  const getKeytar = (): KeytarLike => {
    if (keytar === null) keytar = loadKeytar();
    return keytar;
  };
  return {
    async available(): Promise<boolean> {
      try {
        getKeytar();
        return true;
      } catch {
        return false;
      }
    },
    async getPassword(service: string, account: string): Promise<string | null> {
      try {
        const value = await getKeytar().getPassword(service, account);
        return typeof value === "string" && value.length > 0 ? value : null;
      } catch {
        throw new KeychainUnavailableError();
      }
    },
    async setPassword(service: string, account: string, password: string): Promise<void> {
      try {
        await getKeytar().setPassword(service, account, password);
      } catch {
        throw new KeychainUnavailableError();
      }
    },
    async deletePassword(service: string, account: string): Promise<boolean> {
      try {
        return await getKeytar().deletePassword(service, account);
      } catch {
        throw new KeychainUnavailableError();
      }
    },
  };
}

/** Test-only file-backed keychain adapter. The password never leaves it. */
export function createTestFileKeychainAdapter(filePath: string): KeychainAdapter {
  if (!path.isAbsolute(filePath)) {
    throw new Error("VIOLETTE_TEST_KEYCHAIN_FILE must be absolute");
  }
  const readEntries = (): TestKeychainFile["entries"] => {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<TestKeychainFile>;
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(
        entry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof entry.service === "string" &&
          typeof entry.account === "string" &&
          typeof entry.secret === "string",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new KeychainUnavailableError();
    }
  };
  const writeEntries = (entries: TestKeychainFile["entries"]): void => {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const temp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(
        temp,
        `${JSON.stringify({ version: 1, entries }, undefined, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      fs.renameSync(temp, filePath);
    } catch {
      throw new KeychainUnavailableError();
    }
  };
  return {
    async available(): Promise<boolean> {
      try {
        fs.accessSync(path.dirname(filePath), fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    async getPassword(service: string, account: string): Promise<string | null> {
      const found = readEntries().find(
        entry => entry.service === service && entry.account === account,
      );
      return found === undefined ? null : found.secret;
    },
    async setPassword(service: string, account: string, password: string): Promise<void> {
      const entries = readEntries().filter(
        entry => !(entry.service === service && entry.account === account),
      );
      entries.push({ service, account, secret: password });
      writeEntries(entries);
    },
    async deletePassword(service: string, account: string): Promise<boolean> {
      const entries = readEntries();
      const filtered = entries.filter(
        entry => !(entry.service === service && entry.account === account),
      );
      if (filtered.length === entries.length) return false;
      writeEntries(filtered);
      return true;
    },
  };
}

export function createDefaultKeychainAdapter(
  env: NodeJS.ProcessEnv = process.env,
): KeychainAdapter {
  const testFile = env["VIOLETTE_TEST_KEYCHAIN_FILE"];
  if (
    env["VIOLETTE_TEST_HOOKS"] === "1" &&
    typeof testFile === "string" &&
    testFile.length > 0 &&
    path.isAbsolute(testFile)
  ) {
    return createTestFileKeychainAdapter(testFile);
  }
  return createKeytarKeychainAdapter();
}

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  return env["VIOLETTE_STATE_DIR"] ?? path.join(os.homedir(), ".violette", "ade");
}

function normalizeOptionalSecret(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value;
}

function validateNonSecretText(
  value: unknown,
  label: string,
  maximum: number,
): string | VioletteError {
  if (typeof value !== "string") {
    return providerConfigError(`${label} is required`, "invalid_provider_settings");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maximum || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return providerConfigError(
      `${label} must be 1-${maximum} printable characters`,
      "invalid_provider_settings",
    );
  }
  return trimmed;
}

function validateSettingsInput(
  input: ProviderSettingsInput,
): { ok: true; value: Omit<ProviderSettingsInput, "apiKey"> & { apiKey: string | null } } | { ok: false; error: VioletteError } {
  const label = validateNonSecretText(input.label, "Provider label", 80);
  if (typeof label !== "string") return { ok: false, error: label };
  const model = validateNonSecretText(input.model, "Model", 128);
  if (typeof model !== "string") return { ok: false, error: model };
  const baseUrlValue = validateNonSecretText(input.baseUrl, "Base URL", 2048);
  if (typeof baseUrlValue !== "string") return { ok: false, error: baseUrlValue };
  if (
    typeof input.networkEnabled !== "boolean" ||
    typeof input.allowLoopbackHttp !== "boolean" ||
    typeof input.allowPrivateNetwork !== "boolean"
  ) {
    return {
      ok: false,
      error: providerConfigError("Network settings must be booleans", "invalid_provider_settings"),
    };
  }
  const endpoint = validateProviderEndpoint({
    baseUrl: baseUrlValue,
    networkEnabled: true,
    allowLoopbackHttp: input.allowLoopbackHttp,
    allowPrivateNetwork: input.allowPrivateNetwork,
  });
  if (!endpoint.ok) {
    return { ok: false, error: providerConfigError(endpoint.message, endpoint.reason) };
  }
  const apiKey = normalizeOptionalSecret(input.apiKey);
  if (
    apiKey !== null &&
    (apiKey.length > 8192 || /[\u0000-\u001f\u007f]/.test(apiKey))
  ) {
    return {
      ok: false,
      error: providerConfigError("API key contains invalid characters", "invalid_api_key"),
    };
  }
  return {
    ok: true,
    value: {
      label,
      baseUrl: endpoint.url.toString().replace(/\/$/, ""),
      model,
      apiKey,
      networkEnabled: input.networkEnabled,
      allowLoopbackHttp: input.allowLoopbackHttp,
      allowPrivateNetwork: input.allowPrivateNetwork,
    },
  };
}

function statusFailure(status: number): VioletteError {
  if (status >= 300 && status < 400) {
    return {
      code: "PROVIDER_FAILED",
      message: "provider redirects are not allowed",
      retryable: false,
      details: { reason: "redirect_blocked", status },
    };
  }
  if (status === 401 || status === 403) {
    return {
      code: "PROVIDER_FAILED",
      message: "provider authentication failed",
      retryable: false,
      details: { reason: "authentication_failed", status },
    };
  }
  if (status === 429) {
    return {
      code: "PROVIDER_FAILED",
      message: "provider rate limit exceeded",
      retryable: false,
      details: { reason: "rate_limited", status },
    };
  }
  if (status === 408 || status === 504) {
    return {
      code: "PROVIDER_FAILED",
      message: "provider request timed out",
      retryable: false,
      details: { reason: "timeout", status },
    };
  }
  if (status >= 500) {
    return {
      code: "PROVIDER_FAILED",
      message: "provider returned a server error",
      retryable: false,
      details: { reason: "provider_unavailable", status },
    };
  }
  return {
    code: "PROVIDER_FAILED",
    message: "provider rejected the request",
    retryable: false,
    details: { reason: "request_rejected", status },
  };
}

function defaultFetch(): TestFetchLike | null {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== "function") return null;
  return (url, init) => (candidate as TestFetchLike)(url, init);
}

export class ProviderSettingsService {
  protected readonly stateFile: string;
  protected readonly keychain: KeychainAdapter;
  protected readonly fetchImpl: TestFetchLike | null;
  protected readonly connectionTimeoutMs: number;

  constructor(options: ProviderSettingsServiceOptions = {}) {
    const env = options.env ?? process.env;
    const stateDir = options.stateDir ?? defaultStateDir(env);
    this.stateFile = path.join(stateDir, PROVIDER_CONFIG_FILENAME);
    this.keychain = options.keychain ?? createDefaultKeychainAdapter(env);
    this.fetchImpl = options.fetchImpl ?? defaultFetch();
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? TEST_CONNECTION_TIMEOUT_MS;
  }

  loadConfig(): StoredProviderConfig | null {
    try {
      if (!fs.existsSync(this.stateFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as Partial<StoredProviderConfig>;
      if (
        parsed.version !== 1 ||
        parsed.providerId !== PROVIDER_ID ||
        typeof parsed.label !== "string" ||
        typeof parsed.baseUrl !== "string" ||
        typeof parsed.model !== "string" ||
        typeof parsed.networkEnabled !== "boolean" ||
        typeof parsed.allowLoopbackHttp !== "boolean" ||
        typeof parsed.allowPrivateNetwork !== "boolean" ||
        typeof parsed.credentialHandle !== "string" ||
        typeof parsed.updatedAt !== "string"
      ) {
        return null;
      }
      return {
        version: 1,
        providerId: PROVIDER_ID,
        label: parsed.label,
        baseUrl: parsed.baseUrl,
        model: parsed.model,
        networkEnabled: parsed.networkEnabled,
        allowLoopbackHttp: parsed.allowLoopbackHttp,
        allowPrivateNetwork: parsed.allowPrivateNetwork,
        credentialHandle: parsed.credentialHandle,
        updatedAt: parsed.updatedAt,
      };
    } catch {
      return null;
    }
  }

  protected writeConfig(config: StoredProviderConfig): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const temp = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(config, undefined, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(temp, this.stateFile);
  }

  protected deleteConfig(): void {
    fs.rmSync(this.stateFile, { force: true });
  }

  async getSettings(): Promise<ProviderSettingsView> {
    const config = this.loadConfig();
    let keychainAvailable = true;
    let credentialStatus: ProviderCredentialStatus = "not-configured";
    try {
      keychainAvailable = await this.keychain.available();
    } catch {
      keychainAvailable = false;
    }
    if (config !== null) {
      if (!keychainAvailable) {
        credentialStatus = "keychain-unavailable";
      } else {
        try {
          const value = await this.keychain.getPassword(
            PROVIDER_KEYCHAIN_SERVICE,
            config.credentialHandle,
          );
          credentialStatus = value !== null && value.length > 0 ? "configured" : "not-configured";
        } catch {
          keychainAvailable = false;
          credentialStatus = "keychain-unavailable";
        }
      }
    }
    const provider: ProviderSettingsMetadata | null =
      config === null
        ? null
        : {
            label: config.label,
            providerId: PROVIDER_ID,
            baseUrl: config.baseUrl,
            model: config.model,
            networkEnabled: config.networkEnabled,
            allowLoopbackHttp: config.allowLoopbackHttp,
            allowPrivateNetwork: config.allowPrivateNetwork,
          };
    return {
      configured:
        config !== null &&
        config.networkEnabled &&
        credentialStatus === "configured",
      saved: config !== null,
      credentialStatus,
      keychainAvailable,
      provider,
    };
  }

  async saveSettings(input: ProviderSettingsInput): Promise<ProviderSettingsResult> {
    const validated = validateSettingsInput(input);
    if (!validated.ok) {
      return { ok: false, settings: await this.getSettings(), error: validated.error };
    }
    const value = validated.value;
    const handle = credentialHandleFor(value.baseUrl, value.model);
    const existing = this.loadConfig();
    try {
      const available = await this.keychain.available();
      if (!available) {
        return {
          ok: false,
          settings: await this.getSettings(),
          error: providerConfigError("OS keychain is unavailable", "keychain_unavailable"),
        };
      }
      if (value.apiKey === null && value.networkEnabled) {
        const existingSecret =
          existing !== null && existing.credentialHandle === handle
            ? await this.keychain.getPassword(PROVIDER_KEYCHAIN_SERVICE, handle).catch(() => null)
            : null;
        if (existingSecret === null) {
          return {
            ok: false,
            settings: await this.getSettings(),
            error: providerConfigError(
              "An API key is required when enabling network access or changing the provider endpoint/model",
              "api_key_required",
            ),
          };
        }
      }
      if (value.apiKey !== null) {
        await this.keychain.setPassword(PROVIDER_KEYCHAIN_SERVICE, handle, value.apiKey);
      }
      if (existing !== null && existing.credentialHandle !== handle) {
        await this.keychain
          .deletePassword(PROVIDER_KEYCHAIN_SERVICE, existing.credentialHandle)
          .catch(() => false);
      }
      const config: StoredProviderConfig = {
        version: 1,
        providerId: PROVIDER_ID,
        label: value.label,
        baseUrl: value.baseUrl,
        model: value.model,
        networkEnabled: value.networkEnabled,
        allowLoopbackHttp: value.allowLoopbackHttp,
        allowPrivateNetwork: value.allowPrivateNetwork,
        credentialHandle: handle,
        updatedAt: new Date().toISOString(),
      };
      this.writeConfig(config);
      return { ok: true, settings: await this.getSettings() };
    } catch (error) {
      return {
        ok: false,
        settings: await this.getSettings(),
        error: keychainError(error),
      };
    }
  }

  async deleteSettings(): Promise<ProviderSettingsResult> {
    const existing = this.loadConfig();
    let failure: VioletteError | null = null;
    if (existing !== null) {
      try {
        const available = await this.keychain.available();
        if (!available) {
          throw new KeychainUnavailableError();
        }
        await this.keychain.deletePassword(
          PROVIDER_KEYCHAIN_SERVICE,
          existing.credentialHandle,
        );
      } catch (error) {
        failure = keychainError(error);
      }
    }
    this.deleteConfig();
    const settings = await this.getSettings();
    return failure === null
      ? { ok: true, settings }
      : { ok: false, settings, error: failure };
  }

  async getRuntimeProviderConfig(): Promise<RuntimeProviderConfig | null> {
    const config = this.loadConfig();
    if (config === null || !config.networkEnabled) return null;
    try {
      const available = await this.keychain.available();
      if (!available) return null;
      const secret = await this.keychain.getPassword(
        PROVIDER_KEYCHAIN_SERVICE,
        config.credentialHandle,
      );
      if (secret === null || secret.length === 0) return null;
    } catch {
      return null;
    }
    return {
      providerId: PROVIDER_ID,
      model: config.model,
      transport: "http",
      baseUrl: config.baseUrl,
      credential: { kind: "secret-ref", handle: config.credentialHandle },
      maxOutputBytes: DEFAULT_PROVIDER_OUTPUT_BYTES,
      networkEnabled: true,
      allowLoopbackHttp: config.allowLoopbackHttp,
      allowPrivateNetwork: config.allowPrivateNetwork,
      timeoutMs: DEFAULT_PROVIDER_TIMEOUT_MS,
    };
  }

  async testConnection(): Promise<ProviderTestResult> {
    const config = this.loadConfig();
    if (config === null) {
      return {
        ok: false,
        status: null,
        latencyMs: null,
        error: providerConfigError(
          "Save provider settings before testing the connection.",
          "provider_not_configured",
        ),
      };
    }
    if (!config.networkEnabled) {
      return {
        ok: false,
        status: null,
        latencyMs: null,
        error: providerConfigError(
          "Network enablement is required before testing the connection.",
          "network_not_enabled",
        ),
      };
    }
    const endpoint = validateProviderEndpoint({
      baseUrl: config.baseUrl,
      networkEnabled: true,
      allowLoopbackHttp: config.allowLoopbackHttp,
      allowPrivateNetwork: config.allowPrivateNetwork,
    });
    if (!endpoint.ok) {
      return {
        ok: false,
        status: null,
        latencyMs: null,
        error: providerConfigError(endpoint.message, endpoint.reason),
      };
    }
    let secret: string | null;
    try {
      if (!(await this.keychain.available())) {
        return {
          ok: false,
          status: null,
          latencyMs: null,
          error: providerConfigError("OS keychain is unavailable", "keychain_unavailable"),
        };
      }
      secret = await this.keychain.getPassword(
        PROVIDER_KEYCHAIN_SERVICE,
        config.credentialHandle,
      );
    } catch {
      return {
        ok: false,
        status: null,
        latencyMs: null,
        error: providerConfigError("OS keychain is unavailable", "keychain_unavailable"),
      };
    }
    if (secret === null || secret.length === 0) {
      return {
        ok: false,
        status: null,
        latencyMs: null,
        error: providerConfigError(
          "Provider credential is not available in the OS keychain.",
          "credential_unavailable",
        ),
      };
    }
    const fetchImpl = this.fetchImpl;
    if (fetchImpl === null) {
      return {
        ok: false,
        status: null,
        latencyMs: null,
        error: {
          code: "INTERNAL_ERROR",
          message: "No fetch implementation is available.",
          retryable: false,
        },
      };
    }
    const base = endpoint.url.toString().endsWith("/")
      ? endpoint.url.toString()
      : `${endpoint.url.toString()}/`;
    const url = new URL("chat/completions", base).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.connectionTimeoutMs);
    const started = Date.now();
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages: [{ role: "user", content: "Reply with OK." }],
          max_tokens: 1,
          temperature: 0,
          stream: false,
        }),
        signal: controller.signal,
        redirect: "manual",
      });
      const latencyMs = Date.now() - started;
      // Never read or log the response body: it may echo credentials or data.
      await Promise.resolve(response.body?.cancel?.()).catch(() => undefined);
      if (response.redirected === true) {
        return { ok: false, status: response.status, latencyMs, error: statusFailure(response.status) };
      }
      if (!response.ok) {
        return { ok: false, status: response.status, latencyMs, error: statusFailure(response.status) };
      }
      return { ok: true, status: response.status, latencyMs, error: null };
    } catch (error) {
      if (controller.signal.aborted) {
        return {
          ok: false,
          status: null,
          latencyMs: Date.now() - started,
          error: {
            code: "PROVIDER_FAILED",
            message: "provider request timed out",
            retryable: false,
            details: { reason: "timeout" },
          },
        };
      }
      void error;
      return {
        ok: false,
        status: null,
        latencyMs: Date.now() - started,
        error: {
          code: "PROVIDER_FAILED",
          message: "provider request failed",
          retryable: false,
          details: { reason: "network_error" },
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
