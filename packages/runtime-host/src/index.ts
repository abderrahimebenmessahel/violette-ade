/**
 * Violette ADE runtime host (A3).
 *
 * Owns the out-of-process sidecar boundary: composition, durable transport,
 * JSON-RPC 2.0 over stdio, restart orchestration, and shutdown. The frozen
 * contract ports in `@violette/contracts` remain the only wire shapes.
 */
export * from "./composition/types.ts";
export { composeRuntime } from "./composition/compose.ts";
export {
  BoundedEventQueue,
  HostEventTransport,
  type HostEventTransportOptions,
} from "./transport/durable-transport.ts";
export { FrameWriter, type FrameWriterOptions, type WritableLike } from "./transport/frame-writer.ts";
export {
  SidecarServer,
  TERMINAL_RUN_EVENT_TYPES,
  type SidecarServerOptions,
} from "./rpc/sidecar-server.ts";
export { parseSidecarArgs, type ParsedSidecarArgs } from "./config/host-config.ts";
export { createInjectedSecretBoundary } from "./config/secret-boundary.ts";
export {
  runSidecarHost,
  type RunSidecarHostOptions,
} from "./host/run-sidecar.ts";
