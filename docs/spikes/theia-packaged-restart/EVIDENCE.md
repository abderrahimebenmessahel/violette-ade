# Evidence index — packaged lifecycle gate

All paths are relative to this document. The raw artifacts are committed under
[`spikes/theia-packaged-restart/evidence/`](../../../spikes/theia-packaged-restart/evidence/).
Every scenario was run against the **unsigned packaged executable**, not the
browser target and not a dev server.

## 0. Artifact under test

| Item | Value |
|---|---|
| Executable | `D:/nova-cleanroom/app/dist/win-unpacked/Nova ADE Packaged Restart Gate.exe` (clean-room copy) |
| SHA-256 | `0a88dff254e6e6c8253b18e60f42d456d58ca31ac11d7de01ad3fb8b91ad2687` |
| Authenticode | `NotSigned` ([unsigned.json](../../../spikes/theia-packaged-restart/evidence/unsigned.json)) |
| Unpacked size | 546,156,564 B (520.8 MiB) |
| `app.asar` | 155,901,540 B (148.7 MiB) |
| Build | clean-room rebuild from committed lockfile, **92.7 s**; built from an identical fresh source copy because the host held a read handle on the old `node_modules` ([clean-build.json](../../../spikes/theia-packaged-restart/evidence/clean-build.json)) |
| Native addons | `prebuilt-fallback` locally; standard VS path is CI-only and **not executed** ([native-prepare.json](../../../spikes/theia-packaged-restart/evidence/native-prepare.json)) |

Command that produced the lifecycle evidence:

```
node scripts/packaged-lifecycle-smoke.mjs --scenario all
```

Result: `[packaged-lifecycle] PASS` — 3/3 scenarios, 58/58 checks
([packaged-lifecycle.json](../../../spikes/theia-packaged-restart/evidence/packaged-lifecycle.json)).

## 1. D2 — packaged backend restart (24/24 checks)

Artifacts: [restart.json](../../../spikes/theia-packaged-restart/evidence/restart.json),
[restart.journal.jsonl](../../../spikes/theia-packaged-restart/evidence/restart.journal.jsonl),
[restart.lifecycle.jsonl](../../../spikes/theia-packaged-restart/evidence/restart.lifecycle.jsonl),
[restart.backend-log.log](../../../spikes/theia-packaged-restart/evidence/restart.backend-log.log),
[packaged-restart.png](../../../spikes/theia-packaged-restart/evidence/packaged-restart.png).

### 1.1 Real loss and real restart

The renderer's backend PID was read from the packaged app and killed:

```
taskkill /PID 7828 /T /F
```

The Electron main process recorded the exit and restarted the child on the same
port:

```json
{"event":"backend-exit","pid":7828,"code":1,"signal":null,"quitting":false,"willRestart":true}
{"event":"backend-spawn","pid":29120,"portOverride":52490,"argv":["...","--port","52490"]}
{"event":"backend-ready","pid":29120,"port":52490}
{"event":"backend-restarted","pid":29120,"port":52490,"attempt":1}
```

The new backend logged the resubscription and replay:

```text
[gate-runtime] backend-ready pid=29120 port=52490 bootId=40b7f4fb-...
[gate-runtime] subscribe task=alpha afterSeq=5 replayed=4 state=interrupted lastSeq=9 sessions=1 pid=29120
```

### 1.2 Journal sequence

`pre-kill lastSeq = 5` (run started, 3 messages, approval requested). While the
backend was dead, a separate Node process appended seq 6–8 with
`origin: "offline-runtime"`. The restarted engine appended seq 9
`run-interrupted` with `previousState: "waiting-approval"`.
[restart.journal.jsonl](../../../spikes/theia-packaged-restart/evidence/restart.journal.jsonl)
contains exactly seq 1–9; the SHA-256 is in
[restart.journal.sha256](../../../spikes/theia-packaged-restart/evidence/restart.journal.sha256).

### 1.3 Renderer result

```json
{
  "state": "interrupted",
  "lastSeq": 9,
  "events": 9,
  "counters": { "liveApplied": 5, "replayed": 4, "duplicatesIgnored": 0, "offlineRuntimeReplayed": 3 },
  "lastReconnect": {
    "reason": "transport",
    "replayedEvents": 4,
    "duplicatesIgnored": 0,
    "offlineRuntimeEvents": 3,
    "fromSeqByTask": { "alpha": 5 }
  },
  "authMode": "electron-security-token",
  "lastTokenRefresh": {
    "refreshed": true,
    "fetched": false,
    "reason": "electron-token-is-main-process-scoped"
  }
}
```

The DOM rendered 9 event rows for 9 model events; the 3 downtime messages appear
exactly once. The boot marker (`at`, `performance.timeOrigin`) is unchanged, so
the window did not reload.

### 1.4 Check list (all true)

`onlyOneWindow`, `preTranscriptRendered`, `transportDropped`,
`recoveredWithoutReload`, `backendPidChanged`, `backendBootIdChanged`,
`reconnectUsedAfterSeq`, `gapReplayReported`, `threeDowntimeEventsReplayed`,
`offlineCounterIsThree`, `runMarkedInterrupted`, `interruptedEventPresent`,
`transcriptSurvived`, `noDuplicateSeq`, `noDuplicateRendering`,
`downtimeRenderedOnce`, `noManualReload`, `electronTokenMode`,
`electronTokenRefreshIsNoOp`, `supervisorRestartedSamePort`,
`supervisorDetectedExit`, `resubscribeAfterSeqLogged`, `journalClean`,
`noUnexpectedRendererErrors`.

## 2. D4 — packaged multi-window (21/21 checks)

Artifacts: [multi-window.json](../../../spikes/theia-packaged-restart/evidence/multi-window.json),
[multi-window.journal.jsonl](../../../spikes/theia-packaged-restart/evidence/multi-window.journal.jsonl),
[multi-window.backend-log.log](../../../spikes/theia-packaged-restart/evidence/multi-window.backend-log.log),
[A](../../../spikes/theia-packaged-restart/evidence/packaged-multi-window-a.png),
[B](../../../spikes/theia-packaged-restart/evidence/packaged-multi-window-b.png).

Two `BrowserWindow`s in one packaged process:

| Window | Launch args | Tasks | Final alpha | Final beta |
|---|---|---|---|---|
| A | `--gate-tasks=alpha` | `['alpha']` | 9 events, interrupted | **not present** |
| B | `--gate-tasks=alpha,beta` | `['alpha','beta']` | 9 events, interrupted | 12 events, completed |

Demonstrated:

- A is scoped to alpha; B sees alpha and beta.
- Beta runs only in B; A's model and DOM never contain beta.
- A's real socket is closed and its Chromium target is put offline. The backend
  log shows the server-side session close/reopen with `afterSeq=5`, while B's
  session stays open:

  ```text
  session-close sessions=1 pid=28628
  session-open  sessions=2 pid=28628
  subscribe task=alpha afterSeq=5 replayed=0 state=waiting-approval lastSeq=5 sessions=2 pid=28628
  ```

- B stays online and receives a **new live beta run** while A is down; A
  reconnects with `fromSeqByTask.alpha = 5`; B has no reconnect summary.
- The shared backend is then killed. Both windows replay the same 3 downtime
  events, both show `interrupted`, both render each event once, and neither
  leaks the other task's transcript.
- Both keep their original boot markers (no reload).

## 3. D2 — all windows closed and reopened (13/13 checks)

Artifacts: [reopen.json](../../../spikes/theia-packaged-restart/evidence/reopen.json),
[reopen.lifecycle.jsonl](../../../spikes/theia-packaged-restart/evidence/reopen.lifecycle.jsonl),
[reopen.backend-log.log](../../../spikes/theia-packaged-restart/evidence/reopen.backend-log.log),
[packaged-reopen.png](../../../spikes/theia-packaged-restart/evidence/packaged-reopen.png).

Lifecycle excerpt:

```json
{"event":"all-windows-closed-keep-alive","windowCount":0}
{"event":"backend-exit","pid":..., "quitting":false,"willRestart":true}
{"event":"backend-restarted","port":...,"attempt":1}
{"event":"second-instance-open-task-window","tasks":"alpha"}
{"event":"task-window-opened","tasks":"alpha","port":...,"webContentsId":2}
```

The reopened window subscribed `afterSeq=0`, replayed **8 events** (5 pre-kill +
2 downtime + 1 interrupted), showed `interrupted`, rendered 8 rows for 8 model
events, and did not start a new run. `reopenToReadyMs = 3.6 s`.

## 4. D3 — token adapter

Unit tests (6/6) in `npm run test:unit`:

- Electron mode never fetches and reports `electron-token-is-main-process-scoped`.
- Browser mode issues `GET <pathname>?gateTokenRefresh=<ts>` with
  `cache: no-store`, `credentials: same-origin`, preserving an existing query
  string with `&`.
- Browser 403 is reported as `refreshed: false`, not as recovery.
- Fetch failure while the backend is down is reported as `fetch-failed:...`.
- Renderer detection covers `process.versions.electron`, the preload bridge, and
  the Electron user agent.

Packaged proof: restart evidence has `authMode = electron-security-token`,
`lastTokenRefresh.fetched = false`, and no 403/Unauthorized/Forbidden in the
backend log. The exact stock behavior and upgrade checklist are in
[TOKEN_ADAPTER.md](TOKEN_ADAPTER.md).

## 5. D1 / D5 — build and lifecycle metrics

Artifacts: [clean-build.json](../../../spikes/theia-packaged-restart/evidence/clean-build.json),
[prerequisites.json](../../../spikes/theia-packaged-restart/evidence/prerequisites.json),
[package-metrics.json](../../../spikes/theia-packaged-restart/evidence/package-metrics.json),
[unsigned.json](../../../spikes/theia-packaged-restart/evidence/unsigned.json),
[budgets.json](../../../spikes/theia-packaged-restart/evidence/budgets.json).

| Measurement | Value |
|---|---:|
| Clean total | 92,737 ms |
| `npm ci --ignore-scripts` | 58,715 ms |
| Production build | 6,269 ms |
| Package | 22,358 ms |
| Unpacked package | 546,156,564 B |
| `app.asar` | 155,901,540 B |
| Launch-to-ready (single) | 4,288 ms |
| Backend-ready | 535 ms |
| Restart recovery | 4,534 ms |
| Idle working set (single) | 933,228,544 B |
| Multi-window working set | 1,221,378,048 B |
| Reopen-to-ready | 3,588 ms |
| Headless restart | 2,250 ms |

Budgets and pass/fail are in
[PACKAGED_LIFECYCLE_MEMO.md §6](PACKAGED_LIFECYCLE_MEMO.md#6-d5--budgets-and-lifecycle-metrics).

## 6. What this evidence does not prove

- Standard VS Build Tools native compilation on this machine. Local native mode
  is `prebuilt-fallback`; the standard path is implemented but unexecuted.
- CI execution. No git remote; workflow committed, not run.
- Browser token rotation under proxies/caches/multiple tabs.
- Physical network partition in the packaged app. D4 uses a real socket close
  plus CDP offline.
- Long-run stability, memory soak, repeated crash loops.
- Concurrent journal writers allocating the same `seq` (single-writer assumption; the 750 ms merge poll only covers late appends).
- Code signing, installer, auto-update, crash reporting or real runtime
  integration.
