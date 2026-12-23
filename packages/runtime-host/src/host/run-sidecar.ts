import type { RuntimeHostConfig, RuntimeComposition } from "../composition/types.ts";
import { SidecarServer } from "../rpc/sidecar-server.ts";
import type { WritableLike } from "../transport/frame-writer.ts";

export interface RunSidecarHostOptions {
  composition: RuntimeComposition;
  config: RuntimeHostConfig;
  input: NodeJS.ReadableStream;
  output: WritableLike;
}

/**
 * Run one sidecar until `violette/shutdown` (or the command channel closes).
 *
 * The runtime is opened before the server accepts a single request: lease
 * acquisition, Canon verification/repair, replay, the startup event, and crash
 * reconciliation all precede service. Disposal runs afterwards, releasing the
 * lease last.
 */
export async function runSidecarHost(options: RunSidecarHostOptions): Promise<void> {
  const runtime = await options.composition.open(options.config);
  const server = new SidecarServer(runtime, options.input, options.output, {
    maxFrameBytes: options.config.maxFrameBytes,
  });
  // Ephemeral frames are forwarded over the existing notification; durable
  // delivery is untouched. A missing producer is normal.
  const unsubscribe = runtime.streams?.subscribe((frame) => {
    server.publishStreamFrame(frame);
  });
  try {
    await server.start();
    await server.stopped;
    // `stop()` is idempotent; this also covers an input stream that ended.
    await server.stop();
  } finally {
    unsubscribe?.();
    await runtime.dispose();
  }
}
