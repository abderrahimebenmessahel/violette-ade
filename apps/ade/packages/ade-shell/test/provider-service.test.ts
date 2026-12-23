import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  PROVIDER_CONFIG_FILENAME,
  PROVIDER_KEYCHAIN_SERVICE,
  ProviderSettingsService,
  createKeytarKeychainAdapter,
  credentialHandleFor,
  type KeychainAdapter,
  type TestFetchInit,
  type TestFetchResponse,
} from "../src/node/provider/provider-service";

const SECRET = ["sk", "test", "provider", "double"].join("-");

class MemoryKeychain implements KeychainAdapter {
  readonly entries = new Map<string, string>();
  failAvailable = false;
  failRead = false;
  failWrite = false;
  failDelete = false;
  async available(): Promise<boolean> {
    return !this.failAvailable;
  }
  async getPassword(service: string, account: string): Promise<string | null> {
    if (this.failRead) throw new Error("keychain read failed");
    return this.entries.get(`${service}\u0000${account}`) ?? null;
  }
  async setPassword(service: string, account: string, password: string): Promise<void> {
    if (this.failWrite) throw new Error("keychain write failed");
    this.entries.set(`${service}\u0000${account}`, password);
  }
  async deletePassword(service: string, account: string): Promise<boolean> {
    if (this.failDelete) throw new Error("keychain delete failed");
    return this.entries.delete(`${service}\u0000${account}`);
  }
}

function tempStateDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "violette-provider-settings-"));
}

function input(overrides: Partial<Parameters<ProviderSettingsService["saveSettings"]>[0]> = {}) {
  return {
    label: "Local mock",
    baseUrl: "http://127.0.0.1:4567/v1",
    model: "mock-model",
    apiKey: SECRET,
    networkEnabled: true,
    allowLoopbackHttp: true,
    allowPrivateNetwork: false,
    ...overrides,
  };
}

test("saving stores the secret only in the keychain and exposes only non-secret metadata", async () => {
  const stateDir = tempStateDir();
  const keychain = new MemoryKeychain();
  try {
    const service = new ProviderSettingsService({ stateDir, keychain });
    const result = await service.saveSettings(input());
    assert.equal(result.ok, true);
    assert.equal(result.settings.configured, true);
    assert.equal(result.settings.saved, true);
    assert.equal(result.settings.credentialStatus, "configured");
    assert.deepEqual(result.settings.provider, {
      label: "Local mock",
      providerId: "openai-compatible",
      baseUrl: "http://127.0.0.1:4567/v1",
      model: "mock-model",
      networkEnabled: true,
      allowLoopbackHttp: true,
      allowPrivateNetwork: false,
    });
    assert.equal(JSON.stringify(result).includes(SECRET), false);
    assert.equal(JSON.stringify(result).includes("secret-ref"), false);

    const handle = credentialHandleFor("http://127.0.0.1:4567/v1", "mock-model");
    assert.match(handle, /^provider-[0-9a-f]{32}$/);
    assert.equal(handle.includes(SECRET), false);
    assert.equal(
      keychain.entries.get(`${PROVIDER_KEYCHAIN_SERVICE}\u0000${handle}`),
      SECRET,
    );
    const configFile = path.join(stateDir, PROVIDER_CONFIG_FILENAME);
    const raw = fs.readFileSync(configFile, "utf8");
    assert.equal(raw.includes(SECRET), false, "secret must not be persisted in the provider config file");
    assert.equal(raw.includes("apiKey"), false);
    assert.equal(raw.includes("credentialHandle"), true);
    assert.equal(fs.existsSync(path.join(stateDir, "last-project.json")), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("update preserves or rotates the credential; delete removes both metadata and secret", async () => {
  const stateDir = tempStateDir();
  const keychain = new MemoryKeychain();
  try {
    const service = new ProviderSettingsService({ stateDir, keychain });
    assert.equal((await service.saveSettings(input())).ok, true);
    const firstHandle = credentialHandleFor("http://127.0.0.1:4567/v1", "mock-model");

    // Label-only update with no api key keeps the existing keychain entry.
    const updated = await service.saveSettings(
      input({ label: "Renamed", apiKey: null }),
    );
    assert.equal(updated.ok, true);
    assert.equal(updated.settings.provider?.label, "Renamed");
    assert.equal(
      keychain.entries.get(`${PROVIDER_KEYCHAIN_SERVICE}\u0000${firstHandle}`),
      SECRET,
    );

    // Endpoint change requires a new key and removes the old key.
    const missingKey = await service.saveSettings(
      input({ baseUrl: "http://127.0.0.1:9999/v1", apiKey: null }),
    );
    assert.equal(missingKey.ok, false);
    assert.equal(missingKey.error.code, "PROVIDER_CONFIG_REQUIRED");
    assert.equal(missingKey.error.details?.reason, "api_key_required");

    const rotatedSecret = ["sk", "rotated", randomUUID()].join("-");
    const rotated = await service.saveSettings(
      input({ baseUrl: "http://127.0.0.1:9999/v1", model: "other-model", apiKey: rotatedSecret }),
    );
    assert.equal(rotated.ok, true);
    const secondHandle = credentialHandleFor("http://127.0.0.1:9999/v1", "other-model");
    assert.notEqual(secondHandle, firstHandle);
    assert.equal(keychain.entries.has(`${PROVIDER_KEYCHAIN_SERVICE}\u0000${firstHandle}`), false);
    assert.equal(
      keychain.entries.get(`${PROVIDER_KEYCHAIN_SERVICE}\u0000${secondHandle}`),
      rotatedSecret,
    );

    const deleted = await service.deleteSettings();
    assert.equal(deleted.ok, true);
    assert.equal(deleted.settings.configured, false);
    assert.equal(deleted.settings.saved, false);
    assert.equal(keychain.entries.size, 0);
    assert.equal(fs.existsSync(path.join(stateDir, PROVIDER_CONFIG_FILENAME)), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("endpoint policy is enforced and keychain failure fails closed with typed errors", async () => {
  const stateDir = tempStateDir();
  const keychain = new MemoryKeychain();
  try {
    const service = new ProviderSettingsService({ stateDir, keychain });
    const cases: Array<[string, string]> = [
      ["http://api.example.com/v1", "https_required"],
      ["http://127.0.0.1:4567/v1", "loopback_http_explicit_required"],
      ["http://169.254.169.254/latest", "metadata_endpoint_blocked"],
      ["https://169.254.169.254/v1", "metadata_endpoint_blocked"],
      ["https://10.0.0.5/v1", "private_network_explicit_required"],
    ];
    for (const [baseUrl, reason] of cases) {
      const result = await service.saveSettings(
        input({
          baseUrl,
          allowLoopbackHttp: baseUrl.startsWith("http://127.0.0.1") ? false : true,
          allowPrivateNetwork: false,
        }),
      );
      assert.equal(result.ok, false, `${baseUrl} must be rejected`);
      assert.equal(result.error.code, "PROVIDER_CONFIG_REQUIRED");
      assert.equal(result.error.details?.reason, reason, baseUrl);
      assert.equal(keychain.entries.size, 0);
    }

    keychain.failAvailable = true;
    const unavailable = await service.saveSettings(input());
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.error.code, "PROVIDER_CONFIG_REQUIRED");
    assert.equal(unavailable.error.details?.reason, "keychain_unavailable");
    assert.equal(unavailable.settings.configured, false);
    assert.equal(unavailable.settings.keychainAvailable, false);
    assert.equal(JSON.stringify(unavailable).includes(SECRET), false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("keytar adapter uses the injected test double and fails closed when unavailable", async () => {
  const store = new Map<string, string>();
  const calls: string[] = [];
  const adapter = createKeytarKeychainAdapter(() => ({
    async getPassword(service: string, account: string) {
      calls.push(`get:${service}:${account}`);
      return store.get(`${service}:${account}`) ?? null;
    },
    async setPassword(service: string, account: string, password: string) {
      calls.push(`set:${service}:${account}`);
      store.set(`${service}:${account}`, password);
    },
    async deletePassword(service: string, account: string) {
      calls.push(`delete:${service}:${account}`);
      return store.delete(`${service}:${account}`);
    },
  }));
  assert.equal(await adapter.available(), true);
  await adapter.setPassword("svc", "acct", "value");
  assert.equal(await adapter.getPassword("svc", "acct"), "value");
  assert.equal(await adapter.deletePassword("svc", "acct"), true);
  assert.equal(await adapter.getPassword("svc", "acct"), null);
  assert.deepEqual(calls, ["set:svc:acct", "get:svc:acct", "delete:svc:acct", "get:svc:acct"]);

  const unavailable = createKeytarKeychainAdapter(() => {
    throw new Error("native module missing");
  });
  assert.equal(await unavailable.available(), false);
  await assert.rejects(
    () => unavailable.getPassword("svc", "acct"),
    () => true,
  );
});

test("configuration and explicit connection test make no network request until the user tests", async () => {
  const stateDir = tempStateDir();
  const keychain = new MemoryKeychain();
  const requests: Array<{ url: string; init: TestFetchInit }> = [];
  const fetchImpl = async (url: string, init: TestFetchInit): Promise<TestFetchResponse> => {
    requests.push({ url, init });
    return {
      ok: true,
      status: 200,
      body: { cancel: async () => undefined },
    };
  };
  try {
    const service = new ProviderSettingsService({
      stateDir,
      keychain,
      fetchImpl,
      connectionTimeoutMs: 500,
    });
    const saved = await service.saveSettings(input());
    assert.equal(saved.ok, true);
    assert.equal(requests.length, 0, "saving settings must not make a network request");
    const settings = await service.getSettings();
    assert.equal(settings.configured, true);
    assert.equal(requests.length, 0, "reading status must not make a network request");
    const runtimeConfig = await service.getRuntimeProviderConfig();
    assert.equal(requests.length, 0, "building the sidecar config must not make a network request");
    assert.equal(runtimeConfig?.transport, "http");
    assert.equal(runtimeConfig?.credential?.kind, "secret-ref");
    assert.equal(JSON.stringify(runtimeConfig).includes(SECRET), false);
    assert.equal(JSON.stringify(runtimeConfig).includes("apiKey"), false);

    const tested = await service.testConnection();
    assert.equal(tested.ok, true);
    assert.equal(tested.status, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, "http://127.0.0.1:4567/v1/chat/completions");
    assert.equal(requests[0]?.init.redirect, "manual");
    assert.equal(requests[0]?.init.headers.authorization, `Bearer ${SECRET}`);
    assert.equal(requests[0]?.init.body.includes(SECRET), false);
    assert.equal(JSON.stringify(tested).includes(SECRET), false);

    await service.deleteSettings();
    assert.equal(requests.length, 1, "delete must not make a network request");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("explicit connection test maps redirects, auth, rate limit and timeouts to typed errors without secrets", async () => {
  const stateDir = tempStateDir();
  const keychain = new MemoryKeychain();
  try {
    const scenarios: Array<{
      response: TestFetchResponse | (() => Promise<TestFetchResponse>);
      reason: string;
      status: number | null;
    }> = [
      { response: { ok: false, status: 302, redirected: true }, reason: "redirect_blocked", status: 302 },
      { response: { ok: false, status: 401 }, reason: "authentication_failed", status: 401 },
      { response: { ok: false, status: 429 }, reason: "rate_limited", status: 429 },
      {
        response: () => new Promise<TestFetchResponse>(() => undefined),
        reason: "timeout",
        status: null,
      },
    ];
    for (const scenario of scenarios) {
      const service = new ProviderSettingsService({
        stateDir,
        keychain: new MemoryKeychain(),
        fetchImpl: async (_url, init) => {
          if (typeof scenario.response === "function") {
            return await new Promise<TestFetchResponse>((_resolve, reject) => {
              init.signal.addEventListener("abort", () => reject(new Error("aborted")));
            });
          }
          return scenario.response;
        },
        connectionTimeoutMs: 40,
      });
      const saved = await service.saveSettings(input());
      assert.equal(saved.ok, true);
      const result = await service.testConnection();
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.status, scenario.status);
      assert.equal(result.error?.code, "PROVIDER_FAILED");
      assert.equal(result.error?.details?.reason, scenario.reason);
      assert.equal(JSON.stringify(result).includes(SECRET), false);
      await service.deleteSettings();
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
