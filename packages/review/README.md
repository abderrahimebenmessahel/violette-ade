Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# @violette/review

Read-only review data for completed `write`/`edit` mutations. It is built on
`@violette/execution` (path confinement, exact blob access, diff primitives) and
the frozen contract `2.0.0`. It performs no mutations.

## Composition

```ts
import { ReviewService, mutationRecordFrom } from "@violette/review";

const review = new ReviewService({ projectRoot, blobs }); // blobs: BlobReaderPort
const record = mutationRecordFrom(toolStartedPayload, toolFinishedPayload);
const data = await review.getMutationReview(record);
```

`mutationRecordFrom` accepts only a complete, matching `write`/`edit` pair
(tool call, command, proposal hash, target path, and mutation verification must
agree) and refuses missing hashes, mismatched pairs, or read payloads. A record
for a crash-reconciled `applied` mutation (no `tool.finished`) can be assembled
by the runtime from `tool.started` + `tool.reconciled.evidence`.

## API

### `ReviewService.getMutationReview(record): Promise<MutationReview>`

Returns:

- `preImageRef`, `baseContentHash`, `postContentHash`, `proposalHash`, command
  and tool-call metadata;
- `preImage` — exact content-addressed blob, re-verified against
  `baseContentHash`, with `hash`, `bytes`, `text`/`binary`;
- `patch` — the recorded display patch blob and its line counts;
- `after` — the current file read through the same confinement/no-follow rules
  as execution, with `matchesPostHash` stating whether it is exact;
- `diff` — the recorded patch (`source: "recorded_patch"`) or a deterministic
  recomputation (`source: "recomputed"`) when the recorded patch is unavailable
  and the current bytes exactly match the post hash;
- `diffUnavailableReason` — `file_missing`, `file_not_regular`,
  `unreadable_current_file`, `file_changed_since_mutation`, or `binary_content`
  when no text diff is shown;
- `undo` — see below.

The recorded patch describes the mutation even if the file drifts later; the
`after.matchesPostHash` flag is what makes the drift explicit. `after === null`
with `diff` still present means the mutation diff is known but the current file
is missing, not a regular file, or unreadable; only the affected state field is
unavailable.

### `ReviewService.getPreImage(record)`

Loads the pre-image blob and verifies both the content-addressed ref and the
recorded `baseContentHash`. A mismatch is `ReviewIntegrityError` (or the
execution package's `BlobIntegrityError`); it is never silently displayed.

### `ReviewService.buildUndoRequest(record)`

Returns an `UndoAvailability`:

- `{ available: true, request: { toolName: "write", arguments, requiresUserApproval: true } }`
  where `arguments.content` is the exact pre-image text and
  `arguments.baseContentHash` is the recorded post hash;
- otherwise `{ available: false, reason }` with `file_changed_since_mutation`,
  `file_missing`, `file_not_regular`, `unreadable_current_file`,
  `pre_image_not_text` (binary or invalid UTF-8), or `pre_image_integrity`.

**Undo executes nothing.** It is expressed through the existing frozen commands
as an ordinary `write` proposal: propose → decide (user approval) → execute. No
new event, command, or state is invented or required.

### `ReviewService.getCurrentState(record)`

The exact current bytes/hash/text (or a typed unavailable reason) without
loading the rest of the review.

## Security and integrity

- Current files are read through `PathGuard` and `O_NOFOLLOW` where available;
  hard-linked or escaping current files are not displayed.
- Pre-images and patches are content-addressed and hash-verified before use.
- Blobs are sensitive; this service returns content only to the local UI. It
  never writes file content to Canon, logs, or a provider.

## Tests

```bash
cd packages/review
npm install
npm test
```

Coverage: exact pre-image and post state, recorded and recomputed diffs, drift,
missing files, non-regular targets, binary pre-images, corrupted blob refusal,
empty-file undo, strict record pairing, and an end-to-end undo executed as a
normal `write` proposal with user approval.

## Non-claims

- The post-image is not persisted as a separate blob for successful mutations.
  `after` is exact only while the file still matches `postContentHash`; otherwise
  only the recorded patch and the pre-image are available.
- Diff output is a deterministic display diff (common prefix/suffix), not a
  minimal patch.
- Undo is a new write and can be refused by the normal stale-base check if the
  file changes between the review and execution.
- This package has no UI and no Canon access; the caller assembles records from
  durable events.
