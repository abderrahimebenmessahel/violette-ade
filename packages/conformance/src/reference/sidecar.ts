/**
 * Child-process sidecar entry for the conformance harness.
 *
 * The runtime is created from explicit command-line arguments. It reads no
 * environment variables and opens no network socket; its only I/O is the
 * JSON-RPC command/event stream on stdio.
 */
import { ReferenceSystem } from "./system.ts";
import { VioletteRpcServer } from "./rpc-server.ts";
import { isVioletteError } from "@violette/contracts";

interface Args {
  dir: string;
  projectId: string;
  taskId: string;
  branchId?: string;
  repairDecision?: string;
  unlockDecision?: string;
  sizeWarningBytes?: number;
}

function parseArgs(argv: readonly string[]): Args {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === undefined || !flag.startsWith("--")) continue;
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    values.set(flag.slice(2), value);
    index += 1;
  }
  const dir = values.get("dir");
  const projectId = values.get("project");
  const taskId = values.get("task");
  if (dir === undefined || projectId === undefined || taskId === undefined) {
    throw new Error("usage: sidecar.ts --dir <path> --project <id> --task <id>");
  }
  const sizeWarning = values.get("size-warning-bytes");
  return {
    dir,
    projectId,
    taskId,
    ...(values.get("branch") === undefined ? {} : { branchId: values.get("branch") as string }),
    ...(values.get("repair-decision") === undefined
      ? {}
      : { repairDecision: values.get("repair-decision") as string }),
    ...(values.get("unlock-decision") === undefined
      ? {}
      : { unlockDecision: values.get("unlock-decision") as string }),
    ...(sizeWarning === undefined ? {} : { sizeWarningBytes: Number(sizeWarning) }),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const system = new ReferenceSystem({
    dir: args.dir,
    projectId: args.projectId,
    taskId: args.taskId,
    ...(args.branchId === undefined ? {} : { branchId: args.branchId }),
    ...(args.repairDecision === undefined
      ? {}
      : { repair: { decisionId: args.repairDecision, confirmed: true } }),
    ...(args.unlockDecision === undefined
      ? {}
      : { leaseOverride: { decisionId: args.unlockDecision, confirmed: true } }),
    ...(args.sizeWarningBytes === undefined
      ? {}
      : { sizeWarningBytes: args.sizeWarningBytes }),
  });
  await system.init();
  const server = new VioletteRpcServer(system, process.stdin, process.stdout);
  await server.start();
  await server.stopped;
  await system.dispose();
  // The stdin listener keeps the loop alive; the sidecar exits when shutdown
  // has drained, so the parent sees a prompt, clean process exit.
  process.exit(0);
}

main().catch((error: unknown) => {
  const payload = isVioletteError(error)
    ? { error: { code: error.code, message: error.message, retryable: error.retryable } }
    : { error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) } };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = 1;
});
