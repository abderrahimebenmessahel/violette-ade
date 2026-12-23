import assert from "node:assert/strict";
import test from "node:test";
import {
  DefaultPreviewUrlPolicy,
  isLoopbackHostname,
  normalizePortInput,
  normalizePreviewInput,
} from "../../src/electron-main/preview/url-policy";
import { openInputToUrl, previewWebPreferences } from "../../src/electron-main/preview/preview-manager";
import {
  PREVIEW_PARTITION_PREFIX,
  assertPreviewPartition,
  previewSessionPartition,
} from "../../src/electron-main/preview/partition";

const policy = new DefaultPreviewUrlPolicy();

function decide(input: string, allowed: string[] = []) {
  return policy.evaluate(input, {
    taskId: "task-a",
    externalAllowedOrigins: new Set(allowed),
  });
}

test("loopback http(s) URLs load by default across all exact loopback hosts", () => {
  for (const input of [
    "http://localhost:5173/app",
    "http://127.0.0.1:3000/",
    "http://[::1]:8080/index.html",
    "https://localhost:8443/tls",
    "https://127.0.0.1/",
    "https://[::1]:9000/secure",
    "HTTP://LOCALHOST:1234/Path?x=1#frag",
  ]) {
    const decision = decide(input);
    assert.equal(decision.allowed, true, input);
    if (decision.allowed) assert.equal(decision.kind, "loopback", input);
  }
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("[::1]"), true);
  assert.equal(isLoopbackHostname("localhost.evil.test"), false);
  assert.equal(isLoopbackHostname("127.0.0.1.nip.io"), false);
});

test("non-loopback http is blocked and external https requires exact per-task opt-in", () => {
  const http = decide("http://example.com/page");
  assert.deepEqual(
    { allowed: http.allowed, reason: http.allowed ? null : http.reason },
    { allowed: false, reason: "external_http_not_allowed" },
  );
  const https = decide("https://example.com/page");
  assert.equal(https.allowed, false);
  if (!https.allowed) {
    assert.equal(https.reason, "external_https_requires_opt_in");
    assert.equal(https.origin, "https://example.com");
    assert.equal(https.sanitizedUrl, "https://example.com/page");
  }
  const opted = decide("https://example.com/page?q=1#h", ["https://example.com"]);
  assert.equal(opted.allowed, true);
  if (opted.allowed) {
    assert.equal(opted.kind, "external-https-opted-in");
    assert.equal(opted.origin, "https://example.com");
    assert.equal(opted.normalizedUrl, "https://example.com/page?q=1#h");
  }
  const subdomain = decide("https://sub.example.com/", ["https://example.com"]);
  assert.equal(subdomain.allowed, false);
  if (!subdomain.allowed) assert.equal(subdomain.reason, "external_https_requires_opt_in");
  const otherOrigin = decide("https://b.example/", ["https://a.example"]);
  assert.equal(otherOrigin.allowed, false);
  const portMismatch = decide("https://example.com:8443/", ["https://example.com"]);
  assert.equal(portMismatch.allowed, false);
  const defaultPort = decide("https://example.com:443/", ["https://example.com"]);
  assert.equal(defaultPort.allowed, true);
});

test("host suffix tricks are not loopback", () => {
  const suffixHttp = decide("http://localhost.evil.test/");
  assert.equal(suffixHttp.allowed, false);
  if (!suffixHttp.allowed) assert.equal(suffixHttp.reason, "external_http_not_allowed");
  const suffixHttps = decide("https://127.0.0.1.nip.io/");
  assert.equal(suffixHttps.allowed, false);
  if (!suffixHttps.allowed) assert.equal(suffixHttps.reason, "external_https_requires_opt_in");
  const wildcard = decide("http://0.0.0.0:3000/");
  assert.equal(wildcard.allowed, false);
});

test("blocked schemes, credentials, and invalid URLs fail closed before load", () => {
  for (const [input, reason] of [
    ["file:///C:/secret.txt", "scheme_not_allowed"],
    ["javascript:alert(1)", "scheme_not_allowed"],
    ["data:text/html,<script>alert(1)</script>", "scheme_not_allowed"],
    ["blob:https://example.com/1234", "scheme_not_allowed"],
    ["about:blank", "scheme_not_allowed"],
    ["chrome://settings", "scheme_not_allowed"],
    ["ftp://example.com/x", "scheme_not_allowed"],
    ["ws://localhost:3000/", "scheme_not_allowed"],
    ["wss://example.com/", "scheme_not_allowed"],
    ["violette://foo", "scheme_not_allowed"],
    ["http://user:pass@localhost:3000/", "credentials_not_allowed"],
    ["https://user:pass@example.com/", "credentials_not_allowed"],
    ["http://user@localhost/", "credentials_not_allowed"],
    ["not a url", "invalid_url"],
    ["", "invalid_url"],
    ["http://", "invalid_url"],
  ] as const) {
    const decision = decide(input);
    assert.equal(decision.allowed, false, input);
    if (!decision.allowed) assert.equal(decision.reason, reason, input);
  }
});

test("sanitization strips userinfo, query, and fragment and never echoes opaque payloads", () => {
  assert.equal(
    policy.sanitizeForDisplayAndState("http://User:Pass@LOCALHOST:5173/app/settings?token=secret#section"),
    "http://localhost:5173/app/settings",
  );
  assert.equal(
    policy.sanitizeForDisplayAndState("https://Example.COM:443/A/B?q=1"),
    "https://example.com/A/B",
  );
  assert.equal(policy.sanitizeForDisplayAndState("data:text/html,secret-payload"), "data:");
  assert.equal(policy.sanitizeForDisplayAndState("javascript:alert(1)"), "javascript:");
  assert.equal(policy.sanitizeForDisplayAndState("file:///C:/Users/secret.txt"), "file:");
  assert.equal(policy.sanitizeForDisplayAndState("not a url"), "");
});

test("parseExternalOrigin accepts only an exact https origin and normalizes it", () => {
  assert.equal(policy.parseExternalOrigin("https://Example.COM"), "https://example.com");
  assert.equal(policy.parseExternalOrigin("https://example.com/"), "https://example.com");
  assert.equal(policy.parseExternalOrigin("https://example.com:443"), "https://example.com");
  assert.equal(policy.parseExternalOrigin("https://example.com:8443"), "https://example.com:8443");
  for (const bad of [
    "http://example.com",
    "https://example.com/path",
    "https://example.com/?q=1",
    "https://example.com/#hash",
    "https://user:pass@example.com",
    "https://",
    "https://example.com:99999",
    "example.com",
  ]) {
    assert.throws(
      () => policy.parseExternalOrigin(bad),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        (error as { code?: string }).code === "PREVIEW_INVALID_URL",
      bad,
    );
  }
});

test("port shorthand normalizes to 127.0.0.1 and validates range", () => {
  assert.equal(normalizePortInput("5173"), "http://127.0.0.1:5173/");
  assert.equal(normalizePortInput(" 8080 "), "http://127.0.0.1:8080/");
  assert.equal(normalizePortInput("0"), null);
  assert.equal(normalizePortInput("65536"), null);
  assert.equal(normalizePortInput("1.5"), null);
  assert.equal(normalizePortInput("abc"), null);
  assert.equal(normalizePreviewInput("3000"), "http://127.0.0.1:3000/");
  assert.equal(normalizePreviewInput("http://localhost:3000"), "http://localhost:3000");
  assert.equal(openInputToUrl({ port: 3000 }), "http://127.0.0.1:3000/");
  assert.equal(openInputToUrl({ url: " http://localhost:3000/a " }), "http://localhost:3000/a");
  assert.throws(
    () => openInputToUrl({ port: 0 }),
    (error: unknown) => (error as { code?: string }).code === "PREVIEW_INVALID_URL",
  );
  assert.throws(
    () => openInputToUrl(null),
    (error: unknown) => (error as { code?: string }).code === "PREVIEW_INVALID_URL",
  );
});

test("preview partitions are per-project/per-task, in-memory, and never default", () => {
  const a = previewSessionPartition("project-1", "task-a");
  const again = previewSessionPartition("project-1", "task-a");
  const b = previewSessionPartition("project-1", "task-b");
  const otherProject = previewSessionPartition("project-2", "task-a");
  assert.equal(a, again);
  assert.notEqual(a, b);
  assert.notEqual(a, otherProject);
  assert.equal(a.startsWith(PREVIEW_PARTITION_PREFIX), true);
  assert.equal(a.startsWith("persist:"), false);
  assert.equal(/^violette-preview-[0-9a-f]{32}$/.test(a), true);
  assertPreviewPartition(a);
  assert.throws(() => assertPreviewPartition(`persist:${a}`));
  assert.throws(() => assertPreviewPartition("default"));
  assert.throws(() => previewSessionPartition("", "task-a"));
});

test("preview WebPreferences are sandboxed, context-isolated, Node-disabled and preload-free", () => {
  const partition = previewSessionPartition("project-1", "task-a");
  const prefs = previewWebPreferences(partition);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.nodeIntegrationInWorker, false);
  assert.equal(prefs.webSecurity, true);
  assert.equal(prefs.allowRunningInsecureContent, false);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.partition, partition);
  assert.equal("preload" in (prefs as unknown as Record<string, unknown>), false);
});
