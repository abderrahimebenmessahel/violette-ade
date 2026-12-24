# Command Tool Open Questions (2.1.0)

- **Status:** Resolved for the v0.5.0 / contract 2.1.0 design.
- **Blocking questions:** **None.**
- **Baseline:** `docs/agent-command-v0.5.0-design` at `7a29baf`; remediation
  report [COMMAND_DESIGN_REMEDIATION](../decisions/COMMAND_DESIGN_REMEDIATION.md).

## Binding resolutions (not open)

| Topic | v0.5.0 binding decision |
|---|---|
| Shell | Fixed Windows `cmd.exe /d /s /c` and POSIX `/bin/sh -c`; no user profile/rc/AutoRun. |
| Environment | Fixed allowlist; no runtime/provider/automation secrets in child; no per-command env injection. User files/credential stores remain reachable. |
| Timeout | Default 120,000 ms; min 1,000 ms; max 600,000 ms; wall-clock includes spawn → tree reaped including ≤5 s kill grace. Fixed bounds for v0.5.0. |
| Output blob retention | Raw stdout/stderr blobs are task-local, kept on archive, counted in task disk metric (includes `blobs`), covered by 2 GiB soft warning, never auto-deleted; no GC in v0.5.0. |
| Resource quotas | No CPU/memory/disk/fork quotas; explicit ADR and approval-card non-claim. |
| Approval oracle | Policy approval for `command` is rejected; `AgentLoopOptions.approve` is not used for command. |
| Proposal blob access | Trusted backend only for selected task (`sessionTaskId`); never JSON-RPC/Automation. |
| Mixed-version subscriptions | Unsupported in v0.5.0. The app negotiates `LATEST_CONTRACT_VERSION` (2.1.0); a 2.0.0 session stays on 2.0.0 runs and sees only 2.0.0 rows. Receiving a 2.1.0 row on a 2.0.0 session is out of contract (current shell fails closed through its unsupported-version path; no typed protocol error or reinitialize promise). |

## Deferred future items (non-blocking, labeled)

1. **DEFERRED — Shell configurability.** Allow PowerShell, Git Bash, or a
   per-task shell profile in a later release, with the approval card showing the
   selected shell and effective invocation. v0.5.0 remains fixed.
2. **DEFERRED — Per-command environment/credential injection.** Allow an
   explicit, user-approved env override or opt-in credential handle later, with
   redaction/display rules. v0.5.0 keeps the fixed allowlist.
3. **DEFERRED — Timeout configurability.** Allow project/task timeout defaults
   or a higher maximum for known long builds. v0.5.0 keeps 1 s–600 s with
   120 s default.
4. **DEFERRED — Blob retention/GC policy changes.** v0.5.0 retains raw output
   blobs with the task and never auto-deletes. A shorter retention period,
   archive cleanup, or explicit GC requires a later product decision and a
   migration/contract review.
5. **DEFERRED — Raw output viewer.** v0.5.0 shows bounded redacted excerpts
   only; any UI that displays raw local stdout/stderr requires a separate
   sensitive-data review.

At the end of this file there are **no blocking questions** for the 2.1.0
contract freeze.
