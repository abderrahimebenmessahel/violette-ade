import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { SidecarIo } from "../../../client-sdk/src/transport.ts";

export interface Loopback {
  clientIo: SidecarIo;
  serverInput: PassThrough;
  serverOutput: PassThrough;
  /** Simulates the child process exiting. */
  exit(): void;
  /** Simulates a stream error on the stdout side. */
  failOutput(error: Error): void;
}

/**
 * A pair of in-memory pipes connecting `SidecarServer` to `SidecarClient`
 * exactly as the child-process stdio pipe does, minus the OS process.
 */
export function createLoopback(): Loopback {
  const serverInput = new PassThrough();
  const serverOutput = new PassThrough();
  const processEvents = new EventEmitter();

  const clientIo: SidecarIo = {
    stdin: {
      write(chunk: string): boolean {
        return serverInput.write(chunk);
      },
      end(): void {
        serverInput.end();
      },
    },
    stdout: serverOutput,
    on(event, listener) {
      processEvents.on(event, listener);
      return processEvents;
    },
    removeListener(event, listener) {
      processEvents.removeListener(event, listener as (...args: unknown[]) => void);
      return processEvents;
    },
    pid: 4242,
  };

  return {
    clientIo,
    serverInput,
    serverOutput,
    exit: () => {
      processEvents.emit("exit", 0, null);
    },
    failOutput: (error: Error) => {
      serverOutput.destroy(error);
    },
  };
}
