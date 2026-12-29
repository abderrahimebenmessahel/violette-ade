# `@violette/command-exec` — command tool execution primitive

Host-level executor port for the Violette ADE `command` tool (contract 2.1.0).
Implements the OS execution primitive defined by ADR-0006 §4 and
`docs/integration/COMMAND_TOOL_INTERFACE.md` §3/§4: fixed non-interactive shell
spawn, exact argv recipes, environment allowlist, worktree-confined `cwd`,
bounded raw output capture to task-local blobs, redacted progress chunks, and
bounded process-tree termination.

This package is not exposed over JSON-RPC or the Automation API. See
`docs/implementation/C1_COMMAND_EXECUTOR.md` for the public surface,
composition requirements, evidence, and explicit non-claims.

```ts
import { createCommandExecutor } from "@violette/command-exec";

const executor = createCommandExecutor();
const outcome = await executor.execute(request);
```
