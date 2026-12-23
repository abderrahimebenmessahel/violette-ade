# Desktop Decision Memo — Theia Windows Gate

- **Date:** 2026-12-11
- **Gate:** [Theia Windows Desktop Gate](README.md)
- **Governing decision:** [ADR-0002](../../adr/ADR-0002-theia-conditional-shell.md)
- **Recommendation:** **THEIA WALKING-SKELETON GO**
- **Not recommended:** SHELL PIVOT

## Decision

Proceed to a **Theia walking skeleton** for the Violette ADE desktop shell.

This is a GO for the next engineering stage, **not** a production commitment and
not authorization for signing, auto-update, Polycode/runtime integration, or
product features. The shell candidate survived the final feasibility gate: the
unsigned Windows desktop app builds, launches, and passes the same task-console
smoke as the browser spike; the native matrix is real; transport restart and
per-connection routing are demonstrated; and the terminal works in development
and in the packaged app.

A **SHELL PIVOT is not justified** by this evidence. No required shell
capability failed. The remaining issues are native-build pipeline, reconnect
supervision, deep-import maintenance, and release engineering — all normal
walking-skeleton work, not evidence that Theia cannot host this product.

## What was demonstrated

| Gate | Result | Evidence |
| --- | --- | --- |
| G1 Windows Electron app | Development launch and unsigned packaged launch; workbench, task console, approval/completion, Monaco diff, beta isolation | [packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json), [packaged.png](../../../spikes/theia-windows-desktop-gate/evidence/packaged.png), [electron-dev.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-dev.json) |
| G2 Native matrix | `drivelist`, `keytar`, `native-keymap`, `@theia/ffmpeg`, `node-pty` all real and loading under Electron 45 ABI; packaged hashes recorded | [NATIVE_DEPENDENCY_MATRIX.md](NATIVE_DEPENDENCY_MATRIX.md), [electron-native-probe.json](../../../spikes/theia-windows-desktop-gate/evidence/electron-native-probe.json) |
| G3 Reconnect/restart | Real socket drop, real backend process restart, 3 events published during downtime, 5-event gap replay, 0 duplicates, run marked interrupted, not resumed | [reconnect.json](../../../spikes/theia-windows-desktop-gate/evidence/reconnect.json) |
| G4 Multi-window | Two clients, alpha to both / beta only to subscriber, one client offline while other receives, reconnect catches up without disturbing the other | [multi-window.json](../../../spikes/theia-windows-desktop-gate/evidence/multi-window.json) |
| G5 Terminal | Real Theia terminal + node-pty in dev and packaged; command, output, input, terminate, reopen | [terminal.json](../../../spikes/theia-windows-desktop-gate/evidence/terminal.json), [packaged.json](../../../spikes/theia-windows-desktop-gate/evidence/packaged.json) |
| G6 Hygiene | 0 deprecated `WebSocketConnectionProvider` code refs, 15 deep imports inventoried, 0 shims, 5/5 protocol tests, license inventory | [inventory.json](../../../spikes/theia-windows-desktop-gate/evidence/inventory.json), [no-shims.json](../../../spikes/theia-windows-desktop-gate/evidence/no-shims.json) |

Clean reproducibility: `npm ci --ignore-scripts` from the lockfile
(983 packages), native modules rebuilt, Electron probe repeated, browser and
packaged suites repeated. Logs:
[npm-ci.log](../../../spikes/theia-windows-desktop-gate/evidence/npm-ci.log),
[SUMMARY.json](../../../spikes/theia-windows-desktop-gate/evidence/SUMMARY.json).

## Conditions of the GO

The walking skeleton should start only with these explicit workstreams:

1. **Standardize the native toolchain.** Put the `prepare-native` step on a CI
   image with Visual Studio 2022 Build Tools + Windows SDK 10.0.26100 and prove
   the same five artifacts. The local gate used an official Microsoft
   user-local extraction because this machine had no admin/VS; that path is
   documented and produced real binaries, but the standard path must be the
   supported one.
2. **Make transport recovery a first-class skeleton feature.** Implement the
   token-refresh/reconnect supervisor (or an equivalent backend/runtime
   supervisor) and test a **packaged Electron backend restart**. The browser
   proof is real, but Electron's token/lifecycle path remains inconclusive.
3. **Budget the deep-import maintenance cost.** All 15 Theia imports are deep
   `lib/...` paths. Pin Theia 1.77.1, add an upgrade probe, and do not describe
   the surface as a stable public API.
4. **Resolve credential-storage and license review before distribution.**
   `keytar@7.9.0` is archived; the license scan flags `buffers` and `union`
   (unknown), `jschardet` (LGPL-2.1+), and the Theia build plugin
   (EPL/GPL Classpath). This is a distribution-review item, not a legal
   conclusion.
5. **Keep release work separate.** Signing, notarization, installer, auto-update,
   crash reporting, package trimming, and enterprise proxy/auth are later
   gates. Unsigned `--dir` packaging is sufficient for this gate only.

## What remains inconclusive

These are not failures; they are the skeleton's first proof obligations:

- Packaged Electron reconnect after a backend restart (I1).
- The exact standard VS Build Tools path (I2).
- Packaged Electron multi-window (I3).
- Real `@theia/ffmpeg` media playback (I4).
- Soak/leak behavior and a memory budget (I5).
- Production hardening of the reconnect supervisor (I6).
- Real runtime/Polycode integration (out of scope).

See [EVIDENCE.md](EVIDENCE.md) for the precise status of each.

## What this does not authorize

- Production implementation, nor a production Canon/runtime.
- Polycode integration, browser preview, MCP, or agent bash tools.
- Signed installers, auto-update, installer branding, or a release channel.
- A Theia upgrade cycle or an alternative shell.

## Why GO rather than PIVOT

The expensive uncertainty was whether Theia can be a Windows desktop shell with
real native modules, a real terminal, and real transport recovery. The gate
answered **yes** for the shell, with the caveats above. Pivoting now would
discard working Electron, terminal, native, routing and packaged evidence
without a failing requirement to justify it. The correct response to the
remaining risks is a disciplined walking skeleton, not a shell change.

## References

- Gate results: [README.md](README.md)
- Evidence separation and risks: [EVIDENCE.md](EVIDENCE.md)
- Native matrix: [NATIVE_DEPENDENCY_MATRIX.md](NATIVE_DEPENDENCY_MATRIX.md)
- Prior shell decision: [ADR-0002](../../adr/ADR-0002-theia-conditional-shell.md)
- Prior errata: [ERRATA](../../decisions/ERRATA.md)
