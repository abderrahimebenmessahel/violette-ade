Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# `@violette/blob-store` — exact content-addressed storage

Stores canonical pre-images, post-images, proposals, and read slices byte for
byte. Contract: `docs/contracts/CONTRACTS.md` §9/§15, decisions §7.

## Exports

```ts
new BlobStore({ dir, audit? })
  .init()
  .put(bytes: Uint8Array) -> { ref, bytes }
  .get(ref) -> Buffer          // verifies the content address; fails closed
  .getText(ref)
  .has(ref)
  .pathFor(ref)
blobRefOf(bytes) -> sha256 hex
```

## Guarantees and non-guarantees

- `put` is durable before it returns: temp write → fsync temp → rename →
  directory fsync where supported (`unsupported_platform` on Windows).
- `get` recomputes SHA-256 and throws `INTERNAL_ERROR` on a mismatch or a
  missing blob. A corrupt blob is never silently replaced.
- There is **no redaction or truncation API**. Canonical bytes are exact by
  design (SEC-8); provider-bound projections are a separate ephemeral
  representation produced by the execution/provider layer.
- The store is not encrypted. Canon and blob content are treated as sensitive.
- The caller supplies `dir`; a conventional layout is
  `<project>/.violette/blobs`. The store creates no metadata or index files.
