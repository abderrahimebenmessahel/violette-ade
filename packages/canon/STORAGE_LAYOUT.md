# A2 storage layout

- **Canon format:** `2.0.0` (frozen; `CANON_VERSION`, frame prefix
  `VIOLETTE-CANON-FRAME 2`)
- **Applies to:** `@violette/canon`, `@violette/blob-store`
- **Rule:** every root is **injected**. These packages never append a hidden
  `.violette`, `data`, or home-directory path. The composition root chooses the
  roots; a conventional product layout is shown only as an example.

## 1. Injected roots

| Consumer | Constructor | Example composition root |
|---|---|---|
| Canon | `new CanonStore({ dir, branchId })` | `<project>/.violette/canon` |
| Blobs | `new BlobStore({ dir })` | `<project>/.violette/blobs` |

`branchId` must match `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` (the frozen slug
rule). It is percent-encoded (`encodeURIComponent`) only inside file names.

## 2. Canon directory

For `branchId = main`, the Canon directory contains:

```
<dir>/
  main.branch                 append-only framed rows, verified in full
  main.lock                  fenced single-writer lease (present only while held)
  quarantine/                human-approved repairs (original bytes + metadata)
  main.repair.json           optional pending repair journal
  main.lease-break.json      optional pending human lease-break journal
```

Only `<encodedBranchId>.branch` is verified. Sibling `*.branch` files,
backups, and older layouts are ignored (CANON-13); they are never appended to
and never silently merged.

### 2.1 Frame

One frame is three LF-terminated lines:

```
VIOLETTE-CANON-FRAME 2 <payloadBytes> <payloadDigest>
<canonical JSON row, exactly payloadBytes UTF-8 bytes>
COMMIT <frameDigest>
```

- `payloadDigest = SHA-256(payload bytes)`
- `frameDigest = SHA-256(header + "\n" + payload + "\n")`
- The row is canonical JSON (keys sorted, no whitespace, safe integers only)
  with the exact shape:
  `{canonVersion, branchId, rowIndex, prevRowHash, rowHash, envelope}`.
- `rowHash = SHA-256(canonical JSON of {canonVersion, branchId, rowIndex,
  prevRowHash, envelope})`; `rowHash` is not part of its own input.
- `prevRowHash` is `null` for row 0 and the previous row's hash afterwards.
- The envelope inside the row carries the complete durable event; `seq ===
  canonRef.rowIndex === rowIndex`, and `canonRef.branchId === branchId`.
- The implementation reuses the frozen codec in `@violette/contracts`
  (`encodeCanonFrame`, `decodeCanonFrames`, `computeCanonRowHash`) so the wire
  definition cannot drift, then adds full envelope validation and branch
  identity to verification.

### 2.2 Append protocol

1. Re-read the lease file; require the held fencing token (CANON-1c).
2. Enforce pending control-record ordering (see 2.5/2.6).
3. `stat` the branch; refuse if its byte size differs from the writer's
   expected size (external interference → `CANON_INTEGRITY`).
4. Build the envelope with `seq`/`canonRef`, validate it
   (`EVENT_TOO_LARGE`, `SCHEMA_VERSION_UNSUPPORTED`, `ENVELOPE_INVALID`).
5. Hash the row, encode the frame, append, `fsync` the file, then directory
   fsync where supported. Only after that does `append` return.
6. Update memory and the expected size; clear a consumed journal.

Persistence precedes publication. Canon never notifies subscribers; the
transport layer does, after `append` resolves.

### 2.3 Verification and typed failures

`verify()` re-reads the file (it never trusts memory) and checks every frame
digest, payload length, commit marker, row hash, chain link, row index,
envelope validity, `seq`/`canonRef` equality, and branch identity. The first
defect stops the scan.

| Condition | Returned failure kind | Thrown code at open |
|---|---|---|
| incomplete final frame | `incomplete_final_frame` | `CANON_TRUNCATED_TAIL` |
| malformed frame header / row | `malformed_frame`, `malformed_row` | `CANON_MALFORMED_ROW` |
| declared length/commit defect | `frame_length_mismatch`, `commit_missing` | `CANON_MALFORMED_ROW` |
| digest/chain mismatch | `payload_digest_mismatch`, `commit_mismatch`, `hash_mismatch`, `chain_break` | `CANON_HASH_MISMATCH` |
| index/seq gap | `row_index_gap`, `seq_mismatch` | `CANON_ROW_INDEX_GAP` |
| envelope rejected | `envelope_invalid` | `CANON_MALFORMED_ROW` |

`verify()` returns a result; it does not throw for corruption. `init()` maps the
result to the typed code above and fails closed. Nothing is appended to a
branch that does not verify.

### 2.4 Lease

`<encodedBranchId>.lock` is JSON:

```json
{
  "ownerId": "uuid",
  "pid": 1234,
  "processCreationTime": "linux-proc-start-ticks-or-null",
  "bootId": "kernel-boot-id-or-derived-epoch",
  "fencingToken": "uuid",
  "acquiredAt": "2026-12-14T00:00:00.000Z"
}
```

Acquisition is `open(lock, "wx")`; the record is written and fsynced before the
writer proceeds. Classification:

- **live** — this process holds it (module registry), or PID + creation
  identity match this process; a live lease is never overridden, even with a
  human `decisionId`.
- **dead** — a difference between two **kernel** boot ids, a
  process-creation-identity difference, or an absent PID. Automatic takeover is
  allowed and audited (`lock.break`, detail `stale_dead_owner`).
- **ambiguous** — a live PID with no way to prove ownership (for example a
  reused PID with `processCreationTime: null`), or a differing **derived**
  boot id. A derived id is uptime-based and can move across a clock jump or VM
  suspend/resume without a reboot, so it is not proof of death. Requires a
  human override.
- **legacy** — the file is not a full lease record (older/unknown shape).
  Requires a human override.

`processCreationTime` is read from `/proc/self/stat` on Linux and is `null` on
Windows/macOS (no portable Node API). `bootId` is the Linux kernel boot id;
elsewhere it is derived from `Date.now() - uptime()` and compared with a
five-minute tolerance so a long boot cannot drift into a false "dead" result.
Only a **kernel** boot-id difference is treated as proof of a different boot;
a differing derived id is `ambiguous` unless the PID is also gone. This is
best-effort identity, not a security boundary.

`canon.unlock`/lease-break is a control-surface operation, not an RPC command.
It requires `confirmed: true` and a non-empty `decisionId`. Before the stale
lock is unlinked, the break is journaled (2.6); then the new lease is acquired.
A `canon.lease_broken` record with the normalized previous lease must be the
next append. The previous record for a legacy lock is **normalized** into the
frozen `CanonLeaseRecord` shape with `legacy-owner-*` / `legacy-fence-*`
identities derived from the raw bytes and `1970-01-01T00:00:00.000Z` when no
timestamp exists. This is a reconstruction, not literal file content; it keeps
`canon.lease_broken` schema-valid.

The lease is advisory. A non-cooperating process can ignore or unlink it;
fencing detects damage at the next append, but it is not an OS lock.

### 2.5 Repair and quarantine

Only an **incomplete final frame** is repairable. Non-tail corruption is fatal
even when a repair is requested. Repair requires `confirmed: true` and a
non-empty `decisionId`, then:

1. Copy the **complete original file bytes** to
   `quarantine/<branch>-<timestamp>-<suffixDigestPrefix>-<random>.frame`.
   fsync the file and directory.
2. Write `<quarantineFile>.json` with the decision id, branch, original digest
   and size, last valid row index, repaired frame count, discarded suffix
   bytes/digest, timestamp, and directory-sync result. fsync it.
3. Write `main.repair.json` (atomic temp + fsync + rename + directory fsync)
   **before** truncation.
4. Truncate the branch to the last complete frame boundary; fsync file and
   directory.
5. Load the verified prefix and expose `takeRepairTicket()`.

The caller must append the matching `canon.repaired` before any other append;
the store refuses everything else with `CANON_REPAIR_REFUSED`. After that
append the journal is removed. If the process dies between truncation and
`canon.repaired`, the next writable open verifies the truncated branch, sees
the journal, and re-surfaces the same ticket: the durable record is completed
on the next startup. This narrows the accepted crash window; it does **not**
make repair power-loss atomic. The remaining windows are:

- crash while writing the quarantine copy or its metadata: the branch is still
  torn; a fresh human repair is required; the partial quarantine file remains
  as evidence;
- crash after the journal write but before truncation: the branch is still
  torn; a fresh repair overwrites the journal with the new decision (the old
  quarantine file is retained);
- crash during truncation: verification either sees a torn tail (fresh repair)
  or a valid prefix (the journal re-surfaces the durable record);
- crash after `canon.repaired` but before journal removal: the next startup
  finds the matching durable row and removes the journal without re-appending.

### 2.6 Lease-break journal

Before unlinking an ambiguous/legacy lock, `main.lease-break.json` is written
atomically:

```json
{
  "version": 1,
  "branchId": "main",
  "decisionId": "human-unlock-1",
  "previous": { "...normalized lease or null..." },
  "reason": "legacy_lock",
  "recordedAt": "2026-12-14T00:00:00.000Z"
}
```

If the process dies before `canon.lease_broken` is appended, the next writable
open re-surfaces the break using the new lease's owner/fencing identity. Once a
`canon.lease_broken` row with that `decisionId` is durable, the journal is
removed. Ordering with a pending repair is: lease break first, then repair.

### 2.7 Size metric

`sizeMetric()` reports file bytes, rows, the threshold (default 64 MiB), and
`warning: true` **once per crossing**. It appends nothing, truncates nothing,
and has no retention policy. The documented remedy is a new task/branch; there
is no GC.

## 3. Blob directory

```
<dir>/
  <sha256-hex>                 exact blob bytes, no extension, no metadata
  <sha256-hex>.<pid>.<n>.tmp   transient during put
```

- The reference is the SHA-256 of the exact bytes.
- `put` writes a temp file in the same directory, fsyncs it, renames to the
  final name, then fsyncs the directory where supported. An existing final file
  is re-verified and never overwritten with different content.
- `get` re-verifies the content address on every read and fails closed with
  `INTERNAL_ERROR` on a missing or corrupt blob. The closed `VioletteError` catalog
  has no blob-specific code; inventing one would be a contract change.
- There is no redaction, truncation, encryption, or GC API. Canonical
  pre-images stay exact; provider-bound projections are produced elsewhere and
  are never persisted here.

## 4. Windows durability wording

`fsyncDirectory` returns `unsupported_platform` on Windows and this is recorded
in the audit/quarantine metadata. A rename is atomic with respect to concurrent
readers in the running system; its survival across power loss is not claimed.
Startup verification decides what survived; it never restores a lost rename.
