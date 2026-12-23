# Real Provider Enablement

- **Owner:** Real Provider Enablement
- **Baseline:** `walking-skeleton-v0.1.0` (`26a7253`, CI-tested product source `c81fbd2`)
- **Scope:** one explicit OpenAI-compatible provider in the normal application,
  configured by the user and executed by the existing sidecar-hosted agent
  driver. All offline walking-skeleton gates remain regression gates.
- **Contract impact:** none. No new durable command/event type, no wire schema
  change, no RPC method change. The shell-only Theia settings RPC is additive.
- **No default endpoint, no hosted proxy, no default provider** are added.

## 1. Secret flow

```
renderer / provider settings UI
  │  user enters label, baseUrl, model, API key, network enablement
  │  (password input; value cleared from the renderer after submission)
  │  Theia shell RPC: saveProviderSettings(input)
  ▼
Theia backend (AdeBackendServer)
  │  ProviderSettingsService validates non-secret metadata + endpoint policy
  │  OS keychain (keytar):
  │     service = "violette.ade.provider"
  │     account = credentialHandleFor(baseUrl, model)
  │               = "provider-" + sha256("openai-compatible\n<baseUrl>\n<model>")[:32]
  │     setPassword(service, account, apiKey)
  │  non-secret provider-config.json (userData/violette):
  │     label, providerId, baseUrl, model, networkEnabled,
  │     allowLoopbackHttp, allowPrivateNetwork, credentialHandle, updatedAt
  │     (no API key, no secret, no SecretRef value)
  │  runtime restart (local process only; no network request)
  │  sidecar explicit configuration (argv --provider JSON):
  │     providerId, model, transport:"http", baseUrl,
  │     credential:{ kind:"secret-ref", handle },
  │     maxOutputBytes, networkEnabled, allowLoopbackHttp,
  │     allowPrivateNetwork, timeoutMs
  ▼
A3 sidecar (out-of-process, real A1–A4 composition)
  │  application-composition KeytarSecretBoundary
  │     resolves SecretRef.handle from OS keychain:
  │     keytar.getPassword("violette.ade.provider", handle)
  │  OpenAI-compatible provider
  │     Authorization: Bearer <secret>  (only at the final HTTP boundary)
  │     redirect: "manual" — never forwards credentials across redirects/origins
  ▼
OpenAI-compatible endpoint
```

Properties enforced by tests and design:

- The renderer receives only configured/not-configured and non-secret metadata
  (`label`, `providerId`, `baseUrl`, `model`, `networkEnabled`,
  `allowLoopbackHttp`, `allowPrivateNetwork`). It never receives the API key or
  the SecretRef handle back.
- The API key is never written to localStorage, preferences JSON, project
  files, the non-secret provider metadata file, Canon, blobs, logs,
  screenshots, events, error details, argv, environment variables, or JSON-RPC
  frames. The only argv credential is the existing non-secret `SecretRef`
  handle.
- Sensitive UI fields are cleared immediately after submission; the API key
  input is type=password and is empty before any evidence screenshot.
- The backend supports create/update/delete (`saveProviderSettings`,
  `deleteProviderSettings`). A changed endpoint/model derives a new keychain
  account and deletes the old keychain entry. Deleting removes both the
  keychain entry and the metadata file.
- Keytar or credential unavailability fails closed with a typed
  `PROVIDER_CONFIG_REQUIRED` error (`details.reason` =
  `keychain_unavailable` / `credential_unavailable`), without leaking values.
- Development/test secret sources are separate from the OS keychain source:
  `createKeytarSecretSource` (production) vs `createTestFileSecretSource`
  (test-only). The test adapter is selected only when the test harness sets
  `VIOLETTE_TEST_HOOKS=1` and an absolute `VIOLETTE_TEST_KEYCHAIN_FILE` outside
  the repository; normal launches always use the OS keychain. The packaged
  offline test removes its temporary test-keychain file after the run.

## 2. Provider settings UI

The normal app's shell widget includes a collapsible **Provider settings**
panel with:

- Provider label (user-facing metadata only)
- OpenAI-compatible base URL
- Model
- API key (write-only, password input)
- Network enablement
- Explicit loopback development-provider exception (`http://` loopback allowed
  only when enabled)
- Explicit private-network exception

The panel shows configuration state without any network request. Saving,
loading status, deleting, and building the sidecar launch configuration make no
network request. The user must explicitly click **Test connection** (a
minimal-cost non-streaming `chat/completions` request with `max_tokens: 1`, no
response body read or surfaced) or start a run from the composer before any
provider network traffic occurs. Provider settings cannot be changed while a
run is active or blocked.

## 3. Endpoint and redirect policy

Applied in both the backend settings validation and the runtime-core HTTP
provider:

| Endpoint | Policy |
|---|---|
| `https://` public host | Allowed by default |
| `https://` loopback/private/local host | Allowed only with explicit `allowLoopbackHttp` or `allowPrivateNetwork` exception |
| `http://` loopback (`localhost`, `127.0.0.0/8`, `::1`) | Allowed only with explicit `allowLoopbackHttp: true` |
| `http://` any non-loopback host | Rejected (`https_required`) even with private-network permission |
| Link-local and cloud-metadata endpoints | Always rejected, even with exceptions |
| URL with userinfo (`user:pass@host`) | Rejected (`credentials_in_url`) |
| URL with query/fragment | Rejected (`invalid_url_shape`) |
| HTTP 3xx redirect or `redirected: true` | Rejected (`redirect_blocked`); redirects are never followed |
| Non-http(s) protocol / relative URL | Rejected |

Always-blocked categories include RFC 1918/ULA/CGNAT private addresses unless
the private-network exception is explicit; link-local addresses
(`169.254.0.0/16`, `fe80::/10`, IPv4-mapped link-local forms), cloud metadata
addresses/hostnames (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`,
`fd00:ec2::254`, `metadata.google.internal`, `metadata.goog`, `instance-data`,
`instance-data.ec2.internal`, `metadata.azure.internal`), and invalid/blocked
addresses. The exception is documented in the UI and in this file; there is no
default endpoint and no silent exception.

The fetch request is issued with `redirect: "manual"`; a redirect response is
mapped to a typed `PROVIDER_FAILED` error with `details.reason:
redirect_blocked` and the credential is never sent to the redirect target.

## 4. Runtime behavior and typed failures

- `command.task.start` uses the configured HTTP provider through the existing
  sidecar-hosted A1 agent driver: streaming deltas, approval pause/resume,
  cancellation, `run.completed`, and `run.failed` are preserved. No in-process
  runtime or model loop was added.
- Cancellation aborts the actual HTTP request through the provider's
  AbortSignal; the request/response closes and no completion is produced.
- Provider timeout (default 30 s, bounds headers and stream lifetime) produces
  `PROVIDER_FAILED` with `details.reason: "timeout"` and terminates the run;
  a run cannot remain running forever on a stalled request.
- Typed visible failures are emitted through the existing
  `provider.failed`/`run.failed` events (and the UI):
  - authentication failure: `PROVIDER_FAILED` + `authentication_failed`
    (HTTP 401/403)
  - rate limiting: `PROVIDER_FAILED` + `rate_limited` (HTTP 429)
  - malformed stream: `PROVIDER_FAILED` + `malformed_stream` /
    `provider_error` / `stream_disconnected`
  - invalid tool call: `TOOL_NOT_ALLOWED` or `PROVIDER_FAILED` +
    `malformed_tool_arguments`
  - network loss: `PROVIDER_FAILED` + `network_error`
  - redirect: `PROVIDER_FAILED` + `redirect_blocked`
  - timeout: `PROVIDER_FAILED` + `timeout`
- Error responses are never read or surfaced, so a response body that echoes
  credentials cannot enter logs or events. There is no automatic retry of a
  provider request, non-idempotent tool, or uncertain mutation; the existing
  approval/execute/reconcile semantics are unchanged.

## 5. Tests and results (offline)

### Unit / integration / boundary tests

- `packages/runtime-core`: provider tests include the existing HTTP adapter
  suite plus provider policy and hardening tests (streaming, tool calls,
  malformed responses, timeout, 401/403, 429, 500, redirects, mid-stream
  disconnect, network loss, actual HTTP abort on cancellation, invalid tool
  name, endpoint policy).
- `packages/runtime-host`: startup configuration tests accept explicit
  loopback/private/timeout provider fields and reject malformed policy fields,
  unknown key-like fields, and out-of-range timeouts.
- `packages/skeleton-composition`: in-memory `SecretBoundary` tests prove the
  secret never enters Canon, events, errors, or logs; the provider failure /
  missing-credential tests fail closed with typed errors; keytar adapter tests
  use a test double; the test-only file source is exercised separately.
- `apps/ade` shell tests: credential/settings service tests use a keychain test
  double and cover save/update/delete, non-secret persistence, endpoint policy,
  keychain-unavailable fail-closed behavior, keytar adapter behavior, no
  network request until explicit test, and typed connection-test failures.
  The real-sidecar test spawns the normal composition with an HTTP mock
  provider and the test-only keychain file source, proving SecretRef resolution
  inside the sidecar and no secret in argv/env/Canon/events/stderr.
- All pre-existing offline walking-skeleton tests remain intact; existing
  provider tests were updated only to pass the new explicit
  `allowLoopbackHttp: true` fixture flag for their loopback mock servers.

Run locally on this host (Node 26 environment; CI pins Node 22.24.0/npm 10.9.9):

| Suite | Result |
|---|---|
| Frozen contract suites (`npm run test:conformance`) | PASS (71/71 main + 30/30 adversarial) |
| `runtime-core` full suite | PASS (38/38, including provider policy/hardening tests) |
| `runtime-host` full suite | PASS (38 tests: 37 pass, 1 Electron-env skip; includes 2 provider-config tests) |
| `skeleton-composition` full suite | PASS (18 tests: 17 pass, 1 Electron-env skip; includes 3 new provider tests) |
| `client-sdk` full suite | PASS (9/9) |
| `apps/ade test:unit` (shell + real-sidecar) | PASS (38/38) |
| Real conformance (`verify.js --only conformance --mode real`) | **REAL 46/46 PASS**, 0 fail |
| Real integration (`verify.js --only integration --mode real`) | **REAL 16/16 PASS**, 0 fail |
| Packaged normal-app provider flow (`normal-provider`) | PASS (36/36 checks) |
| Full packaged smoke regression suite | PASS (172/172 scored checks across 14 scenarios including `normal`, `normal-provider`, and all prior E2E scenarios) |
| Static security profiles (source) | PASS — runtime-production 100 files / 0 findings; shell-production 50 files / 0 findings; secret hygiene PASS |

Local host caveat: the verification wrapper also runs a `TOOLCHAIN` check that
requires the pinned Node `22.24.0` / npm `10.9.9`; this local host runs Node
`26.13.1` / npm `12.2.2`, so the wrapper reported only that static toolchain
failure (and the Node-26 baseline-suite reporter format), while all 46 real
conformance cases and all 16 real integration cases passed. The workflow pins
Node `22.24.0` / npm `10.9.9` and is the authoritative CI gate.

The curated local packaged evidence is recorded at
`apps/ade/evidence/real-provider-offline.json` (no paths, no secrets). The
authoritative pinned-toolchain evidence is recorded at
`apps/ade/evidence/real-provider-ci.json`.

### Standard native CI evidence

- **Workflow run:** `49851491943`, attempt 1, conclusion **success**
  (`https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/49851491943`)
- **CI-tested commit:** `d57280e2c555b5ee83aeb2a9e9e9cf7fb9669327`
  (`task/real-provider-enablement`, Node `22.24.0` / npm `10.9.9` and
  MSVC/Windows SDK compiled from source)
- **Workspace verification job:** success — 139 PASS, 0 FAIL, 12 NOT_RUN
  (0 blocking), 1 NOT_APPLICABLE; frozen suites 71/71 + 30/30; baseline and
  real conformance 46/46 each; real integration 16/16; security profiles
  runtime-production 100 files / 0 findings, shell-production 44 files / 0
  findings, secret hygiene PASS; `SEC-REAL-PROVIDER-SMOKE` NOT_RUN with
  `LIVE_PROVIDER_SMOKE=NOT_RUN`.
- **Packaged Windows E2E job:** success — native addons compiled from source,
  both unsigned normal and designated E2E packages built and hash-bound;
  packaged scan 16 PASS, 0 FAIL, 1 NOT_RUN (0 blocking, the external-provider
  smoke); packaged E2E 9/9; artifact security profile PASS (12,316 files /
  0 findings for the E2E package); packaged smoke **172/172** scored checks
  across all 14 scenarios including the new `normal-provider` scenario
  (36/36 checks).
- **CI artifact hashes:** normal `Violette ADE.exe`
  `d9775529fe473b8bb76eea8d3e40c452340ce074383ecf199e3161bafe5c01c9`,
  normal `app.asar`
  `57aee2ce60ab73dd724d67ba6b59af3dd5a5228a355ec6ab01ee919a82fbeb80`;
  E2E `Violette ADE.exe`
  `8e9cfb1ac0b1027eca99bc494ad60f98306e11830d3cc31b29d0cc009ed04551`,
  E2E `app.asar`
  `49d0744111faeaee3286576dfd49bb2cb82cb393f1319d7c1f37538032f5fac7`.
- **Private workflow artifacts:** `violette-ade-normal-unsigned-package`
  (`sha256:16d566e432917acda549084f6c96206899164c10c28e7200f08c02c18b8fa348`),
  `violette-ade-e2e-unsigned-package`
  (`sha256:c3b70de571e0bb14fb771e19b35877bef1f62a1c4bb23c8cf7306ef2801eb614`),
  `walking-skeleton-verification`
  (`sha256:64eb1723309f49e2a150dcf62a14cfc30b45f04fa4989463a193fc3a8cf4aa15`),
  `packaged-e2e-evidence`
  (`sha256:1804a4774c33b5738591d0ed5f3d29fdc8680dc8886402e9f63d10e89a20818a`). These
  are CI artifacts, not public release assets.

### Security and packaging evidence

- CI workflow `.github/workflows/walking-skeleton-verification.yml` now runs
  the runtime-core provider/policy suite, skeleton-composition secret-boundary
  suite, and runtime-host configuration suite in the workspace job. The
  packaged job already runs shell unit + real-sidecar tests and the full
  packaged smoke suite, which now includes `normal-provider` on the normal
  production package.
- `packages/verification/src/security.ts` explicitly classifies the keytar
  references in `packages/skeleton-composition/src/secret-boundary.ts` as the
  sidecar OS-keychain boundary and in
  `apps/ade/packages/ade-shell/src/node/provider/provider-service.ts` as the
  backend OS-keychain credential service; no blanket allowance was added and
  all other secret/credential/network rules still apply. The generated
  `dist-e2e` build directory is recorded as generated build output. CI
  security results: runtime-production 100 files / 0 findings, shell-production
  44 files / 132 classified allowances / 0 findings, secret-hygiene PASS, and
  packaged artifact profile PASS on the E2E package (12,316 files / 0
  findings).
- Packaged normal-provider flow verifies: no provider/E2E surface initially;
  no network on load/save/test-status; API key field cleared after submit;
  non-secret metadata file without secret or `apiKey`; sidecar argv has
  `--provider` with a `secret-ref` handle and no secret; explicit test uses one
  request with the secret only in Authorization and response body is not
  surfaced; streaming/read/approval/mutation/review/`run.completed` through
  the actual sidecar; Canon/logs/rendered UI/evidence screenshot contain no
  secret.

## 6. Live smoke status

**`LIVE_PROVIDER_SMOKE=NOT_RUN`**

No external provider credentials were deliberately supplied outside chat and
outside the repository for this task. No live external-provider response was
requested, recorded, or claimed. All verification above uses the local
OpenAI-compatible mock server and the deterministic local test adapter.

When credentials are later supplied deliberately for a live smoke, the
required procedure is: configure the provider through the normal app UI using
a temporary disposable project, use a minimal-cost prompt, and verify a real
provider response, one `read`, one user-approved mutation, A4 review,
streaming, and `run.completed`; never print or commit the credential or a
provider response that may contain sensitive data. Until then
`SEC-REAL-PROVIDER-SMOKE` remains `NOT_RUN` in the verification manifest.

## 7. Remaining provider limitations

- One explicit OpenAI-compatible Chat Completions provider profile; no
  multiple-provider profiles, model routing, or hosted proxy.
- Bearer API-key authentication only; no OAuth, custom provider headers,
  credential-audience exchange, or key rotation API beyond update/delete.
- Streaming SSE only for runs; the explicit connection test uses one
  non-streaming minimal `chat/completions` request and discards the response
  body without reading it.
- At most one tool call per provider turn (existing contract limitation); no
  parallel tool calls, embeddings, Responses API, or non-chat compatible
  endpoints.
- No automatic retry of provider requests, tools, or uncertain mutations; the
  existing reconciliation flow remains the only way to resolve unknown
  outcomes.
- No certificate pinning, custom CA, or HTTP proxy configuration. Redirects
  are rejected rather than followed.
- Endpoint classification is policy-based on the literal URL host (IP ranges,
  loopback/local/private names, and known metadata hostnames); DNS resolution
  is delegated to the standard fetch implementation and DNS-rebinding
  pinning is not performed.
- Provider timeout is a single request/stream lifetime bound (default 30 s,
  configurable via the host provider configuration); no retry/backoff or
  streaming idle timeout tuning UI.
- No browser preview, MCP, agent bash, multi-task/worktree orchestration, or
  Windows power-loss durability claim; no signing, installer, auto-update, or
  public release.
- Standard-native CI evidence and external-provider live smoke remain separate
  gates; this document does not claim a live provider smoke or public release.
