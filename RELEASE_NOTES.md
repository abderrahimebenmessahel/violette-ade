# Violette ADE Release Notes — Browser Preview 0.4.0

## Release identity

| Field | Value |
|---|---|
| Release name | **Browser Preview 0.4.0** |
| Release tag | `walking-skeleton-v0.4.0` |
| Repository | `abderrahimebenmessahel/violette-ade` |
| Branch verified by CI | `integration/preview-final` |
| **Exact CI-tested commit** | `6972680be4e12d694d7e9814a999a8741eef4955` |
| Workflow | **Walking skeleton verification** |
| **Workflow run** | [50922747060](https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/50922747060), attempt **1**, event `workflow_dispatch` (`strict=true`, `run_packaged=true`) |
| Run conclusion | **success** (both jobs) |
| Job 1 | Workspace verification — success (`157195284570`): **169 PASS, 0 FAIL, 36 NOT_RUN (0 blocking), 40 NOT_APPLICABLE**; real integration step `48 pass, 0 fail, 9 not-run (0 blocking)`; conformance/security/performance step `169 pass, 0 fail, 36 not-run (0 blocking), 40 not-applicable` |
| Job 2 | Packaged Windows E2E (final integrated app) — success (`157205593688`): packaged E2E/security **22 PASS, 0 FAIL, 1 NOT_RUN (0 blocking)**; packaged E2E-MT **6 PASS** (`E2E-MT-01..04` 4 real + 2 static); packaged E2E-PV **7 PASS** (`E2E-PV-01..05` 5 real + 2 static); packaged preview security/functional **24 PASS** (`PV-SEC-01..10`, `PV-FUN-01..10`, `PV-WN-01..02` 22 real + 2 static), 0 FAIL, 0 NOT_RUN; packaged smoke **172/172** across 14 scenarios |
| Host toolchain | Windows runner, Node `22.24.0`, npm `10.9.9`, MSVC `14.44.35207`, Windows SDK `10.0.26100.0`, Electron `45.4.1`; native addons compiled from source with prebuilt/gate variables empty |
| Integration merge on `main` | `02b832cdca56ca2f0904e4619112a636a250021a` (`--no-ff`, history preserved; tree equals the CI-tested commit tree) |
| Release-notes commit | Documentation-only commit on `main` immediately after the integration merge (this file) |
| Previous stable tag | `walking-skeleton-v0.3.0` at `caa62dc2d77479b66778f32442a976a478d3c0cf` |

This release integrates `integration/preview-final` into `main` with merge
history preserved. The product source tree is the tree at the CI-tested commit
`6972680be4e12d694d7e9814a999a8741eef4955`; the merge commit tree is identical
to it, and the only change after it is this release-notes file
(documentation-only).

Contracts remain frozen at `2.0.0` (RPC `2.0`, Canon format `2.0.0`); no frozen
schema, JSON-RPC method/version, Canon framing, or durable event catalog was
changed (see **Wire neutrality** below). Both CI jobs ran the wire-neutrality
gate and passed (96 frozen files byte-identical).

Non-blocking `NOT_RUN` entries:

- **Workspace verification job (36):** packaged-only E2E cases (`E2E-01..09`,
  `E2E-AUTO-01..05`, `E2E-AUTO-ARTIFACT`, `E2E-MT-01..04`, `E2E-PV-01..05`,
  `E2E-PACKAGED-APP`), the workspace-job artifact profile
  (`SEC-PROFILE:artifact`; no packaged app in that job), Electron-dependent
  preview cases (`PV-SEC-01..06`, `PV-FUN-01..03`; exercised with the packaged
  job's real Electron 45 probes), and `SEC-REAL-PROVIDER-SMOKE`.
- **Packaged job (1):** `SEC-REAL-PROVIDER-SMOKE` — no external-provider
  credentials were supplied; deterministic local mock provider only.

## Browser Preview 0.4.0 capabilities

### Per-task browser preview

- A task-scoped **Browser** tab hosts a sandboxed Electron `WebContentsView`
  created by the Electron main process (never `BrowserView`, a webview, or an
  iframe). Preview views use `sandbox: true`, `contextIsolation: true`,
  `nodeIntegration: false`, `nodeIntegrationInSubFrames: false`,
  `webviewTag: false`, `webSecurity: true`, no preload script, and no app
  bridge; preview page JavaScript cannot reach Node, Electron, IPC, or app
  credentials.
- **Per-task in-memory session partition:** each preview session is
  `violette-preview-<sha256(projectId NUL taskId)[:32]>` with no `persist:`
  prefix (`session.fromPartition`), never `session.defaultSession`. Synthetic
  task previews on the same loopback origin have isolated cookies/localStorage/
  IndexedDB; release/archive/removal clears storage, cache and connections; the
  default app session holds no preview cookies and preview requests carry no
  app `Authorization` header.
- **Navigation policy:** loopback `http(s)` (`localhost`, `127.0.0.1`, `[::1]`)
  is allowed by default. Non-loopback `https` requires an explicit
  exact-origin, per-task opt-in that is **session-only and never persisted**
  (state files never contain allowed origins); allowing never auto-navigates
  and the user issues a fresh Go/Reload. Non-loopback `http`, `file:`,
  `javascript:`, `data:`, `blob:`, `about:`, userinfo URLs, host suffix
  tricks, blocked redirects, popups (`window.open`), downloads (`will-download`)
  and all permission requests/checks (media, geolocation, notifications,
  clipboard, display capture, fullscreen, openExternal, USB/serial/HID/MIDI,
  pointer lock, persistent storage, unknown) are denied. URLs are sanitized to
  scheme+host+port+pathname in UI/state (no userinfo/query/fragment).
- **Controls and state:** Browser tab address bar, back/forward, reload, stop,
  open-in-external-browser (validated sanitized loopback http(s) only), fixed
  device presets, blocked/opt-in notices, and the selection card. Per-task URL,
  bounded history (50) and device preset persist as non-Canon UI state
  (`preview-state.json`, atomic write); cookies, external-origin opt-ins,
  selections, staged chips and composer drafts are never persisted.
  Dismissed or allowed external-HTTPS opt-in prompts stay closed across
  repeated state echoes (surface show/focus); a fresh explicit Go prompts
  again.
- **Preview during runs:** preview/picker/staging stay usable during an active
  run; Send remains gated by the existing run rules (disabled with the refusal
  notice, no queueing, no extra `command.task.start`); one explicit send is
  possible after the run reaches a terminal state. Browser-tab chrome keeps the
  preview surface usable at default and small window sizes (task header,
  anomaly panel, bound banner and notification strip are hidden on the Browser
  tab; the task list stays reachable in a compact scroll region); per-task
  composer drafts are kept in window memory across task/tab switches.
- **Packaged restart:** the Violette ADE shell widget is registered with the Theia
  `WidgetManager` so restored layouts recreate it; after app restart the
  sidebar is visible and per-task URL/history/device restore while opt-ins,
  cookies and staged chips do not.

### Element picker and bounded excerpt context

- The element picker is **user-initiated only** and injected with
  `webContents.executeJavaScriptInIsolatedWorld(1001, ...)`; it renders a
  closed-shadow overlay and cancels on Esc, navigation, stop, blocking, or task
  switch. Page tampering (overridden `Array.prototype`, `querySelectorAll`,
  `getBoundingClientRect`, `composedPath`) does not break it; the page has no
  bridge/Node and cannot drive app APIs. Selector priority is
  `data-testid` → `id` → `name` → unique bounded CSS path; shadow hosts use the
  host selector with a `>>>` DOM path; clicks inside an iframe select the
  `iframe` element; main frame only.
- Raw fields are redacted (secrets, tokens, PEM, assignments, URL userinfo/
  query/fragment) before display/hash and bounded locally: `visibleText`
  ≤ 2 KiB, `accessibleName` ≤ 512 B, `outerHTMLSnippet` ≤ 8 KiB, UTF-8-safe
  truncation with explicit flags. The selected element's bounded, redacted
  excerpt travels inside the existing `command.task.start.message` as a
  clearly delimited, JSON-escaped `<violette-preview-context version="1"
  trust="untrusted-data">…</violette-preview-context>` block; the top-level
  `ContextAttachment` remains the allowlisted metadata+hashes shape (no
  `localOnly`/`screenshot`/`visibleText` top-level fields). **Metadata-only**
  mode omits the `excerpt` property entirely. Excerpt text is stored in Canon
  as part of `user.message` like any user-authored text; raw page content is
  never harvested automatically and never leaves the selected element.
- The objective field contains only the user's typed text; `user.message`
  remains `{text, textHash, bytes}`. Transcript rendering parses context
  blocks into metadata-only **provenance chips** (selector/strategy/URL/tag/
  role/capturedAt/sizes/hashes/badges) and validates
  `attachment.taskId === event.taskId`; tampered/mismatched/malformed blocks
  stay plain text. Automation API events continue to withhold raw
  `user.message` text (only `{textHash, bytes}`); Canon is the durable message
  authority.
- **Caps:** block ≤ 4 KiB, ≤ 4 attachments per message, composed message
  ≤ 240 KiB (below the 256 KiB `MAX_EVENT_BYTES`); over-cap and 5th-attachment
  attempts are refused locally with `PREVIEW_CONTEXT_TOO_LARGE` before
  `startRun`; the runtime remains the final `EVENT_TOO_LARGE` authority.
- No screenshot/capture APIs (`capturePage`, `desktopCapturer`, `toPNG`), no
  network/process imports in preview sources, no automatic upload/attach/run;
  an explicit pick only stages a local selection card until the user adds it to
  the message.

### Fixed device presets

- Fixed presets produce exact CSS layout viewports: **Desktop 1280×800**,
  **Tablet 768×1024**, **Mobile 390×844** (desktop-style emulation with exact
  preset `viewSize`/`screenSize`; selection geometry reports the actual
  viewport and is clamped). Chromium's 980px mobile layout-viewport fallback is
  deliberately not used. There is **no custom viewport or rotation** in
  v0.4.0.

### MCP adapter 0.2.0 task scoping (included)

- `@violette/mcp-adapter` **0.2.0** (merged from
  `task/mcp-adapter-task-scoping`, `e46c35d`) is included over v0.3.0. It is a
  thin stdio MCP adapter over the Automation API 1.1 with task-scoped reads
  and `violette_list_tasks`: 10 read-only tools by default and 6 gated
  `--profile e2e` control tools. It is a developer surface and is not shipped
  in the desktop package.

### Wire neutrality

- Contract **2.0.0**, RPC **2.0**, Canon format **2.0.0**; the command catalog
  (7) and event catalog (31) are unchanged; no schema field, payload field,
  durable command/event, runtime error code, RPC method, or Automation API
  method was added. `PreviewError` codes remain shell/main-internal and never
  appear on the wire. Preview context travels only inside the existing
  `command.task.start.message` text; `objective` is unchanged. The
  wire-neutrality gate passed locally and in both CI jobs: **96 frozen files
  byte-identical**.

### Verification-test and harness corrections (no assertion weakened)

- E2E-PV fixture corrections: Automation API events withhold raw
  `user.message` text, so the test reads the stored Canon `user.message` row
  and verifies the event's `textHash`/`bytes` against it; the
  "no blocked scheme loads" sweep excludes the trusted app window's own
  `file://…app.asar/lib/frontend/index.html` renderer and checks all preview
  WebContents; chip counting counts staged chip roots rather than chip
  sub-elements; the second app window starts with its own (null) per-window
  selection and the test selects the task there through the UI control;
  E2E-PV-04 uses a short temporary root so the normal-package task worktree
  path stays within git-for-Windows' `$GIT_DIR` length limit on CI; DOM checks
  wait for the expected rendered state instead of racing immediate assertions.
- A real controller defect exposed by E2E-PV-03 was fixed: dismissing or
  allowing an external-HTTPS opt-in changed the preview layout, whose
  `showSurface` state echo re-populated the prompt from the still-blocked
  state. `PreviewUiController` now suppresses echoes for the specific blocked
  attempt while explicit navigation (Go/Reload/Back/Forward) clears the
  suppression; a unit regression test covers dismissal, echo, re-prompt and
  allow paths.
- Test-only shim/build fix: `tests/support/electron-shim.d.ts` declares
  `Electron.WebContents` and `BrowserWindow.fromWebContents` so CI's
  `build-host-for-tests` compiles without `apps/ade` dependencies installed.
- No product assertion, security check, artifact check, or acceptance
  criterion was relaxed to obtain green CI.

## CI package content hashes (from `packaged-artifact.json`)

Both artifacts are unsigned, built from source on the standard toolchain, with
no prebuilt fallback (`signed: false`, `builtFromSource: true`,
`prebuiltFallback: false`). `packaged-artifact.json` binds both to commit
`6972680be4e12d694d7e9814a999a8741eef4955` and ref
`refs/heads/integration/preview-final` in run `50922747060` (attempt 1).

| Item | Normal (`production`) | Designated E2E (`e2e`) |
|---|---|---|
| `Violette ADE.exe` SHA-256 | `44fef500b760b56ba696236655fa800cc9171993e9d543803f5fdfeeaeba8761` | `c75aecb64479d4769afce1f922c911c3d2866ceb3c1e79aeee390d3ed9fce8fd` |
| Executable bytes | 249,978,368 | 249,978,368 |
| `resources/app.asar` SHA-256 | `bd800d407320870dab359242206fb748b42d0b0df3d9e47577dc6e5dadbe2589` | `a4891836f227040a70d09d5d133c188599abd0e2fdcfe8cb7751b09b2d2eb7b7` |
| `app.asar` bytes | 156,769,129 | 156,791,639 |
| `resources/runtime/manifest.json` SHA-256 | `9764f4ef76f9675626bc3a9ee1478cc636683db9e98faed707cd3128a9ebeb50` | `85c7f1720519ed201a4443465c222c2252c856d68e078ddb7efab8f5deba03d5` |
| Staged sidecar SHA-256 | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` | `3ca1364c1b28e88b06008faf6c3a7e3baff107515f90599eadf6db4df7e147c7` |
| Staged composition SHA-256 | `8b7ec46dffcad3eaba34aeb1534c872122feee5cba000a8357471f7d0082ceb5` | `e231827d3232868d8ffd42d11bc16526c7152a6f768eb1e5642b578de218f251` |
| Variant | `production` | `e2e` |

Private workflow artifacts from run `50922747060`:

| Artifact | ID | Size |
|---|---|---|
| `violette-ade-normal-unsigned-package` | `17492561365` | 216,134,762 B |
| `violette-ade-e2e-unsigned-package` | `17491173733` | 216,140,953 B |
| `walking-skeleton-verification` (workspace evidence) | `17491527084` | 371,451 B |
| `packaged-e2e-evidence` | `17490559519` | 123,231 B |

### Verification totals recorded for this release

- **CI workspace job (`157195284570`, success):** 169 PASS, 0 FAIL, 36 NOT_RUN
  (0 blocking), 40 NOT_APPLICABLE. All workspace typecheck/build, frozen
  contract suites (71/71 + 30/30), A6 unit, MCP adapter, runtime provider/
  policy, sidecar secret-boundary/composition, runtime-host, wire-neutrality,
  real integration (48 pass, 9 non-blocking Electron-probe NOT_RUN), real
  conformance, security profiles, performance and traceability gates passed.
- **CI packaged job (`157205593688`, success):** standard MSVC `14.44.35207` /
  Windows SDK `10.0.26100.0`; prebuilt-fallback guard empty; native addons
  compiled from source; unsigned normal and designated E2E packages built from
  the same commit and hash-bound (`signed: false`, `builtFromSource: true`,
  `prebuiltFallback: false`); packaged verification 22 PASS, 0 FAIL, 1
  non-blocking NOT_RUN; packaged E2E-MT 4/4 real PASS; packaged E2E-PV 5/5
  real PASS; packaged preview security/functional PV-SEC/PV-FUN/PV-WN 22/22
  real PASS with real Electron 45 probes and real sidecars; packaged smoke
  172/172 checks across 14 scenarios; artifact profile PASS.
- **Local gates at the CI-tested tree (Node `22.24.0` / npm `10.9.9`):** root
  unit 56/56; frozen conformance 71/71 + 30/30; real conformance 46 real PASS
  (+2 baseline +2 static); real integration 55/55 (INT-01..16, MT-01..17,
  PV-SEC-01..10/PV-FUN-01..10/PV-WN-01..02); `apps/ade` test:unit 206/206;
  wire-neutrality PASS (96 frozen files); security 7 PASS / 0 FAIL / 1
  NOT_RUN (`SEC-REAL-PROVIDER-SMOKE`) with artifact profile PASS for both
  packages; packaged E2E-PV 5/5; packaged E2E-MT 4/4; packaged smoke 172/172.

## Accepted non-claims

This release does **not** claim any of the following:

- **No screenshots.** No screenshot or page-capture API exists in preview code;
  no screenshot files are produced or persisted.
- **No dev-server spawning.** Violette ADE does not start or manage dev servers for
  the preview; the user runs the server in the task terminal.
- **No custom viewport or rotation.** Only the fixed device presets exist.
- **No mobile layout-viewport emulation.** Presets use exact desktop-style CSS
  viewports; Chromium's 980px mobile layout-viewport fallback is not used.
- **External HTTPS opt-in is not persisted.** Exact-origin opt-ins are
  per-task and session-only; a restart requires a fresh opt-in.
- **No signing, installer, or auto-update.** Artifacts are unsigned unpacked
  Windows packages kept as CI artifacts; no signing, installer,
  auto-update, public release, or public artifacts are produced.
- **No power-loss durability claim.** Windows directory durability remains
  reported honestly as `unsupported_platform`; no power-loss guarantee is
  claimed.
- **No external-provider re-run in this milestone.**
  `SEC-REAL-PROVIDER-SMOKE` remains `NOT_RUN` in CI (non-blocking, no
  credentials supplied). The **v0.2.0 live-provider evidence stands** (smoke
  v2.1 PASS, recorded at `walking-skeleton-v0.2.0`), and no broader provider/
  matrix compatibility claim is made.
- **No task deletion or Git branch deletion.** Archive preserves the worktree,
  branch, Canon, blobs and task record; `removeTask` always refuses; no
  branch-deletion API or UI exists.
- **No auto-merge.** Merges remain fast-forward-only with exact-head
  confirmation; divergence returns `manual_merge_required` with no merge
  commit, rebase, or conflict auto-resolution.
- **Preview is not exposed through the Automation API or agent tools.** No
  Automation API method or tool exposes preview control or page content; the
  Browser tab, picker, selection card and chips are UI-only, and context enters
  runs only through the user's explicit composer submission.

## Evidence locations

- Private workflow run and artifacts:
  <https://github.com/abderrahimebenmessahel/violette-ade/actions/runs/50922747060>
- Packaged hashes: CI `packaged-artifact.json` (uploaded in
  `packaged-e2e-evidence`, artifact `17490559519`) and the table above
- Binding design and decisions:
  `docs/adr/ADR-0005-browser-preview-and-element-context.md`,
  `docs/integration/PREVIEW_INTERFACE.md`,
  `docs/integration/PREVIEW_DECISIONS.md`
- Implementation and verification records:
  `docs/integration/PREVIEW_CORE.md`, `docs/integration/PREVIEW_UI.md`,
  `docs/integration/PV_VERIFICATION.md`,
  `artifacts/verification/preview/{manifest.json,summary.md,logs/}`
- Automation API and MCP adapter:
  `docs/integration/AUTOMATION_API.md`, `docs/integration/MCP_ADAPTER.md`
- Earlier release notes and capabilities:
  `walking-skeleton-v0.3.0` at
  `caa62dc2d77479b66778f32442a976a478d3c0cf` (Multi-Task 0.3.0);
  `walking-skeleton-v0.2.0` at
  `1d3293f5b37566ff18bd47fa4cd78ef95850b5d8` (Real Provider 0.2.0; live-provider
  smoke v2.1 evidence `apps/ade/evidence/LIVE_PROVIDER_SMOKE_V2_1.json` in that
  tree)
