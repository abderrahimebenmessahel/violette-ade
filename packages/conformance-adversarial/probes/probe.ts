/**
 * Exploratory probe (not part of the test suite). Prints what the shipped
 * reference fakes actually do for adversarial sequences.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { referenceTarget, ReferenceSystem } from "@violette/conformance";
import {
  EMPTY_CONTENT_HASH,
  sha256Hex,
  type ProviderFrame,
  type ProviderPort,
  type ProviderRequest,
} from "@violette/contracts";
import { randomUUID } from "node:crypto";

const target = referenceTarget;
let base: string;

async function fresh(name: string) {
  const dir = join(base, name);
  const system = await target.create({ dir });
  return { dir, system };
}

async function start(system: any) {
  return system.startTask({ objective: "probe", message: "hi" });
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error: any) {
    console.log(`${name} UNCAUGHT:`, error?.code ?? "", error?.message ?? String(error));
  }
}

async function main() {
  base = await mkdtemp(join(tmpdir(), "violette-probe-"));

  await step("1", async () => {
    const { system } = await fresh("double-approve");
    await start(system);
    const p = await system.propose({
      toolName: "write",
      args: { path: "a.txt", content: "x\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    const both = await Promise.allSettled([
      system.decide({ toolCallId: p.toolCallId, proposalHash: p.proposalHash, decision: "approve" }),
      system.decide({ toolCallId: p.toolCallId, proposalHash: p.proposalHash, decision: "approve" }),
    ]);
    const approvals = (await system.events()).filter((e: any) => e.type === "tool.approved").length;
    console.log("1 double-approve:", both.map((r) => r.status), "approvals=", approvals, "state=", system.toolState(p.toolCallId));
    await system.dispose();
    const reopen = await target.create({ dir: system.root }).then(() => "REOPENED", (e: any) => `REOPEN_FAILED:${e.code}`);
    console.log("1 reopen:", reopen);
  });

  await step("2", async () => {
    const { system } = await fresh("double-cancel");
    await start(system);
    const p = await system.propose({
      toolName: "write",
      args: { path: "b.txt", content: "x\n", baseContentHash: EMPTY_CONTENT_HASH },
    });
    await system.decide({ toolCallId: p.toolCallId, proposalHash: p.proposalHash, decision: "approve" });
    const both = await Promise.allSettled([system.cancel({ reason: "one" }), system.cancel({ reason: "two" })]);
    const ev = await system.events();
    console.log(
      "2 double-cancel:",
      both.map((r) => r.status),
      "tool.cancelled=", ev.filter((e: any) => e.type === "tool.cancelled").length,
      "run.cancelled=", ev.filter((e: any) => e.type === "run.cancelled").length,
      "state=", system.runState(),
    );
    await system.dispose();
    const reopen = await target.create({ dir: system.root }).then(() => "REOPENED", (e: any) => `REOPEN_FAILED:${e.code}`);
    console.log("2 reopen:", reopen);
  });

  await step("3", async () => {
    const { system } = await fresh("cancel-after-complete");
    await start(system);
    let releaseCompleted!: () => void;
    const completed = new Promise<void>((resolve) => { releaseCompleted = resolve; });
    const provider: ProviderPort & { providerId: string; model: string } = {
      providerId: "gate",
      model: "gate-model",
      async *stream(): AsyncIterable<ProviderFrame> {
        const text = "z".repeat(60_000);
        yield { type: "delta", text };
        releaseCompleted();
        yield { type: "completed", message: text, frameCount: 1 };
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      },
    };
    const turnPromise = system.startTurn(provider);
    await completed;
    try {
      const cancelResult = await system.cancel({ reason: "race" });
      console.log("3 cancel stage:", cancelResult.stage);
    } catch (e: any) {
      console.log("3 cancel threw:", e.code, e.message);
    }
    const turn = await turnPromise.catch((e: any) => ({ aborted: "threw:" + e.code } as any));
    console.log(
      "3 cancel-after-complete: aborted=", turn.aborted,
      "runState=", system.runState(),
      "cancelledEvents=", (await system.events()).filter((e: any) => e.type === "run.cancelled").length,
      "cancelRequested=", (await system.events()).filter((e: any) => e.type === "run.cancel_requested").length,
    );
    await system.dispose();
  });

  await step("4", async () => {
    const { system } = await fresh("second-run");
    await start(system);
    await system.completeRun();
    let error = "none";
    try {
      await start(system);
    } catch (e: any) {
      error = `${e.code}:${e.message}`;
    }
    console.log("4 second run after completed:", error, "runState=", system.runState());
    await system.dispose();
    const reopen = await target.create({ dir: system.root }).then(() => "REOPENED", (e: any) => `REOPEN_FAILED:${e.code}`);
    console.log("4 reopen:", reopen);
  });

  await step("5", async () => {
    const { mkdir, symlink } = await import("node:fs/promises");
    const dir = join(base, "junction");
    await mkdir(join(dir, "sub"), { recursive: true });
    await writeFile(join(dir, "sub", "file.txt"), "inside\n");
    await symlink(join(dir, "sub"), join(dir, "link"), "junction");
    const system = await target.create({ dir });
    await start(system);
    let outcome = "none";
    try {
      const p = await system.propose({
        toolName: "write",
        args: { path: "link/file.txt", content: "hacked\n", baseContentHash: sha256Hex(Buffer.from("inside\n")) },
      });
      await system.decide({ toolCallId: p.toolCallId, proposalHash: p.proposalHash, decision: "approve" });
      const result = await system.execute({ toolCallId: p.toolCallId, proposalHash: p.proposalHash });
      outcome = `${result.status}:${result.error?.code ?? ""}`;
    } catch (e: any) {
      outcome = `throw:${e.code}`;
    }
    console.log("5 internal junction write:", outcome, "file=", JSON.stringify(await readFile(join(dir, "sub", "file.txt"), "utf8")));
    await system.dispose();
  });

  await step("6", async () => {
    const dir = join(base, "compile-pure");
    const system = new ReferenceSystem({ dir, projectId: "p", taskId: "t" });
    let result = "unexpected";
    try {
      await system.compile({
        compileId: randomUUID(),
        userMessage: "x",
        budget: { maxPromptBytes: 1024, maxEstimatedTokens: null },
        selection: { mode: "provided", rowIndices: [], sessionSummary: null, selectionHash: null },
      });
      result = "ok";
    } catch (e: any) {
      result = `throw:${e.code}`;
    }
    const afterInit = (await system.events()).length;
    await system.startTask({ objective: "o", message: "m" });
    const a = await system.compile({
      compileId: randomUUID(),
      userMessage: "x",
      budget: { maxPromptBytes: 4096, maxEstimatedTokens: null },
      selection: { mode: "provided", rowIndices: [], sessionSummary: null, selectionHash: null },
    });
    const b = await system.compile({
      compileId: randomUUID(),
      userMessage: "x",
      budget: { maxPromptBytes: 4096, maxEstimatedTokens: null },
      selection: { mode: "provided", rowIndices: [], sessionSummary: null, selectionHash: null },
    });
    console.log("6 compile purity:", result, "eventsAfterInit=", afterInit, "generated compileIds differ=", a.provenance.compileId !== b.provenance.compileId);
    await system.dispose();
  });

  await step("7", async () => {
    const { system } = await fresh("torn-append");
    await start(system);
    await system.hooks.appendCanonBytes?.('{"canonVersion":"1.0.0","branchId":"main","rowIndex":99');
    await system.dispose();
    const reopen = await target.create({ dir: system.root }).then(() => "REOPENED", (e: any) => `REOPEN_FAILED:${e.code}`);
    console.log("7 torn append:", reopen);
  });

  await rm(base, { recursive: true, force: true }).catch(() => undefined);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
