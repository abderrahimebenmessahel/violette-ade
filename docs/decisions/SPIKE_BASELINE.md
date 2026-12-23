# Spike Baseline — Verified Commit Record

Recorded: 2026-12-11

This record captures the actual branch tips at decision time. The hashes below were read
from the repository with `git rev-parse`, `git branch -vv`, and
`git worktree list --porcelain`; they are not transcribed from chat.

## Branch tips

| Ref | Verified commit | State | Notes |
| --- | --- | --- | --- |
| `main` | `6fbabc61bc64aef433131dd3a9d56f5d6785f117` | Parent baseline | The decision baseline is committed as a child of this commit. |
| `spike/polycode-runtime` | `405a7272544cb5b1d3df7594d8235c4a093b8f36` | Branch tip | Authoritative Polycode spike evidence. |
| `spike/theia-shell` | `a1c22a7d85e4e472456314c2b0af46d658672722` | Branch tip | Authoritative Theia spike evidence. |

## Detached worktrees

These are review-workspace states, not branches. They are recorded because review runs
can otherwise be mistaken for new spike results.

| Commit | State | Difference from branch tip |
| --- | --- | --- |
| `4614435925c8d82867fcb08837cd078815ad3872` | Detached review re-run commit | Same change set as `405a727` except for re-run artifact paths and measured numbers. Not authoritative. |
| `6fbabc61bc64aef433131dd3a9d56f5d6785f117` | Detached baseline worktree | Baseline commit. |

## Worktree locations at decision time

These paths are environment-local metadata, not repository links.

- Polycode spike: `<workspace>-worktrees/polycode-runtime`
- Theia spike: `<workspace>-worktrees/theia-shell`
- Review re-run worktree: `C:/Users/user/.zcode/worktrees/8319/Violette ADE` (detached)
- Baseline review worktree: `C:/Users/user/.zcode/worktrees/227c/Violette ADE` (detached)

Both spike worktrees were clean at decision time. Their reports were copied below and
left unchanged on their branches.

## Archived source documents

These copies are byte-identical to the source blobs. Relative artifact paths inside the
archived documents refer to their source spike branch, not to `main`.

| Archived path | Source ref | Source path | Blob |
| --- | --- | --- | --- |
| `docs/decisions/spikes/polycode/DECISION_MEMO.md` | `spike/polycode-runtime` | `docs/spikes/polycode/DECISION_MEMO.md` | `66a4e23` |
| `docs/decisions/spikes/polycode/DEPENDENCY_MAP.md` | `spike/polycode-runtime` | `docs/spikes/polycode/DEPENDENCY_MAP.md` | `504b27c` |
| `docs/decisions/spikes/polycode/SOURCE.json` | `spike/polycode-runtime` | `docs/spikes/polycode/SOURCE.json` | `18c0b62` |
| `docs/decisions/spikes/theia/DECISION_MEMO.md` | `spike/theia-shell` | `docs/spikes/theia/DECISION_MEMO.md` | `b00829b` |
| `docs/decisions/spikes/theia/INTEGRATION_MAP.md` | `spike/theia-shell` | `docs/spikes/theia/INTEGRATION_MAP.md` | `e66471d` |

## Authority order

For decisions, the governing documents are the ADRs in `docs/adr/`. For evidence
interpretation, `docs/decisions/ERRATA.md` and `docs/decisions/FEASIBILITY_REVIEW.md`
supersede any broader wording in the archived spike memos.
