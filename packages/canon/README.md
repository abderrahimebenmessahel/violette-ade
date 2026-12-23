Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/canon` — Canon format 2.0.0 storage

Single-writer, append-only Canon storage implementing the frozen `CanonPort`
plus runtime attestation. Contract: `docs/contracts/CONTRACTS.md` §11,
`docs/contracts/IMPLEMENTATION_GUIDE.md` A2.

## Exports

```ts
new CanonStore({ dir, branchId, lock?, leaseOverride?, repair?, sizeWarningBytes?, clock?, audit? })
  .init()                      // mkdir, acquire lease, verify, repair if authorized
  .append(draft)               // validate, fence, frame, fsync; returns the durable envelope
  .readAll() / .readAfter(seq) / .headSeq()
  .verify()                    // re-read and verify the file; typed result, never throws for corruption
  .readVerified()              // one read -> verified rows + verification (same bytes)
  .attestSnapshot()            // CMP-7a attestor; throws COMPILE_UNVERIFIED_CANON on failure
  .sizeMetric()                // non-Canon warning, once per crossing
  .verificationCost()          // measured O(branch) verification observation
  .takeRepairTicket()          // pending human repair record (consumed once)
  .takeLeaseBreak()            // pending human lease break (consumed once)
  .close()                     // release the lease if the fencing token still matches
```

Static/standalone helpers: `inspectCanonLease`, `normalizeLeaseRecord`,
`canonVerifyError`, `scanBranchBytes`, `fsyncFile`, `fsyncDirectory`.

## Composition requirements

- The composition root supplies `dir`; the package never invents a path.
  A conventional layout is `<project>/.violette/canon`.
- `init()` must complete before `append()`. A failed `init()` leaves no lock.
- The caller appends the ticket payload as `canon.repaired` or
  `canon.lease_broken`; the store refuses any other append until it does.
- `timeout`/retry policy is the caller's. `CANON_LOCKED` with
  `details.requiresHumanOverride: true` is a human decision point, not a retry.
- `clock` is injected for deterministic tests; the default is the system clock.
  Canon is allowed to read a clock; Compile is not.

See `STORAGE_LAYOUT.md` for the on-disk format and crash windows.
