/**
 * Violette ADE typed client for the runtime sidecar (A3).
 *
 * This package knows only the frozen JSON-RPC methods and event schemas. It
 * does not spawn the sidecar: the Theia backend owns process lifetime (A5) and
 * passes the child's stdio to `SidecarClient.attach`.
 */
export {
  SidecarClient,
  type CommandMeta,
  type CommandResult,
  type InitializeResult,
  type ReconnectResult,
  type SidecarClientOptions,
  type SidecarState,
  type TaskStartResult,
} from "./client.ts";
export {
  SidecarSubscription,
  type SidecarSubscriptionOptions,
} from "./subscription.ts";
export type {
  ReadableStreamLike,
  SidecarIo,
  WritableStreamLike,
} from "./transport.ts";
