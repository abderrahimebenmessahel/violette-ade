Part of Violette ADE — see the [root README](../../README.md) for upstream attribution.

# @violette/client-sdk

Typed client for the Violette ADE runtime sidecar (A3). It maps exactly to the frozen
JSON-RPC methods and event catalogs; it never allocates durable `seq` values and
never defines a second wire protocol. Cancellation is the durable
`command.run.cancel` command, never `$/cancelRequest`.

The Theia backend owns process lifetime (A5). The client attaches to a child's
stdio; it does not spawn processes.

## Usage

```ts
import { SidecarClient } from "@violette/client-sdk";

const client = SidecarClient.attach(childIo, { requestTimeoutMs: 30_000 });
const session = await client.initialize();
const run = await client.startTask({ objective, message });
const subscription = await client.subscribe(-1);

for await (const event of subscription) {
  // events are durable, seq-contiguous, duplicate-suppressed
}
```

- `command(envelope)` validates the envelope with the frozen validator before
  transmitting it.
- `subscribe(afterSeq)` / `resync(subscription)` implement replay plus live
  delivery and recovery after `BACKPRESSURE`; resync starts at
  `subscription.lastSeq`.
- `reconnect(newIo)` re-initializes against a new sidecar and re-subscribes
  every active subscription from its last consumed seq. Pending commands reject
  as `COMMAND_OUTCOME_UNKNOWN` on process death; they are never retried.
- `waitForRunTerminal(runId?)` resolves from observed durable terminal events.
- `shutdown()` requests a clean stop; `close()` detaches and ends subscriptions.
