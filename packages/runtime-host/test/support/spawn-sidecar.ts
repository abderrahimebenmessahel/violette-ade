/**
 * The only test file that creates a process.
 *
 * Mirrors SEC-3's harness shape: a fixed executable (`process.execPath` or a
 * selected Electron binary), fixed arguments, `shell: false`. Production
 * process lifetime is owned by the Theia backend (A5); this helper exists only
 * to prove the real stdio boundary.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { SidecarIo } from "../../../client-sdk/src/transport.ts";

export const SIDECAR_ENTRY = fileURLToPath(
  new URL("../../dist/bin/sidecar.js", import.meta.url),
);
export const REFERENCE_COMPOSITION = fileURLToPath(
  new URL("../fixtures/reference-composition.ts", import.meta.url),
);

export interface SpawnSidecarOptions {
  dir: string;
  projectId?: string;
  taskId?: string;
  branchId?: string;
  repairDecision?: string;
  unlockDecision?: string;
  subscriptionQueue?: number;
  maxFrameBytes?: number;
  composition?: string;
  /** Electron binary used with ELECTRON_RUN_AS_NODE=1. */
  electron?: string;
  env?: Record<string, string>;
}

export interface SpawnedSidecar {
  child: ChildProcess;
  io: SidecarIo;
  command: string;
  args: string[];
}

export function spawnSidecar(options: SpawnSidecarOptions): SpawnedSidecar {
  const args = [
    SIDECAR_ENTRY,
    "--storage-root",
    options.dir,
    "--project",
    options.projectId ?? "violette-project",
    "--task",
    options.taskId ?? "task-1",
    "--composition",
    options.composition ?? REFERENCE_COMPOSITION,
  ];
  if (options.branchId !== undefined) args.push("--branch", options.branchId);
  if (options.repairDecision !== undefined) {
    args.push("--repair-decision", options.repairDecision);
  }
  if (options.unlockDecision !== undefined) {
    args.push("--unlock-decision", options.unlockDecision);
  }
  if (options.subscriptionQueue !== undefined) {
    args.push("--subscription-queue", String(options.subscriptionQueue));
  }
  if (options.maxFrameBytes !== undefined) {
    args.push("--max-frame-bytes", String(options.maxFrameBytes));
  }

  const command = options.electron ?? process.execPath;
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    env: {
      ...process.env,
      ...(options.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      ...(options.env ?? {}),
    },
  });

  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdin === null || stdout === null || stderr === null) {
    throw new Error("spawned sidecar is missing a stdio pipe");
  }

  const wrappers = new Map<
    string,
    Map<(...args: unknown[]) => void, (...args: unknown[]) => void>
  >();

  const io: SidecarIo = {
    stdin,
    stdout,
    stderr,
    on(event, listener) {
      const wrapper = (...args: unknown[]): void => {
        listener(...args);
      };
      let listeners = wrappers.get(event);
      if (listeners === undefined) {
        listeners = new Map();
        wrappers.set(event, listeners);
      }
      listeners.set(listener, wrapper);
      if (event === "exit" || event === "close") {
        child.on(event, wrapper);
      } else {
        child.on("error", wrapper);
      }
      return child;
    },
    removeListener(event, listener) {
      const wrapper = wrappers.get(event)?.get(listener);
      if (wrapper !== undefined) {
        child.removeListener(event, wrapper);
        wrappers.get(event)?.delete(listener);
      }
      return child;
    },
    kill: (signal) => child.kill(signal as NodeJS.Signals | undefined),
    pid: child.pid ?? 0,
  };

  return { child, io, command, args };
}

export function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("sidecar did not exit before the timeout"));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}
