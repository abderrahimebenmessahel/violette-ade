import assert from "node:assert/strict";
import test from "node:test";
import { validateProviderEndpoint } from "../src/index.ts";

function reasonFor(input: Parameters<typeof validateProviderEndpoint>[0]): string | null {
  const result = validateProviderEndpoint(input);
  return result.ok ? null : result.reason;
}

test("HTTPS is required by default; http is only allowed for an explicitly enabled loopback provider", () => {
  assert.equal(
    reasonFor({ baseUrl: "https://api.example.com/v1" }),
    null,
    "public https is allowed without an exception",
  );
  assert.equal(
    reasonFor({ baseUrl: "http://api.example.com/v1" }),
    "https_required",
  );
  assert.equal(
    reasonFor({ baseUrl: "http://127.0.0.1:11434/v1" }),
    "loopback_http_explicit_required",
  );
  assert.equal(
    reasonFor({
      baseUrl: "http://127.0.0.1:11434/v1",
      allowLoopbackHttp: true,
    }),
    null,
  );
  assert.equal(
    reasonFor({
      baseUrl: "http://localhost:11434/v1",
      allowLoopbackHttp: true,
    }),
    null,
  );
  assert.equal(
    reasonFor({
      baseUrl: "http://[::1]:11434/v1",
      allowLoopbackHttp: true,
    }),
    null,
  );
  assert.equal(
    reasonFor({
      baseUrl: "http://10.0.0.5:11434/v1",
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
    }),
    "https_required",
    "http is never allowed for a non-loopback private network",
  );
});

test("private and local endpoints require an explicit exception", () => {
  assert.equal(
    reasonFor({ baseUrl: "https://127.0.0.1:8443/v1" }),
    "local_network_explicit_required",
  );
  assert.equal(
    reasonFor({ baseUrl: "https://localhost:8443/v1" }),
    "local_network_explicit_required",
  );
  assert.equal(
    reasonFor({ baseUrl: "https://10.0.0.5/v1" }),
    "private_network_explicit_required",
  );
  assert.equal(
    reasonFor({ baseUrl: "https://172.16.4.5/v1" }),
    "private_network_explicit_required",
  );
  assert.equal(
    reasonFor({ baseUrl: "https://192.168.1.10/v1" }),
    "private_network_explicit_required",
  );
  assert.equal(
    reasonFor({ baseUrl: "https://[fd12:3456::1]/v1" }),
    "private_network_explicit_required",
  );
  assert.equal(
    reasonFor({ baseUrl: "https://10.0.0.5/v1", allowPrivateNetwork: true }),
    null,
  );
  assert.equal(
    reasonFor({ baseUrl: "https://localhost:8443/v1", allowPrivateNetwork: true }),
    null,
  );
  assert.equal(
    reasonFor({ baseUrl: "https://127.0.0.1:8443/v1", allowLoopbackHttp: true }),
    null,
  );
});

test("link-local and cloud-metadata endpoints are always blocked", () => {
  const blocked = [
    "http://169.254.169.254/latest/meta-data",
    "https://169.254.169.254/latest/meta-data",
    "https://169.254.170.2/v1",
    "https://100.100.100.200/v1",
    "https://metadata.google.internal/v1",
    "https://metadata.goog/v1",
    "https://instance-data/v1",
    "https://[fe80::1]/v1",
    "https://[fd00:ec2::254]/v1",
    "https://[::ffff:169.254.169.254]/v1",
  ];
  for (const baseUrl of blocked) {
    const result = validateProviderEndpoint({
      baseUrl,
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
    });
    assert.equal(result.ok, false, `${baseUrl} must be blocked`);
    if (!result.ok) {
      assert.equal(
        result.reason === "metadata_endpoint_blocked" ||
          result.reason === "link_local_endpoint_blocked",
        true,
        `${baseUrl} reason=${result.reason}`,
      );
    }
  }
});

test("URL shape and credential-in-URL checks fail closed", () => {
  assert.equal(reasonFor({ baseUrl: "ftp://example.com/v1" }), "unsupported_protocol");
  assert.equal(reasonFor({ baseUrl: "not-a-url" }), "invalid_url");
  assert.equal(reasonFor({ baseUrl: "https://example.com/v1?x=1" }), "invalid_url_shape");
  assert.equal(reasonFor({ baseUrl: "https://example.com/v1#frag" }), "invalid_url_shape");
  assert.equal(
    reasonFor({ baseUrl: "https://user:pass@example.com/v1" }),
    "credentials_in_url",
  );
  assert.equal(
    reasonFor({ baseUrl: "https://api.example.com/v1", networkEnabled: false }),
    "network_not_enabled",
  );
});
