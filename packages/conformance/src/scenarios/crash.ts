import assert from "node:assert/strict";
import { EMPTY_CONTENT_HASH, sha256Hex } from "@violette/contracts";
import {
  eventsOfType,
  expectVioletteError,
  externalWrite,
  proposeWrite,
  readAt,
  readProjectFile,
  scenario,
  startRun,
  writeAt,
} from "../kit/helpers.ts";
import { SimulatedCrash } from "../reference/fs-audit.ts";

export const crashBeforeStartedScenario = scenario(
  "crash-before-tool-started",
  "A crash before tool.started leaves no side effect, no unknown outcome, and no blind retry",
  ["REC-7", "TEX-5", "FS-3", "FS-4"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.before_started_persist" });
    const base = "base\n";
    const baseHash = await externalWrite(system, "safe.txt", base);
    await startRun(system);
    const proposal = await proposeWrite(system, "safe.txt", "mutated\n", baseHash);
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const executeCommandId = "66666666-6666-4666-8666-666666666666";

    await assert.rejects(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: executeCommandId,
      }),
      (error: unknown) => error instanceof SimulatedCrash,
    );

    system = await ctx.newSystem();
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.started").length, 0, "no start was durable");
    assert.equal(eventsOfType(events, "tool.outcome_unknown").length, 0);
    assert.equal(eventsOfType(events, "tool.aborted").length, 1);
    const aborted = eventsOfType(events, "tool.aborted")[0];
    assert.equal(aborted?.payload.reason, "crashed_before_start");
    assert.equal(system.toolState(proposal.toolCallId), "aborted");
    assert.equal(system.runState(), "running");
    assert.equal(await readProjectFile(system, "safe.txt"), base);

    const verify = await system.verifyCanon();
    assert.equal(verify.ok, true);

    // Retrying the same execute command does not silently run again.
    await expectVioletteError(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: executeCommandId,
      }),
      "COMMAND_OUTCOME_UNKNOWN",
    );
    await expectVioletteError(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: "77777777-7777-4777-8777-777777777777",
      }),
      "TOOL_ALREADY_FINISHED",
    );
    assert.equal(await readProjectFile(system, "safe.txt"), base);

    await system.dispose();
  },
  { crashInjection: true },
);

export const crashAfterStartedScenario = scenario(
  "crash-after-started-before-mutation",
  "A crash after tool.started but before mutation reconciles as not_applied by hash evidence",
  ["REC-1", "REC-2", "REC-5", "REC-8", "RUN-7"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.after_started_persist" });
    const base = "base\n";
    const baseHash = await externalWrite(system, "doc.txt", base);
    await startRun(system);
    const proposal = await proposeWrite(system, "doc.txt", "planned\n", baseHash);
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    const executeCommandId = "88888888-8888-4888-8888-888888888888";
    await assert.rejects(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: executeCommandId,
      }),
      (error: unknown) => error instanceof SimulatedCrash,
    );

    system = await ctx.newSystem();
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.started").length, 1);
    assert.equal(eventsOfType(events, "tool.finished").length, 0);
    const unknownEvents = eventsOfType(events, "tool.outcome_unknown");
    assert.equal(unknownEvents.length, 1);
    const reconciled = eventsOfType(events, "tool.reconciled");
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0]?.payload.mode, "hash_evidence");
    assert.equal(reconciled[0]?.payload.resolution, "not_applied");
    assert.equal(reconciled[0]?.payload.decidedBy, "runtime");
    assert.equal(reconciled[0]?.payload.decisionId, null);
    assert.equal(unknownEvents[0]?.payload.evidence.observedContentHash, sha256Hex(Buffer.from(base, "utf8")));

    const unknownIndex = events.findIndex((event) => event.type === "tool.outcome_unknown");
    const reconciledIndex = events.findIndex((event) => event.type === "tool.reconciled");
    const blockedIndex = events.findIndex((event) => event.type === "run.blocked");
    const unblockedIndex = events.findIndex((event) => event.type === "run.unblocked");
    assert.ok(unknownIndex >= 0 && reconciledIndex > unknownIndex, "unknown is recorded before reconciliation");
    assert.ok(blockedIndex < reconciledIndex && reconciledIndex < unblockedIndex);

    assert.equal(system.toolState(proposal.toolCallId), "reconciled_not_applied");
    assert.equal(system.runState(), "running");
    assert.equal(await readProjectFile(system, "doc.txt"), base);
    assert.equal(eventsOfType(events, "run.blocked").length, 1);
    assert.equal(eventsOfType(events, "run.unblocked").length, 1);

    // No automatic retry: the same tool call is terminal.
    await expectVioletteError(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }),
      "TOOL_ALREADY_FINISHED",
    );
    assert.equal(await readProjectFile(system, "doc.txt"), base);

    await system.dispose();
  },
  { crashInjection: true },
);

export const crashAfterRenameScenario = scenario(
  "crash-after-rename-before-finished",
  "A crash after the atomic rename reconciles as applied; the file is never rewritten",
  ["REC-1", "REC-2", "REC-9", "FS-5", "FS-7"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.after_rename" });
    const base = "before\n";
    const next = "after\n";
    const baseHash = await externalWrite(system, "doc.txt", base);
    await startRun(system);
    const proposal = await proposeWrite(system, "doc.txt", next, baseHash);
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    await assert.rejects(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      }),
      (error: unknown) => error instanceof SimulatedCrash,
    );

    system = await ctx.newSystem();
    assert.equal(await readProjectFile(system, "doc.txt"), next, "rename survived the crash");
    const events = await system.events();
    assert.equal(eventsOfType(events, "tool.finished").length, 0);
    assert.equal(eventsOfType(events, "tool.started").length, 1);
    const unknown = eventsOfType(events, "tool.outcome_unknown");
    const reconciled = eventsOfType(events, "tool.reconciled");
    assert.equal(unknown.length, 1);
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0]?.payload.mode, "hash_evidence");
    assert.equal(reconciled[0]?.payload.resolution, "applied");
    assert.equal(
      reconciled[0]?.payload.evidence.observedContentHash,
      sha256Hex(Buffer.from(next, "utf8")),
    );
    assert.equal(system.toolState(proposal.toolCallId), "reconciled_applied");
    assert.equal(system.runState(), "running");
    assert.equal(eventsOfType(events, "run.blocked").length, 1);
    assert.equal(eventsOfType(events, "run.unblocked").length, 1);

    // Reconciliation did not re-run the mutation.
    const after = await readProjectFile(system, "doc.txt");
    assert.equal(after, next);
    await expectVioletteError(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      }),
      "TOOL_ALREADY_FINISHED",
    );
    await system.dispose();
  },
  { crashInjection: true },
);

export const ambiguousOutcomeScenario = scenario(
  "ambiguous-outcome-requires-user-decision",
  "Ambiguous hash evidence stays unknown and only an explicit user decision resolves it",
  ["REC-3", "REC-4", "REC-6"],
  async (ctx) => {
    let system = await ctx.newSystem({ crashAt: "tool.after_rename" });
    const baseHash = await externalWrite(system, "doc.txt", "base\n");
    await startRun(system);
    const proposal = await proposeWrite(system, "doc.txt", "planned\n", baseHash);
    await system.decide({
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      decision: "approve",
    });
    await assert.rejects(
      system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        commandId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      }),
      (error: unknown) => error instanceof SimulatedCrash,
    );

    await externalWrite(system, "doc.txt", "third party\n");
    system = await ctx.newSystem({ reconcilePolicy: "always_ask" });
    assert.equal(system.runState(), "blocked");
    assert.equal(system.toolState(proposal.toolCallId), "outcome_unknown");
    let events = await system.events();
    assert.equal(eventsOfType(events, "tool.reconciled").length, 0, "no automatic decision");

    await system.reconcile({
      toolCallId: proposal.toolCallId,
      resolution: "applied",
      decisionId: "operator-7",
      note: "confirmed by the user",
    });
    assert.equal(system.toolState(proposal.toolCallId), "reconciled_applied");
    assert.equal(system.runState(), "running");
    events = await system.events();
    const reconciled = eventsOfType(events, "tool.reconciled");
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0]?.payload.mode, "user_decision");
    assert.equal(reconciled[0]?.payload.decisionId, "operator-7");
    await system.dispose();
  },
  { crashInjection: true },
);

export const fileDurabilityOrderScenario = scenario(
  "file-mutation-durability-order",
  "Pre-image, tool.started, temp fsync, revalidation, rename, directory sync, and tool.finished occur in protocol order",
  ["FS-1", "FS-2", "FS-3", "FS-4", "FS-5", "FS-6", "FS-7", "TEX-9", "TEX-10", "SEC-7"],
  async (ctx) => {
    const system = await ctx.newSystem();
    try {
      const baseHash = await externalWrite(system, "doc.txt", "old line\n");
      await startRun(system);
      const proposal = await proposeWrite(system, "doc.txt", "new line\n", baseHash);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      const result = await system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
      });
      assert.equal(result.status, "succeeded");

      const audit = system.hooks.fsAudit?.() ?? [];
      assert.ok(audit.length > 0, "reference target must expose the fs audit");
      const first = (op: string, detail: string | null = null): number =>
        audit.findIndex((entry) => entry.op === op && (detail === null || entry.detail === detail));

      const started = first("log.append", "tool.started");
      const finished = first("log.append", "tool.finished");
      assert.ok(started >= 0, "tool.started was persisted");
      assert.ok(finished > started, "tool.finished is durable after tool.started");

      const preImageFsync = audit
        .slice(0, started)
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => entry.op === "blob.fsync_temp")
        .at(-1);
      assert.ok(preImageFsync !== undefined, "pre-image blob was fsynced before tool.started");

      const tempWrite = first("temp.write");
      const tempFsync = first("temp.fsync");
      const revalidate = first("target.revalidate");
      const renameIndex = first("target.rename");
      const dirSync = first("target.fsync_dir");
      const readBack = first("target.read_back");

      const startedFsync = audit.findIndex(
        (entry, index) =>
          index > started &&
          entry.op === "log.fsync" &&
          entry.detail?.startsWith("tool.started@") === true,
      );
      assert.ok(
        startedFsync > started && startedFsync < tempWrite,
        "tool.started must be fsynced before any mutation attempt",
      );

      assert.ok(tempWrite > started, "temp write after durable start");
      assert.ok(tempFsync > tempWrite, "temp fsync after temp write");
      assert.ok(revalidate > tempFsync, "revalidation after temp fsync");
      assert.ok(renameIndex > revalidate, "rename after revalidation");
      assert.ok(dirSync > renameIndex, "directory durability after rename");
      assert.ok(readBack > dirSync, "post-content verification after directory sync");
      assert.ok(finished > readBack, "tool.finished after verification");

      const tempEntry = audit[tempWrite];
      const renameEntry = audit[renameIndex];
      assert.ok(tempEntry !== undefined && renameEntry !== undefined);
      const { dirname } = await import("node:path");
      assert.equal(
        dirname(tempEntry.path),
        dirname(renameEntry.path),
        "temp file must be in the target's directory (same volume)",
      );

      const finishedEvent = eventsOfType(await system.events(), "tool.finished")[0];
      assert.ok(finishedEvent !== undefined);
      const directorySyncMode = audit[dirSync]?.detail;
      assert.equal(finishedEvent.payload.directorySync, directorySyncMode);
      assert.equal(finishedEvent.payload.verification, "content_hash");
      assert.equal(await readProjectFile(system, "doc.txt"), "new line\n");

      // Canon carries hashes and metadata, never file contents. Diffs and
      // pre/post images live in the blob store and are referenced by hash.
      const canonText = JSON.stringify(await system.events());
      assert.equal(canonText.includes("old line"), false);
      assert.equal(canonText.includes("new line"), false);
    } finally {
      await system.dispose();
    }
  },
  { fsAudit: true },
);

export const symlinkAndStaleBaseScenario = scenario(
  "symlink-escape-and-stale-base-rejection",
  "Symlink/junction escape and traversal are rejected; stale bases never mutate",
  ["SEC-5", "TEX-6", "TEX-7", "TEX-8"],
  async (ctx) => {
    const { mkdir, symlink } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const projectRoot = join(ctx.dir, "project");
    const outsideRoot = join(ctx.dir, "outside");
    await mkdir(projectRoot, { recursive: true });
    await mkdir(outsideRoot, { recursive: true });
    await writeAt(outsideRoot, "secret.txt", "outside\n");

    const system = await ctx.target.create({ dir: projectRoot });
    try {
      const escapePath = join(projectRoot, "escape");
      try {
        await symlink(outsideRoot, escapePath, process.platform === "win32" ? "junction" : "dir");
      } catch (error) {
        throw new Error(
          `environment cannot create a directory symlink/junction: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      await startRun(system);
      const outsideHash = sha256Hex(Buffer.from("outside\n", "utf8"));
      const proposal = await proposeWrite(system, "escape/secret.txt", "hacked\n", outsideHash);
      await system.decide({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
        decision: "approve",
      });
      const escaped = await system.execute({
        toolCallId: proposal.toolCallId,
        proposalHash: proposal.proposalHash,
      });
      assert.equal(escaped.status, "failed");
      assert.equal(escaped.error?.code, "PATH_ESCAPE");
      assert.equal(await readAt(outsideRoot, "secret.txt"), "outside\n");

      await expectVioletteError(
        system.propose({
          toolName: "write",
          args: { path: "../escaped.txt", content: "x", baseContentHash: EMPTY_CONTENT_HASH },
        }),
        "PATH_ESCAPE",
      );

      const baseHash = await externalWrite(system, "stale.txt", "base\n");
      const stale = await proposeWrite(system, "stale.txt", "replacement\n", baseHash);
      await externalWrite(system, "stale.txt", "changed externally\n");
      await system.decide({
        toolCallId: stale.toolCallId,
        proposalHash: stale.proposalHash,
        decision: "approve",
      });
      const staleResult = await system.execute({
        toolCallId: stale.toolCallId,
        proposalHash: stale.proposalHash,
      });
      assert.equal(staleResult.status, "failed");
      assert.equal(staleResult.error?.code, "STALE_BASE");
      assert.equal(await readProjectFile(system, "stale.txt"), "changed externally\n");
      const starts = eventsOfType(await system.events(), "tool.started");
      assert.equal(
        starts.filter((event) => event.payload.toolCallId === stale.toolCallId).length,
        0,
        "stale base must fail before tool.started",
      );
    } finally {
      await system.dispose();
    }
  },
  { fsAudit: true },
);
