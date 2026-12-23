# Polycode Reference — Reference Only, Do Not Build

This directory contains an unmodified extraction of the pinned
`@polylogicai/polycode@2.0.0-rc.0` npm tarball, retained only as an MIT-licensed
reference implementation for Violette ADE.

**Do not import, require, bundle, execute, or ship this directory.** It is not wired into
any application build. See [ADR-0001](../../docs/adr/ADR-0001-polycode-pivot.md).

## Provenance

- Package: `@polylogicai/polycode@2.0.0-rc.0`
- Tarball: `https://registry.npmjs.org/@polylogicai/polycode/-/polycode-2.0.0-rc.0.tgz`
- Imported from: `spike/polycode-runtime` at
  `405a7272544cb5b1d3df7594d8235c4a093b8f36`,
  `spikes/polycode-runtime/artifacts/download/polylogicai-polycode-2.0.0-rc.0.tgz`
- Tarball bytes: 332,045
- Unpacked bytes: 1,019,947
- Files: 132
- SHA-512: `6amPCqmqf5ENugVyScP9QMTg4fpcWbZ86UIbR8uP/zG65eaIHqLRKkc4kXMa2pYSHrLXJhMUL82eMhfBcriTvA==`
- SHA-1: `682108bde26e012cb798fc499b771198fc5356f1`
- `gitHead`: `1c62e5d61ee970ba5197693a4dba1497fd4d6d20`
- License: MIT, Copyright (c) 2026 Andrew Salvo / Polylogic AI

The tarball hashes, file count, and unpacked size were verified locally before import.
The canonical GitHub repository returned 404 at decision time; the npm tarball is the
only source. See [SOURCE.json](SOURCE.json).

## Safety notes

The source contains, among other things:

- a default hosted inference proxy fallback;
- Wikipedia witness calls for uncached commitments;
- optional Supabase/OpenAI synchronization;
- CLI and MCP entrypoints;
- a hard-coded tool execution switch and an unsandboxed Windows bash fallback.

None of these paths are enabled, executed, or imported by Violette ADE. The presence of this
source in the repository is not a grant to run it or to treat it as a dependency.

## Reuse rules

Per ADR-0001, Canon/Compile/replay/witness components may be copied, adapted, or
reimplemented only after:

1. module-level characterization tests exist for the behavior being reused; and
2. license and provenance are recorded.

The MIT copyright and permission notice must remain with any copied or substantially
adapted code. The Polycode name and visual identity are not licensed for product use.

The upstream package `README.md` in this directory is part of the unmodified extraction
and is not the Violette ADE reference policy; this file is.
