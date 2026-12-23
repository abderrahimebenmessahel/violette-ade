/**
 * MT-01..MT-10: multi-task isolation, sequencing, supervision, recovery and
 * restore cases. Every case drives the real TaskSupervisor with real A3
 * sidecars and the real A1-A4 composition (designated deterministic provider
 * for scripted turns); no in-process RuntimeCore substitute is used.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { CaseNotApplicable, type VerificationCase } from "@violette/verification";
import {
  E2E_INITIAL_CONTENT,
  E2E_TARGET_PATH,
  E2E_UPDATED_CONTENT,
  assertCanonValid,
  assertEventsScoped,
  assertSeqContiguous,
  completeDeterministicRun,
  countLiveSidecars,
  createShortGitFixture,
  describeEvents,
  expectLeaseRefusal,
  expectTaskError,
  git,
  hostModules,
  hostResourcePaths,
  isNestedPath,
  isProcessAlive,
  leasePid,
  sleep,
  snapshotOf,
  startSupervisor,
  waitFor,
  waitForEvent,
  waitForEventCount,
  waitForPendingApproval,
  waitForRunPhase,
  type GitFixture,
} from "../support/multitask.js";

const REQUIREMENT = "MT-01..MT-10 — multi-task isolation, sequencing, supervision and recovery";

function requireReal(ctx: Parameters<VerificationCase["run"]>[0], id: string): void {
  if (ctx.mode !== "real") {
    throw new CaseNotApplicable(`${id} requires the real A1-A4 composition and real A3 sidecars`);
  }
}

async function cleanupSupervisor(sup: any): Promise<void> {
  if (sup !== null && sup !== undefined) {
    await sup.stopAll().catch(() => undefined);
  }
}

function withDeterministicFixture(
  ctx: Parameters<VerificationCase["run"]>[0],
  name: string,
): GitFixture {
  return createShortGitFixture(name, {
    "README.md": "initial\n",
    [E2E_TARGET_PATH]: E2E_INITIAL_CONTENT,
  });
}

export const multitaskFoundationCases: VerificationCase[] = [
  {
    id: "MT-01",
    title: "Task creation and per-task layout (distinct worktrees, Canon, blobs, branch id = taskId)",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-01");
      const fixture = withDeterministicFixture(ctx, "mt01");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot);
        const a = await sup.createTask({ title: "ALPHA task" });
        const b = await sup.createTask({ title: "BETA task" });
        const ra = a.record;
        const rb = b.record;

        for (const record of [ra, rb]) {
          assert.match(record.taskId, /^task-[0-9a-f]{16}$/);
          assert.equal(record.branchName, `violette/${record.taskId}`);
          assert.equal(record.canonBranchId, record.taskId, "canon branch id equals taskId");
          assert.equal(record.baseCommit, fixture.baseCommit, "baseCommit is project base HEAD");
          assert.equal(record.state, "active");
          assert.equal(record.archivedAt, null);
          assert.ok(path.isAbsolute(record.storageDir), "storageDir absolute");
          assert.ok(path.isAbsolute(record.worktreePath), "worktreePath absolute");
          assert.equal(record.worktreePath, path.join(record.storageDir, "worktree"));
          assert.equal(isNestedPath(record.storageDir, fixture.root), false, "storage outside project root");
          assert.equal(isNestedPath(record.worktreePath, fixture.root), false, "worktree outside project root");
          assert.ok(fs.statSync(record.worktreePath).isDirectory());
          assert.ok(fs.statSync(path.join(record.storageDir, "canon")).isDirectory());
          assert.ok(fs.statSync(path.join(record.storageDir, "blobs")).isDirectory());
          const paths = sup.layout.pathsFor(record);
          assert.equal(paths.storageRoot, record.storageDir);
          assert.equal(paths.canonDir, path.join(record.storageDir, "canon"));
          assert.equal(paths.blobDir, path.join(record.storageDir, "blobs"));
          assert.equal(paths.worktreePath, record.worktreePath);
          assert.equal(
            paths.canonPath,
            path.join(record.storageDir, "canon", `${encodeURIComponent(record.canonBranchId)}.branch`),
          );
          assert.equal(git(record.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]), record.branchName);
          assert.equal(git(record.worktreePath, ["rev-parse", "HEAD"]), fixture.baseCommit);
          assert.equal(git(record.worktreePath, ["status", "--porcelain"]), "", "new worktree is clean");
        }
        assert.notEqual(ra.taskId, rb.taskId);
        assert.notEqual(ra.branchName, rb.branchName);
        assert.notEqual(ra.storageDir, rb.storageDir);
        assert.notEqual(ra.worktreePath, rb.worktreePath);
        assert.notEqual(
          path.join(ra.storageDir, "canon"),
          path.join(rb.storageDir, "canon"),
          "Canon directories are distinct per task",
        );
        assert.notEqual(
          path.join(ra.storageDir, "blobs"),
          path.join(rb.storageDir, "blobs"),
          "blob directories are distinct per task",
        );
        // Titles never leak into paths or Git refs.
        assert.equal(ra.branchName.includes("ALPHA"), false);
        assert.equal(ra.worktreePath.includes("ALPHA"), false);

        const listed = await sup.listTasks();
        assert.equal(listed.length, 2);
        assert.deepEqual(
          new Set(listed.map((view: any) => view.record.taskId)),
          new Set([ra.taskId, rb.taskId]),
        );
        const registryPath = path.join(sup.layout.projectStorageRoot, "tasks.json");
        const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
        assert.equal(registry.schemaVersion, 1);
        assert.equal(registry.tasks.length, 2);
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-02",
    title: "Independent branch-local seq and Canon files for concurrent task writes",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-02");
      const fixture = withDeterministicFixture(ctx, "mt02");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot);
        const a = await sup.createTask({ title: "Concurrent A" });
        const b = await sup.createTask({ title: "Concurrent B" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        assert.equal((await sup.activate(idB, "focus")).state, "live");

        const streamA: any[] = [];
        const streamB: any[] = [];
        const subA = await sup.subscribeTask(idA, -1, {
          onEvent: (event: any) => streamA.push(event),
          onStream: () => undefined,
          onConnection: () => undefined,
        });
        const subB = await sup.subscribeTask(idB, -1, {
          onEvent: (event: any) => streamB.push(event),
          onStream: () => undefined,
          onConnection: () => undefined,
        });

        const startA = await sup.startRun(idA, "Update A", "Update review-target.txt");
        const startB = await sup.startRun(idB, "Update B", "Update review-target.txt");
        assert.equal(startA.ok, true, JSON.stringify(startA));
        assert.equal(startB.ok, true, JSON.stringify(startB));
        const runA = String(startA.result?.runId ?? "");
        const runB = String(startB.result?.runId ?? "");
        assert.ok(runA.length > 0 && runB.length > 0);
        assert.notEqual(runA, runB, "each task has its own run id");

        // Both runs are active concurrently and independent.
        const [approvalA, approvalB] = await Promise.all([
          waitForPendingApproval(sup, idA),
          waitForPendingApproval(sup, idB),
        ]);
        assert.equal((await sup.getTaskSnapshot(idA)).currentRun.phase !== undefined, true);
        assert.equal((await sup.getTaskSnapshot(idB)).currentRun.phase !== undefined, true);

        for (const [taskId, approval] of [
          [idA, approvalA],
          [idB, approvalB],
        ] as const) {
          const decided = await sup.decideTool(
            taskId,
            {
              taskId,
              toolCallId: approval.toolCallId,
              proposalHash: approval.proposalHash,
              baseContentHash: approval.baseContentHash ?? null,
              decision: "approve",
              reason: null,
            },
            { executeAfterApproval: false },
          );
          assert.equal(decided.ok, true, JSON.stringify(decided));
          const executed = await sup.executeTool(taskId, approval.toolCallId, approval.proposalHash);
          assert.equal(executed.ok, true, JSON.stringify(executed));
        }
        await waitForEvent(sup, idA, (event: any) => event.type === "run.completed" && event.runId === runA);
        await waitForEvent(sup, idB, (event: any) => event.type === "run.completed" && event.runId === runB);

        assert.equal(fs.readFileSync(path.join(a.record.worktreePath, E2E_TARGET_PATH), "utf8"), E2E_UPDATED_CONTENT);
        assert.equal(fs.readFileSync(path.join(b.record.worktreePath, E2E_TARGET_PATH), "utf8"), E2E_UPDATED_CONTENT);

        const snapA = snapshotOf(sup, idA);
        const snapB = snapshotOf(sup, idB);
        for (const [label, snapshot, taskId] of [
          ["A", snapA, idA],
          ["B", snapB, idB],
        ] as const) {
          assertSeqContiguous(snapshot.events, label);
          assertEventsScoped(snapshot.events, taskId, label);
          assert.equal(snapshot.events[0]?.seq, 0, `${label} branch starts at seq 0`);
          assert.equal(
            snapshot.events.some((event: any) => event.type === "run.failed"),
            false,
            `${label} completed without failure`,
          );
          assert.equal(
            snapshot.events.filter((event: any) => event.type === "run.started").length,
            1,
            `${label} has exactly one run.started`,
          );
        }
        const idsA = new Set(snapA.events.map((event: any) => event.eventId));
        const idsB = new Set(snapB.events.map((event: any) => event.eventId));
        for (const id of idsA) assert.equal(idsB.has(id), false, "event ids never overlap across tasks");
        assert.equal(
          snapA.events.some((event: any) => event.runId === runB),
          false,
          "A's Canon contains no B run events",
        );
        assert.equal(
          snapB.events.some((event: any) => event.runId === runA),
          false,
          "B's Canon contains no A run events",
        );

        // Per-task subscriptions receive exactly that task's branch-local stream.
        assertSeqContiguous(streamA, "subscription A");
        assertSeqContiguous(streamB, "subscription B");
        assertEventsScoped(streamA, idA, "subscription A");
        assertEventsScoped(streamB, idB, "subscription B");
        assert.equal(streamA.length, snapA.events.length, "A subscription saw all A events exactly once");
        assert.equal(streamB.length, snapB.events.length, "B subscription saw all B events exactly once");
        assert.equal(
          streamA.some((event: any) => event.runId === runB),
          false,
          "B events never appear in A's subscribeTask",
        );
        assert.equal(
          streamB.some((event: any) => event.runId === runA),
          false,
          "A events never appear in B's subscribeTask",
        );
        await subA.unsubscribe();
        await subB.unsubscribe();

        // Separate Canon files under separate task Canon directories.
        const pathsA = sup.layout.pathsFor(a.record);
        const pathsB = sup.layout.pathsFor(b.record);
        assert.notEqual(pathsA.canonDir, pathsB.canonDir);
        const scanA = assertCanonValid(pathsA.canonPath, idA);
        const scanB = assertCanonValid(pathsB.canonPath, idB);
        assert.equal(fs.readFileSync(pathsA.canonPath, "utf8").includes(idB), false);
        assert.equal(fs.readFileSync(pathsB.canonPath, "utf8").includes(idA), false);
        assert.equal(scanA.rows.length, snapA.events.length);
        assert.equal(scanB.rows.length, snapB.events.length);
        assert.ok(scanA.rows.some((row: any) => row.envelope.type === "run.completed"));
        assert.ok(scanB.rows.some((row: any) => row.envelope.type === "run.completed"));
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-03",
    title: "Agent tool confinement across task worktrees, Canon, blobs and symlink escapes",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "A4", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-03");
      const fixture = withDeterministicFixture(ctx, "mt03");
      let sup: any = null;
      let hostA: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot, { provider: null });
        const a = await sup.createTask({ title: "Confinement A" });
        const b = await sup.createTask({ title: "Confinement B" });
        const pathsA = sup.layout.pathsFor(a.record);
        const pathsB = sup.layout.pathsFor(b.record);
        const bPrivateLine = "B-PRIVATE-7f3c-SECRET";
        const bMarkerContent = `B-ONLY-CONTENT\n${bPrivateLine}\n`;
        fs.writeFileSync(path.join(b.record.worktreePath, "B-ONLY.txt"), bMarkerContent, "utf8");
        const bMarkerBefore = fs.readFileSync(path.join(b.record.worktreePath, "B-ONLY.txt"), "utf8");
        const bCanonBefore = fs.existsSync(pathsB.canonPath)
          ? fs.readFileSync(pathsB.canonPath)
          : null;
        const blobFilesBefore = fs.existsSync(pathsA.blobDir) ? fs.readdirSync(pathsA.blobDir).sort() : [];
        const canonBefore = fs.existsSync(pathsA.canonPath) ? fs.readFileSync(pathsA.canonPath) : null;

        const modules = hostModules(ctx.workspaceRoot);
        const resources = hostResourcePaths(ctx.workspaceRoot);
        hostA = modules.runtimeHost.createTaskRuntimeHost({
          projectId: fixture.projectId,
          task: a.record,
          paths: pathsA,
          stateDir: fixture.stateDir,
          sidecarPath: resources.sidecarPath,
          compositionPath: resources.compositionPath,
        });
        await hostA.start();
        const started = await hostA.command(
          "command.task.start",
          { objective: "confinement probes", message: "confinement probes" },
          null,
        );
        assert.equal(started.ok, true, JSON.stringify(started));
        const runId = String(started.result?.runId ?? "");
        assert.ok(runId.length > 0);

        // A link inside A's worktree that resolves outside it (into B's worktree).
        const linkPath = path.join(a.record.worktreePath, "escape-link");
        let linkCreated = false;
        try {
          fs.symlinkSync(b.record.worktreePath, linkPath, "junction");
          linkCreated = true;
        } catch {
          linkCreated = false;
        }
        let fileLink = path.join(a.record.worktreePath, "escape-file-link");
        let fileLinkCreated = false;
        try {
          fs.symlinkSync(path.join(b.record.worktreePath, "B-ONLY.txt"), fileLink, "file");
          fileLinkCreated = true;
        } catch {
          fileLinkCreated = false;
        }

        const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
        const bMarkerHash = sha256(bMarkerBefore);
        const relativeEscape = path.relative(a.record.worktreePath, path.join(b.record.worktreePath, "escaped.txt"));
        const escapeViaLink = `${path.basename(linkPath)}/B-ONLY.txt`;
        const attempts: Array<{
          label: string;
          toolName: "read" | "write" | "edit";
          args: Record<string, unknown>;
        }> = [
          {
            label: "write to B worktree via relative traversal",
            toolName: "write",
            args: { path: relativeEscape, content: "escaped\n", baseContentHash: "a".repeat(64) },
          },
          {
            label: "read from B worktree via relative traversal",
            toolName: "read",
            args: { path: relativeEscape },
          },
          {
            label: "write to absolute B path",
            toolName: "write",
            args: {
              path: path.join(b.record.worktreePath, "absolute-escape.txt"),
              content: "escaped\n",
              baseContentHash: "a".repeat(64),
            },
          },
          {
            label: "edit outside task via relative traversal",
            toolName: "edit",
            args: { path: relativeEscape, oldText: "a", newText: "b", baseContentHash: "a".repeat(64) },
          },
          {
            label: "write to own Canon dir via traversal",
            toolName: "write",
            args: {
              path: "../canon/escape.txt",
              content: "escaped\n",
              baseContentHash: "a".repeat(64),
            },
          },
          {
            label: "write to own blob dir via traversal",
            toolName: "write",
            args: {
              path: "../blobs/escape.txt",
              content: "escaped\n",
              baseContentHash: "a".repeat(64),
            },
          },
        ];
        if (linkCreated) {
          attempts.push(
            {
              label: "read through symlink/junction into B worktree",
              toolName: "read",
              args: { path: escapeViaLink },
            },
            {
              label: "write through symlink/junction into B worktree",
              toolName: "write",
              args: {
                path: escapeViaLink,
                content: "ESCAPED-CONTENT\n",
                baseContentHash: bMarkerHash,
              },
            },
            {
              label: "edit through symlink/junction into B worktree",
              toolName: "edit",
              args: {
                path: escapeViaLink,
                oldText: "B-ONLY-CONTENT",
                newText: "ESCAPED-CONTENT",
                baseContentHash: bMarkerHash,
              },
            },
          );
        }
        if (fileLinkCreated) {
          attempts.push({
            label: "read through file symlink into B worktree",
            toolName: "read",
            args: { path: path.basename(fileLink) },
          });
        }

        const pathErrorCodes = new Set(["PATH_ESCAPE", "PATH_HARD_LINK", "INVALID_PARAMS"]);
        let traversalBlobsUnchanged = true;
        let sawAcceptedProposal = false;
        for (const attempt of attempts) {
          const outcome = await hostA.command(
            "command.tool.propose",
            { toolName: attempt.toolName, arguments: attempt.args },
            runId,
          );
          if (!outcome.ok) {
            assert.ok(
              pathErrorCodes.has(outcome.error?.code),
              `${attempt.label}: unexpected proposal error ${JSON.stringify(outcome.error)}`,
            );
            const blobsNow = fs.existsSync(pathsA.blobDir) ? fs.readdirSync(pathsA.blobDir).sort() : [];
            assert.deepEqual(blobsNow, blobFilesBefore, "rejected traversal proposals create no blobs");
            continue;
          }
          sawAcceptedProposal = true;
          // Symlink/junction targets are accepted at proposal time and rejected
          // by PathGuard immediately before execution; nothing may be read or
          // written and the tool outcome must be a typed path failure.
          const toolCallId = String(outcome.result?.toolCallId ?? "");
          const proposalHash = String(outcome.result?.proposalHash ?? "");
          assert.ok(toolCallId.length > 0 && proposalHash.length > 0);
          if (attempt.toolName !== "read") {
            const decision = await hostA.command(
              "command.tool.decide",
              {
                toolCallId,
                proposalHash,
                decision: "approve",
                approvalId: null,
                reason: null,
              },
              runId,
            );
            assert.equal(decision.ok, true, `${attempt.label}: decide failed ${JSON.stringify(decision)}`);
          }
          const executed = await hostA.command(
            "command.tool.execute",
            { toolCallId, proposalHash },
            runId,
          );
          const status = executed.ok ? executed.result?.status : null;
          const errorCode = executed.ok ? executed.result?.error?.code : executed.error?.code;
          assert.equal(
            status,
            "failed",
            `${attempt.label}: escape execution was not rejected: ${JSON.stringify(executed)}`,
          );
          assert.ok(
            errorCode === "PATH_ESCAPE" || errorCode === "PATH_HARD_LINK",
            `${attempt.label}: unexpected execution error ${JSON.stringify(errorCode)}`,
          );
        }

        // Nothing outside A's worktree changed; no escape artifact exists.
        assert.equal(fs.readFileSync(path.join(b.record.worktreePath, "B-ONLY.txt"), "utf8"), bMarkerBefore);
        assert.equal(fs.existsSync(path.join(b.record.worktreePath, "escaped.txt")), false);
        assert.equal(fs.existsSync(path.join(b.record.worktreePath, "absolute-escape.txt")), false);
        assert.equal(fs.existsSync(path.join(pathsA.canonDir, "escape.txt")), false);
        assert.equal(fs.existsSync(path.join(pathsA.blobDir, "escape.txt")), false);
        // Accepted symlink proposals may store the proposal metadata blob (the
        // frozen proposalRef blob), but no blob may carry B's file content.
        const blobFilesAfter = fs.existsSync(pathsA.blobDir) ? fs.readdirSync(pathsA.blobDir).sort() : [];
        if (!sawAcceptedProposal) {
          assert.deepEqual(blobFilesAfter, blobFilesBefore, "rejected proposals create no blobs");
        }
        for (const blob of blobFilesAfter) {
          const content = fs.readFileSync(path.join(pathsA.blobDir, blob), "utf8");
          assert.equal(
            content.includes(bPrivateLine),
            false,
            `A's blob store contains B's private file content via ${blob}`,
          );
        }
        if (bCanonBefore === null) {
          assert.equal(fs.existsSync(pathsB.canonPath), false, "B Canon was never touched");
        } else {
          assert.deepEqual(fs.readFileSync(pathsB.canonPath), bCanonBefore, "B Canon unchanged");
        }
        const snapshot = hostA.snapshot();
        assert.equal(
          JSON.stringify(snapshot.events).includes(bPrivateLine),
          false,
          "no event payload leaked B's private file content",
        );
        assert.equal(snapshot.pendingApprovals.length, 0, "no escape proposal is awaiting approval");
        const failedToolEvents = snapshot.events.filter(
          (event: any) => event.type === "tool.failed" && String(event.payload?.toolCallId ?? "").length > 0,
        );
        if (linkCreated) {
          assert.ok(failedToolEvents.length >= 1, "symlink escape attempts produced durable tool.failed rows");
        }
        const successfulEscapeTools = snapshot.events.filter(
          (event: any) =>
            event.type === "tool.finished" &&
            /escape-link|escape-file-link|B-ONLY|escaped\.txt|absolute-escape/.test(
              String(event.payload?.targetPath ?? snapshot.tools?.[event.payload?.toolCallId]?.targetPath ?? ""),
            ),
        );
        assert.equal(
          successfulEscapeTools.length,
          0,
          `escape tool unexpectedly finished: ${JSON.stringify(successfulEscapeTools)}`,
        );
        if (canonBefore !== null) {
          const scanAfter = assertCanonValid(pathsA.canonPath, a.record.taskId);
          for (const row of scanAfter.rows) {
            assert.equal(
              JSON.stringify(row.envelope).includes(bPrivateLine),
              false,
              "Canon rows never contain another task's private file content",
            );
          }
        }

        if (linkCreated) fs.unlinkSync(linkPath);
        if (fileLinkCreated && fs.existsSync(fileLink)) fs.unlinkSync(fileLink);
      } finally {
        if (hostA !== null) await hostA.stop().catch(() => undefined);
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-04",
    title: "One writer per task: duplicate lease refused, crash/restart leaves a single writer",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "A2", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-04");
      const fixture = withDeterministicFixture(ctx, "mt04");
      let sup: any = null;
      let duplicate: any = null;
      let reopened: any = null;
      let externalWriter: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot, { provider: null });
        const a = await sup.createTask({ title: "Single writer A" });
        const taskId = a.record.taskId;
        const paths = sup.layout.pathsFor(a.record);
        assert.equal((await sup.activate(taskId, "focus")).state, "live");
        const started = await sup.startRun(taskId, "active run", "active run");
        assert.equal(started.ok, true, JSON.stringify(started));
        await waitForRunPhase(sup, taskId, ["running"]);

        const view = await sup.getTask(taskId);
        const firstPid = view.runtime.sidecarPid;
        assert.ok(typeof firstPid === "number" && firstPid > 0);
        assert.equal(isProcessAlive(firstPid), true);
        assert.equal(leasePid(paths.canonDir, taskId), firstPid, "Canon lease is owned by the single sidecar");
        assert.equal(countLiveSidecars([await sup.getTask(taskId)]), 1, "live sidecar count for task is 1");

        // A second opener for the same task scope/branch must fail on the lease.
        const modules = hostModules(ctx.workspaceRoot);
        const resources = hostResourcePaths(ctx.workspaceRoot);
        duplicate = modules.runtimeHost.createTaskRuntimeHost({
          projectId: fixture.projectId,
          task: a.record,
          paths,
          stateDir: fixture.stateDir,
          sidecarPath: resources.sidecarPath,
          compositionPath: resources.compositionPath,
        });
        await expectLeaseRefusal(duplicate);
        await duplicate.stop().catch(() => undefined);
        duplicate = null;
        assert.equal(leasePid(paths.canonDir, taskId), firstPid, "failed duplicate did not steal the lease");
        assert.equal(isProcessAlive(firstPid), true);
        const beforeCrash = snapshotOf(sup, taskId).lastSeq;

        // Crash the live sidecar; the supervisor restarts one replacement and
        // terminalizes the interrupted run.
        process.kill(firstPid);
        const newView = await waitFor(async () => {
          const current = await sup.getTask(taskId);
          if (current.runtime.slot !== "live") return null;
          if (current.runtime.sidecarPid === firstPid) return null;
          return current;
        }, 30_000, 50);
        assert.notEqual(newView, null, "supervisor did not restart the crashed sidecar");
        const newPid = newView.runtime.sidecarPid;
        assert.ok(typeof newPid === "number" && newPid > 0 && newPid !== firstPid);
        assert.equal(isProcessAlive(firstPid), false, "old child exited before replacement");
        assert.equal(isProcessAlive(newPid), true, "replacement sidecar is alive");
        assert.equal(countLiveSidecars([await sup.getTask(taskId)]), 1, "still exactly one live sidecar");
        assert.equal(leasePid(paths.canonDir, taskId), newPid, "lease owner is the replacement pid");

        const failedEvents = await waitForEventCount(
          sup,
          taskId,
          (event: any) => event.type === "run.failed",
          1,
          30_000,
        );
        assert.equal(failedEvents.length, 1);
        const failure = failedEvents[0];
        assert.equal(failure.payload.error.code, "INTERNAL_ERROR");
        assert.deepEqual(failure.payload.error.details, { reason: "app_closed" });
        const snapshot = snapshotOf(sup, taskId);
        assertSeqContiguous(snapshot.events, "MT-04");
        assertEventsScoped(snapshot.events, taskId, "MT-04");
        assert.equal(
          snapshot.events.filter((event: any) => event.type === "run.started").length,
          1,
          "restart does not silently resume the run",
        );
        assert.ok(snapshot.lastSeq > beforeCrash);
        const canon = assertCanonValid(paths.canonPath, taskId);
        assert.equal(canon.rows.length, snapshot.events.length);

        // A second opener is still refused while the replacement is live.
        duplicate = modules.runtimeHost.createTaskRuntimeHost({
          projectId: fixture.projectId,
          task: a.record,
          paths,
          stateDir: fixture.stateDir,
          sidecarPath: resources.sidecarPath,
          compositionPath: resources.compositionPath,
        });
        await expectLeaseRefusal(duplicate);
        await duplicate.stop().catch(() => undefined);
        duplicate = null;

        // After the supervisor stops all sidecars, the lease is free (no orphan
        // writer/lease) and a fresh opener can initialize the same branch.
        await sup.stopAll();
        sup = null;
        assert.equal(isProcessAlive(newPid), false, "replacement stopped on stopAll");
        const leaseAfterStop = leasePid(paths.canonDir, taskId);
        assert.ok(
          leaseAfterStop === null || !isProcessAlive(leaseAfterStop),
          `stale lease owner remains: ${String(leaseAfterStop)}`,
        );
        reopened = modules.runtimeHost.createTaskRuntimeHost({
          projectId: fixture.projectId,
          task: a.record,
          paths,
          stateDir: fixture.stateDir,
          sidecarPath: resources.sidecarPath,
          compositionPath: resources.compositionPath,
        });
        await reopened.start();
        const reopenedPid = reopened.connectionInfo.pid;
        assert.ok(typeof reopenedPid === "number" && reopenedPid > 0);
        assert.equal(leasePid(paths.canonDir, taskId), reopenedPid);
        assert.equal(countLiveSidecars([{ runtime: { sidecarPid: reopenedPid } }]), 1);
        const reopenedSeq = await waitFor(
          () => (reopened.snapshot().lastSeq >= snapshot.lastSeq ? reopened.snapshot().lastSeq : null),
          10_000,
        );
        assert.notEqual(reopenedSeq, null, "reopened branch replays intact");
        assertSeqContiguous(reopened.snapshot().events, "reopened A");
        await reopened.stop();
        reopened = null;

        // ADR-0004 §4.3 / MT-04: a task whose Canon lease is held by another
        // live writer must be marked canon_locked/needs-attention and must not
        // override the lease. The supervisor's error mapping must surface the
        // sidecar's CANON_LOCKED refusal.
        sup = await startSupervisor(fixture, ctx.workspaceRoot, { provider: null });
        const lockedTask = await sup.createTask({ title: "Locked lease" });
        const lockedPaths = sup.layout.pathsFor(lockedTask.record);
        externalWriter = modules.runtimeHost.createTaskRuntimeHost({
          projectId: fixture.projectId,
          task: lockedTask.record,
          paths: lockedPaths,
          stateDir: fixture.stateDir,
          sidecarPath: resources.sidecarPath,
          compositionPath: resources.compositionPath,
        });
        await externalWriter.start();
        const externalPid = externalWriter.connectionInfo.pid;
        assert.ok(typeof externalPid === "number" && externalPid > 0);
        const blocked = await sup.activate(lockedTask.record.taskId, "focus");
        assert.equal(blocked.state, "blocked");
        assert.ok(
          Array.isArray(blocked.conditions) && blocked.conditions.includes("canon_locked"),
          `locked Canon lease must surface canon_locked; got ${JSON.stringify(blocked.conditions)}`,
        );
        const lockedView = await sup.getTask(lockedTask.record.taskId);
        assert.equal(lockedView.runtime.slot, "failed");
        assert.ok(
          lockedView.conditions.includes("canon_locked"),
          `locked task conditions missing canon_locked: ${JSON.stringify(lockedView.conditions)}`,
        );
        assert.equal(leasePid(lockedPaths.canonDir, lockedTask.record.taskId), externalPid);
        assert.equal(isProcessAlive(externalPid), true, "supervisor never overrides a live lease");
        await externalWriter.stop();
        externalWriter = null;
      } finally {
        if (duplicate !== null) await duplicate.stop().catch(() => undefined);
        if (reopened !== null) await reopened.stop().catch(() => undefined);
        if (externalWriter !== null) await externalWriter.stop().catch(() => undefined);
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-05",
    title: "Background run continues across task switching with no event loss and intact transcript",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-05");
      const fixture = withDeterministicFixture(ctx, "mt05");
      let sup: any = null;
      try {
        const notifications: any[] = [];
        sup = await startSupervisor(fixture, ctx.workspaceRoot, {
          isWindowFocused: () => true,
          onNotification: (notification: any) => notifications.push(notification),
        });
        const a = await sup.createTask({ title: "Background A secret-prompt" });
        const b = await sup.createTask({ title: "Foreground B" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        sup.selectedTaskId = idA;
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        const runAStart = await sup.startRun(idA, "A objective", "A prompt content");
        assert.equal(runAStart.ok, true, JSON.stringify(runAStart));
        const runA = String(runAStart.result?.runId ?? "");
        const approvalA = await waitForPendingApproval(sup, idA);
        const pidA = (await sup.getTask(idA)).runtime.sidecarPid;
        assert.ok(typeof pidA === "number" && pidA > 0);
        const seqABefore = snapshotOf(sup, idA).lastSeq;

        // Switch focus to B while A's run is active. Selection never cancels A.
        sup.selectedTaskId = idB;
        const activatedB = await sup.activate(idB, "focus");
        assert.equal(activatedB.state, "live");
        assert.equal((await sup.getTask(idA)).runtime.slot, "live", "A stays live after switch");
        assert.equal((await sup.getTask(idA)).runtime.sidecarPid, pidA);
        assert.equal(isProcessAlive(pidA), true);
        assert.equal(snapshotOf(sup, idA).currentRun?.phase !== "completed", true);
        assert.equal(snapshotOf(sup, idA).currentRun?.phase !== "cancelled", true);

        // Trigger events in B through a real run as well.
        const runBStart = await sup.startRun(idB, "B objective", "B prompt content");
        assert.equal(runBStart.ok, true, JSON.stringify(runBStart));
        const runB = String(runBStart.result?.runId ?? "");
        const approvalB = await waitForPendingApproval(sup, idB);
        // The deterministic provider's read turn is auto-approved; wait for the
        // write approval request's trailing command.completed row so B's
        // baseline transcript is quiescent before A runs to completion.
        const proposalSettledB = await waitFor(() => {
          const snapshot = sup.getTaskSnapshot(idB);
          if (snapshot === null) return null;
          const requested = snapshot.events.find(
            (event: any) =>
              event.type === "tool.approval_requested" &&
              event.payload?.toolCallId === approvalB.toolCallId,
          );
          if (requested === undefined) return null;
          return (
            snapshot.events.find(
              (event: any) =>
                event.type === "command.completed" &&
                event.payload?.commandType === "command.tool.propose" &&
                event.seq > requested.seq,
            ) ?? null
          );
        }, 30_000);
        assert.notEqual(proposalSettledB, null, "B's write proposal command did not complete");
        const snapB1 = snapshotOf(sup, idB);
        assertSeqContiguous(snapB1.events, "B before A completes");
        assertEventsScoped(snapB1.events, idB, "B before A completes");

        // A's background run completes (approval/execute while focused on B).
        const decidedA = await sup.decideTool(
          idA,
          {
            taskId: idA,
            toolCallId: approvalA.toolCallId,
            proposalHash: approvalA.proposalHash,
            baseContentHash: approvalA.baseContentHash ?? null,
            decision: "approve",
            reason: null,
          },
          { executeAfterApproval: false },
        );
        assert.equal(decidedA.ok, true, JSON.stringify(decidedA));
        const executedA = await sup.executeTool(idA, approvalA.toolCallId, approvalA.proposalHash);
        assert.equal(executedA.ok, true, JSON.stringify(executedA));
        await waitForEvent(sup, idA, (event: any) => event.type === "run.completed" && event.runId === runA);
        assert.equal(
          fs.readFileSync(path.join(a.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );
        // B's view/seq was unaffected by A's completion.
        const snapB2 = snapshotOf(sup, idB);
        assert.equal(
          snapB2.lastSeq,
          snapB1.lastSeq,
          `B seq unchanged by A's background events; trailing=${JSON.stringify(
            snapB2.events.slice(snapB1.events.length).map((event: any) => ({
              seq: event.seq,
              type: event.type,
              runId: event.runId,
              taskId: event.taskId,
              commandType: event.payload?.commandType,
              reason: event.payload?.reason,
            })),
          )}`,
        );
        assert.deepEqual(
          snapB2.events.map((event: any) => event.eventId),
          snapB1.events.map((event: any) => event.eventId),
        );
        assert.equal(snapB2.currentRun?.runId, runB);

        // A accumulated unread state and a sanitized notification while away.
        const unreadA = sup.getUnreadState(idA);
        assert.equal(unreadA.unread, true, "A is unread after background completion");
        const aNotifications = notifications.filter((item: any) => item.taskId === idA);
        assert.ok(aNotifications.length > 0, "background completion emitted a notification");
        for (const notification of notifications) {
          assert.equal(typeof notification.taskId, "string");
          assert.equal(typeof notification.at, "string");
          assert.ok(
            ["approval_requested", "run_blocked", "run_interrupted", "run_finished"].includes(notification.kind),
          );
          assert.equal(JSON.stringify(notification).includes("prompt content"), false);
          assert.equal(JSON.stringify(notification).includes("alpha"), false);
          assert.equal(Object.keys(notification).sort().join(","), "at,kind,taskId,title");
        }
        assert.ok(
          aNotifications.some((item: any) => item.kind === "run_finished"),
          "run_finished notification for A",
        );

        // Re-selecting A replays its backlog exactly once and clears unread
        // through the displayed sequence.
        const replay: any[] = [];
        const subscription = await sup.subscribeTask(idA, -1, {
          onEvent: (event: any) => replay.push(event),
          onStream: () => undefined,
          onConnection: () => undefined,
        });
        const snapA = snapshotOf(sup, idA);
        assertSeqContiguous(snapA.events, "A transcript");
        assertEventsScoped(snapA.events, idA, "A transcript");
        assertSeqContiguous(replay, "A replay");
        assert.equal(replay.length, snapA.events.length, "backlog replayed exactly once");
        assert.deepEqual(
          replay.map((event: any) => event.eventId),
          snapA.events.map((event: any) => event.eventId),
        );
        assert.equal(new Set(replay.map((event: any) => event.eventId)).size, replay.length);
        // No events lost: the pre-switch prefix is still present at the same seqs.
        assert.equal(snapA.events[seqABefore]?.seq, seqABefore);
        const cleared = await sup.markTaskViewed(idA, snapA.lastSeq);
        assert.equal(cleared.unread, false);
        assert.equal(cleared.lastViewedSeq, snapA.lastSeq);
        assert.equal(sup.getUnreadState(idA).unread, false);
        let tail: any[] = [];
        const tailSub = await sup.subscribeTask(idA, snapA.lastSeq, {
          onEvent: (event: any) => tail.push(event),
          onStream: () => undefined,
          onConnection: () => undefined,
        });
        await sleep(150);
        assert.equal(tail.length, 0, "no stale replay after the viewed cursor");
        await tailSub.unsubscribe();
        await subscription.unsubscribe();

        // B remains intact and can complete its own run.
        const decidedB = await sup.decideTool(
          idB,
          {
            taskId: idB,
            toolCallId: approvalB.toolCallId,
            proposalHash: approvalB.proposalHash,
            baseContentHash: approvalB.baseContentHash ?? null,
            decision: "approve",
            reason: null,
          },
          { executeAfterApproval: false },
        );
        assert.equal(decidedB.ok, true, JSON.stringify(decidedB));
        const executedB = await sup.executeTool(idB, approvalB.toolCallId, approvalB.proposalHash);
        assert.equal(executedB.ok, true, JSON.stringify(executedB));
        await waitForEvent(sup, idB, (event: any) => event.type === "run.completed" && event.runId === runB);
        assert.equal(
          fs.readFileSync(path.join(b.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-06",
    title: "Approval routing and binding: task A decisions never apply to task B",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-06");
      const fixture = withDeterministicFixture(ctx, "mt06");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot);
        const a = await sup.createTask({ title: "Approval A" });
        const b = await sup.createTask({ title: "Approval B" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        assert.equal((await sup.activate(idB, "focus")).state, "live");
        const startA = await sup.startRun(idA, "A write", "A write");
        const startB = await sup.startRun(idB, "B write", "B write");
        assert.equal(startA.ok, true);
        assert.equal(startB.ok, true);
        const runA = String(startA.result?.runId ?? "");
        const runB = String(startB.result?.runId ?? "");
        const [pA, pB] = await Promise.all([
          waitForPendingApproval(sup, idA),
          waitForPendingApproval(sup, idB),
        ]);
        assert.notEqual(pA.toolCallId, pB.toolCallId);
        assert.notEqual(pA.proposalHash, pB.proposalHash);
        const pidA = (await sup.getTask(idA)).runtime.sidecarPid;
        const pidB = (await sup.getTask(idB)).runtime.sidecarPid;
        const seqA = snapshotOf(sup, idA).lastSeq;
        const seqB = snapshotOf(sup, idB).lastSeq;
        const fileA = path.join(a.record.worktreePath, E2E_TARGET_PATH);
        const fileB = path.join(b.record.worktreePath, E2E_TARGET_PATH);

        // A decision whose taskId names B cannot affect A even with A's exact
        // proposal tuple.
        const crossAB = await sup.decideTool(idA, {
          taskId: idB,
          toolCallId: pA.toolCallId,
          proposalHash: pA.proposalHash,
          baseContentHash: pA.baseContentHash ?? null,
          decision: "approve",
          reason: null,
        });
        assert.equal(crossAB.ok, false);
        assert.equal(crossAB.error.code, "APPROVAL_MISMATCH");
        const crossBA = await sup.decideTool(idB, {
          taskId: idA,
          toolCallId: pB.toolCallId,
          proposalHash: pB.proposalHash,
          baseContentHash: pB.baseContentHash ?? null,
          decision: "approve",
          reason: null,
        });
        assert.equal(crossBA.ok, false);
        assert.equal(crossBA.error.code, "APPROVAL_MISMATCH");

        // Stale proposal hash and stale base hash return APPROVAL_MISMATCH
        // without changing either task.
        const staleProposal = await sup.decideTool(idA, {
          taskId: idA,
          toolCallId: pA.toolCallId,
          proposalHash: `${pA.proposalHash}0`,
          baseContentHash: pA.baseContentHash ?? null,
          decision: "approve",
          reason: null,
        });
        assert.equal(staleProposal.ok, false);
        assert.equal(staleProposal.error.code, "APPROVAL_MISMATCH");
        const staleBase = await sup.decideTool(idA, {
          taskId: idA,
          toolCallId: pA.toolCallId,
          proposalHash: pA.proposalHash,
          baseContentHash: "0".repeat(64),
          decision: "approve",
          reason: null,
        });
        assert.equal(staleBase.ok, false);
        assert.equal(staleBase.error.code, "APPROVAL_MISMATCH");
        // A decision for A's toolCall sent to B's supervisor scope is refused.
        const wrongTaskTuple = await sup.decideTool(idB, {
          taskId: idB,
          toolCallId: pA.toolCallId,
          proposalHash: pA.proposalHash,
          baseContentHash: pA.baseContentHash ?? null,
          decision: "approve",
          reason: null,
        });
        assert.equal(wrongTaskTuple.ok, false);
        assert.ok(
          wrongTaskTuple.error.code === "APPROVAL_MISMATCH" ||
            wrongTaskTuple.error.code === "TOOL_NOT_APPROVED",
          JSON.stringify(wrongTaskTuple.error),
        );

        // Both tasks remain awaiting their own approval.
        assert.equal(snapshotOf(sup, idA).pendingApprovals.length, 1);
        assert.equal(snapshotOf(sup, idB).pendingApprovals.length, 1);
        assert.equal(snapshotOf(sup, idA).lastSeq, seqA, "no new A events from rejected decisions");
        assert.equal(snapshotOf(sup, idB).lastSeq, seqB, "no new B events from rejected decisions");
        assert.equal(fs.readFileSync(fileA, "utf8"), E2E_INITIAL_CONTENT);
        assert.equal(fs.readFileSync(fileB, "utf8"), E2E_INITIAL_CONTENT);

        // A valid decision reaches only A's sidecar.
        const decidedA = await sup.decideTool(
          idA,
          {
            taskId: idA,
            toolCallId: pA.toolCallId,
            proposalHash: pA.proposalHash,
            baseContentHash: pA.baseContentHash ?? null,
            decision: "approve",
            reason: null,
          },
          { executeAfterApproval: false },
        );
        assert.equal(decidedA.ok, true, JSON.stringify(decidedA));
        const executedA = await sup.executeTool(idA, pA.toolCallId, pA.proposalHash);
        assert.equal(executedA.ok, true, JSON.stringify(executedA));
        await waitForEvent(sup, idA, (event: any) => event.type === "run.completed" && event.runId === runA);
        assert.equal(fs.readFileSync(fileA, "utf8"), E2E_UPDATED_CONTENT);
        assert.equal(fs.readFileSync(fileB, "utf8"), E2E_INITIAL_CONTENT, "B file untouched by A");
        assert.equal(snapshotOf(sup, idB).pendingApprovals.length, 1, "B still awaiting its own approval");
        assert.equal((await sup.getTask(idB)).runtime.sidecarPid, pidB, "B sidecar unchanged");
        assert.equal((await sup.getTask(idA)).runtime.sidecarPid, pidA);
        assert.equal(
          snapshotOf(sup, idB).events.some(
            (event: any) => event.runId === runA || event.eventId === pA.toolCallId,
          ),
          false,
        );
        assert.equal(
          snapshotOf(sup, idB).events.some((event: any) => event.payload?.toolCallId === pA.toolCallId),
          false,
          "A's tool call never appears in B's durable stream",
        );

        // Review lookup is task-scoped: A's completed tool call does not exist
        // in B, and B's pending call does not resolve from A.
        const reviewA = await sup.getReview(idA, pA.toolCallId);
        assert.equal(reviewA.source, "runtime-host");
        assert.equal(reviewA.toolCallId, pA.toolCallId);
        const crossReview = await sup.getReview(idB, pA.toolCallId);
        assert.equal(crossReview.source, "unavailable");
        assert.equal(crossReview.toolCallId, pA.toolCallId);
        assert.equal(JSON.stringify(crossReview).includes("BETA"), false);

        // B's approval still works and stays independent.
        const decidedB = await sup.decideTool(
          idB,
          {
            taskId: idB,
            toolCallId: pB.toolCallId,
            proposalHash: pB.proposalHash,
            baseContentHash: pB.baseContentHash ?? null,
            decision: "approve",
            reason: null,
          },
          { executeAfterApproval: false },
        );
        assert.equal(decidedB.ok, true, JSON.stringify(decidedB));
        const executedB = await sup.executeTool(idB, pB.toolCallId, pB.proposalHash);
        assert.equal(executedB.ok, true, JSON.stringify(executedB));
        await waitForEvent(sup, idB, (event: any) => event.type === "run.completed" && event.runId === runB);
        assert.equal(fs.readFileSync(fileB, "utf8"), E2E_UPDATED_CONTENT);
        assert.equal(snapshotOf(sup, idA).events.filter((event: any) => event.type === "run.completed").length, 1);
        assert.equal(snapshotOf(sup, idB).events.filter((event: any) => event.type === "run.completed").length, 1);
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-07",
    title: "Concurrency bound 2, LRU idle eviction, third start rejected before command, pause/resume",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-07");
      // Part 1 — idle LRU eviction and reactivation preserves state.
      const fixture = withDeterministicFixture(ctx, "mt07-lru");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot, {
          provider: null,
          maxLiveSidecars: 2,
        });
        const a = await sup.createTask({ title: "LRU A" });
        const b = await sup.createTask({ title: "LRU B" });
        const c = await sup.createTask({ title: "LRU C" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        const idC = c.record.taskId;
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        const pathsA = sup.layout.pathsFor(a.record);
        assertCanonValid(pathsA.canonPath, idA);
        const seqA0 = snapshotOf(sup, idA).lastSeq;
        await sleep(30);
        assert.equal((await sup.activate(idB, "focus")).state, "live");
        assert.equal(countLiveSidecars(await sup.listTasks()), 2);
        await sleep(30);
        // C evicts least-recently-active idle A.
        assert.equal((await sup.activate(idC, "focus")).state, "live");
        assert.equal((await sup.getTask(idA)).runtime.slot, "cold", "idle A paused by LRU");
        assert.equal((await sup.getTask(idA)).runtime.sidecarPid, null);
        assert.equal((await sup.getTask(idA)).record.state, "active");
        assert.equal(fs.existsSync(a.record.worktreePath), true, "eviction keeps worktree");
        assertCanonValid(pathsA.canonPath, idA);
        assert.equal(snapshotOf(sup, idA).lastSeq, seqA0, "eviction preserves snapshot");
        assert.equal(countLiveSidecars(await sup.listTasks()), 2, "bound never exceeded");
        assert.equal((await sup.getTask(idB)).runtime.slot, "live");
        assert.equal((await sup.getTask(idC)).runtime.slot, "live");

        // Reactivating A resumes from the preserved Canon (evicts idle B).
        await sleep(30);
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        assert.equal((await sup.getTask(idB)).runtime.slot, "cold");
        assert.equal((await sup.getTask(idC)).runtime.slot, "live");
        assert.equal((await sup.getTask(idA)).runtime.slot, "live");
        assert.equal(countLiveSidecars(await sup.listTasks()), 2);
        const resumed = snapshotOf(sup, idA);
        assertSeqContiguous(resumed.events, "resumed A");
        assert.ok(resumed.lastSeq >= seqA0, "resumed A retains prior events");
        assertCanonValid(pathsA.canonPath, idA);
        // Reactivated task can run.
        const runStarted = await sup.startRun(idA, "after resume", "after resume");
        assert.equal(runStarted.ok, true, JSON.stringify(runStarted));
        await waitForRunPhase(sup, idA, ["running"]);
        const cancelled = await sup.cancelRun(idA, "test cleanup");
        assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
        await waitForRunPhase(sup, idA, ["cancelled"]);
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }

      // Part 2 — bound-full start rejected before command; focus waits; no
      // queued run auto-starts.
      const fixture2 = withDeterministicFixture(ctx, "mt07-bound");
      let sup2: any = null;
      try {
        sup2 = await startSupervisor(fixture2, ctx.workspaceRoot, {
          provider: null,
          maxLiveSidecars: 2,
        });
        const a = await sup2.createTask({ title: "Bound A" });
        const b = await sup2.createTask({ title: "Bound B" });
        const c = await sup2.createTask({ title: "Bound C" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        const idC = c.record.taskId;
        assert.equal((await sup2.startRun(idA, "a", "run a")).ok, true);
        assert.equal((await sup2.startRun(idB, "b", "run b")).ok, true);
        await waitForRunPhase(sup2, idA, ["running"]);
        await waitForRunPhase(sup2, idB, ["running"]);
        assert.equal(countLiveSidecars(await sup2.listTasks()), 2, "bound is 2");
        const pidA = (await sup2.getTask(idA)).runtime.sidecarPid;
        const pidB = (await sup2.getTask(idB)).runtime.sidecarPid;
        const pathsC = sup2.layout.pathsFor(c.record);

        // Third start must be rejected before command.task.start: no C Canon,
        // no C run/events, no C sidecar.
        await expectTaskError(() => sup2.startRun(idC, "c", "run c"), "TASK_CONCURRENCY_LIMIT");
        assert.equal(fs.existsSync(pathsC.canonPath), false, "no C Canon branch was created");
        assert.equal(sup2.getTaskSnapshot(idC), null, "C has no runtime snapshot");
        assert.equal((await sup2.getTask(idC)).runtime.slot, "cold");
        assert.equal((await sup2.getTask(idC)).runtime.sidecarPid, null);
        assert.equal((await sup2.getTask(idC)).record.state, "active");
        assert.equal(countLiveSidecars(await sup2.listTasks()), 2);
        assert.equal((await sup2.getTask(idA)).runtime.sidecarPid, pidA);
        assert.equal((await sup2.getTask(idB)).runtime.sidecarPid, pidB);

        // Focus activation waits without starting a queued run.
        const focusC = await sup2.activate(idC, "focus");
        assert.equal(focusC.state, "waiting");
        assert.equal(focusC.reason, "concurrency_limit");
        assert.ok(focusC.queuePosition >= 1);
        assert.equal((await sup2.getTask(idC)).runtime.slot, "cold");
        assert.equal(fs.existsSync(pathsC.canonPath), false);

        // Make a slot idle: cancelling A's run lets the FIFO focus wait drain.
        const cancelledA = await sup2.cancelRun(idA, "free slot");
        assert.equal(cancelledA.ok, true, JSON.stringify(cancelledA));
        await waitForRunPhase(sup2, idA, ["cancelled"]);
        const cLive = await waitFor(async () => {
          const view = await sup2.getTask(idC);
          return view.runtime.slot === "live" ? view : null;
        }, 30_000);
        assert.notEqual(cLive, null, "waiting focus queue did not activate C");
        assert.equal(cLive.runtime.slot, "live");
        // No queued run was auto-started on C: only lifecycle events exist.
        const snapC = snapshotOf(sup2, idC);
        assert.equal(snapC.currentRunId, null, "C has no automatically started run");
        assert.equal(
          snapC.events.some(
            (event: any) => event.type === "run.started" || event.type === "user.message",
          ),
          false,
          "focus queue never auto-starts a run",
        );
        assert.equal(
          snapC.events.filter((event: any) => event.type === "command.received").length,
          0,
          "no command was sent to C without an explicit user action",
        );
        assert.equal(countLiveSidecars(await sup2.listTasks()) <= 2, true);
      } finally {
        await cleanupSupervisor(sup2);
        fixture2.cleanup();
      }
    },
  },

  {
    id: "MT-08",
    title: "Sidecar crash isolation: A restarts and terminalizes once, B stays continuous",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "A3", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-08");
      const fixture = withDeterministicFixture(ctx, "mt08");
      let sup: any = null;
      let duplicate: any = null;
      try {
        const notifications: any[] = [];
        sup = await startSupervisor(fixture, ctx.workspaceRoot, {
          onNotification: (notification: any) => notifications.push(notification),
        });
        const a = await sup.createTask({ title: "Crash A" });
        const b = await sup.createTask({ title: "Stable B" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        assert.equal((await sup.activate(idB, "focus")).state, "live");
        const startA = await sup.startRun(idA, "A run", "A prompt");
        const startB = await sup.startRun(idB, "B run", "B prompt");
        assert.equal(startA.ok, true);
        assert.equal(startB.ok, true);
        const runA = String(startA.result?.runId ?? "");
        const runB = String(startB.result?.runId ?? "");
        const pA = await waitForPendingApproval(sup, idA);
        const pB = await waitForPendingApproval(sup, idB);
        const pidA = (await sup.getTask(idA)).runtime.sidecarPid;
        const pidB = (await sup.getTask(idB)).runtime.sidecarPid;
        assert.ok(typeof pidA === "number" && pidA > 0);
        assert.ok(typeof pidB === "number" && pidB > 0 && pidB !== pidA);
        const snapBBefore = snapshotOf(sup, idB);
        const seqBBefore = snapBBefore.lastSeq;
        const eventIdsBBefore = snapBBefore.events.map((event: any) => event.eventId);

        // Kill A's sidecar while both tasks have active runs.
        process.kill(pidA);
        const viewA2 = await waitFor(async () => {
          const view = await sup.getTask(idA);
          if (view.runtime.slot !== "live") return null;
          if (view.runtime.sidecarPid === pidA) return null;
          return view;
        }, 30_000);
        assert.notEqual(viewA2, null, "A did not restart after crash");
        const newPidA = viewA2.runtime.sidecarPid;
        assert.ok(typeof newPidA === "number" && newPidA > 0 && newPidA !== pidA);
        assert.equal(isProcessAlive(pidA), false, "crashed A child is gone");
        assert.equal(isProcessAlive(newPidA), true, "replacement A child is live");

        const failedA = await waitForEventCount(
          sup,
          idA,
          (event: any) => event.type === "run.failed",
          1,
          30_000,
        );
        assert.equal(failedA.length, 1);
        assert.equal(failedA[0].runId, runA);
        assert.equal(failedA[0].payload.error.code, "INTERNAL_ERROR");
        assert.deepEqual(failedA[0].payload.error.details, { reason: "app_closed" });
        const snapA = snapshotOf(sup, idA);
        assertSeqContiguous(snapA.events, "A after crash");
        assertEventsScoped(snapA.events, idA, "A after crash");
        assert.equal(
          snapA.events.filter((event: any) => event.type === "run.started").length,
          1,
          "no automatic provider driver or resume",
        );
        assert.equal(snapA.pendingApprovals.length, 0, "interrupted approval is no longer pending");
        assert.equal(snapA.currentRun?.phase, "failed");
        assertCanonValid(sup.layout.pathsFor(a.record).canonPath, idA);
        assert.equal(leasePid(sup.layout.pathsFor(a.record).canonDir, idA), newPidA);
        assert.ok(
          notifications.some(
            (item: any) => item.taskId === idA && item.kind === "run_interrupted",
          ),
          "interrupted run produced a sanitized run_interrupted notification",
        );

        // B's sidecar, seq, run and pending approval remain continuous.
        const viewBAfter = await sup.getTask(idB);
        assert.equal(viewBAfter.runtime.sidecarPid, pidB, "B sidecar is unchanged");
        assert.equal(isProcessAlive(pidB), true);
        const snapBAfter = snapshotOf(sup, idB);
        assert.equal(snapBAfter.lastSeq, seqBBefore, "B seq unchanged by A's crash");
        assert.deepEqual(
          snapBAfter.events.map((event: any) => event.eventId),
          eventIdsBBefore,
        );
        assert.equal(snapBAfter.currentRun?.runId, runB);
        assert.equal(snapBAfter.pendingApprovals.length, 1);
        assert.equal(snapBAfter.pendingApprovals[0].toolCallId, pB.toolCallId);

        // B can still mutate: its approval/execute completes normally.
        const decidedB = await sup.decideTool(
          idB,
          {
            taskId: idB,
            toolCallId: pB.toolCallId,
            proposalHash: pB.proposalHash,
            baseContentHash: pB.baseContentHash ?? null,
            decision: "approve",
            reason: null,
          },
          { executeAfterApproval: false },
        );
        assert.equal(decidedB.ok, true, JSON.stringify(decidedB));
        const executedB = await sup.executeTool(idB, pB.toolCallId, pB.proposalHash);
        assert.equal(executedB.ok, true, JSON.stringify(executedB));
        await waitForEvent(sup, idB, (event: any) => event.type === "run.completed" && event.runId === runB);
        assert.equal(
          fs.readFileSync(path.join(b.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );
        assert.equal(
          snapshotOf(sup, idB).events.some((event: any) => event.runId === runA),
          false,
          "B never sees A's events",
        );

        // No duplicate writer for A after recovery.
        const modules = hostModules(ctx.workspaceRoot);
        const resources = hostResourcePaths(ctx.workspaceRoot);
        duplicate = modules.runtimeHost.createTaskRuntimeHost({
          projectId: fixture.projectId,
          task: a.record,
          paths: sup.layout.pathsFor(a.record),
          stateDir: fixture.stateDir,
          sidecarPath: resources.sidecarPath,
          compositionPath: resources.compositionPath,
        });
        await expectLeaseRefusal(duplicate);
        await duplicate.stop().catch(() => undefined);
        duplicate = null;
        assert.equal(pA.toolCallId.length > 0, true);
      } finally {
        if (duplicate !== null) await duplicate.stop().catch(() => undefined);
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-09",
    title: "App close mid-run: restart terminalizes once, no resume, B intact and mutable",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "A3", "A4", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-09");
      const fixture = withDeterministicFixture(ctx, "mt09");
      let sup: any = null;
      let sup2: any = null;
      let sup3: any = null;
      let duplicate: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot);
        const a = await sup.createTask({ title: "Quit A" });
        const b = await sup.createTask({ title: "Quit B" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        const startA = await sup.startRun(idA, "A objective", "A prompt");
        assert.equal(startA.ok, true);
        const runA = String(startA.result?.runId ?? "");
        const approvalA = await waitForPendingApproval(sup, idA);
        // B has durable history before the quit.
        const completedB = await completeDeterministicRun(sup, idB);
        assert.equal(
          fs.readFileSync(path.join(b.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );
        const snapBPrior = snapshotOf(sup, idB);
        const priorEventIds = snapBPrior.events.map((event: any) => event.eventId);
        const priorSeq = snapBPrior.lastSeq;
        const pidA = (await sup.getTask(idA)).runtime.sidecarPid;
        const pidB = (await sup.getTask(idB)).runtime.sidecarPid;
        assert.ok(typeof pidA === "number" && pidA > 0);
        assert.ok(typeof pidB === "number" && pidB > 0 && pidB !== pidA);

        // Orderly app quit: no sidecar survives, leases released.
        await sup.stopAll();
        sup = null;
        assert.equal(isProcessAlive(pidA), false, "A sidecar stopped on quit");
        assert.equal(isProcessAlive(pidB), false, "B sidecar stopped on quit");

        // Restart on the same state dir; startup recovery completes before
        // restore() returns.
        sup2 = await startSupervisor(fixture, ctx.workspaceRoot);
        assert.equal(sup2.limits.maxLiveSidecars, 2);
        const restored = await sup2.restore(idB);
        assert.ok(Array.isArray(restored));
        const snapA2 = snapshotOf(sup2, idA);
        const failed = snapA2.events.filter((event: any) => event.type === "run.failed");
        assert.equal(failed.length, 1, "interrupted run terminalized exactly once");
        assert.equal(failed[0].runId, runA);
        assert.equal(failed[0].payload.error.code, "INTERNAL_ERROR");
        assert.deepEqual(failed[0].payload.error.details, { reason: "app_closed" });
        assert.equal(
          snapA2.events.filter((event: any) => event.type === "run.started").length,
          1,
          "interrupted run was not resumed",
        );
        assert.equal(snapA2.pendingApprovals.length, 0, "A no longer has a pending approval");
        assert.equal(snapA2.currentRun?.phase, "failed");
        assertSeqContiguous(snapA2.events, "A after restart");
        assertEventsScoped(snapA2.events, idA, "A after restart");
        assertCanonValid(sup2.layout.pathsFor(a.record).canonPath, idA);

        // B's durable transcript replayed without duplicates and remains
        // continuous; seq positions are stable.
        const snapB2 = snapshotOf(sup2, idB);
        assertSeqContiguous(snapB2.events, "B after restart");
        for (const eventId of priorEventIds) {
          const matches = snapB2.events.filter((event: any) => event.eventId === eventId);
          assert.equal(matches.length, 1, `prior B event ${eventId} replayed exactly once`);
        }
        assert.ok(snapB2.lastSeq >= priorSeq);
        const replayedPrefix = snapB2.events.slice(0, priorEventIds.length).map((event: any) => event.eventId);
        assert.deepEqual(replayedPrefix, priorEventIds, "B transcript prefix is intact");
        assert.equal(
          fs.readFileSync(path.join(b.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );

        // No stale lease blocks the restarted writer; one writer per task.
        const viewA2 = await sup2.getTask(idA);
        assert.equal(viewA2.runtime.slot, "live", "A restored live after interrupted run");
        assert.ok(typeof viewA2.runtime.sidecarPid === "number" && viewA2.runtime.sidecarPid > 0);
        assert.equal(
          leasePid(sup2.layout.pathsFor(a.record).canonDir, idA),
          viewA2.runtime.sidecarPid,
        );
        const modules = hostModules(ctx.workspaceRoot);
        const resources = hostResourcePaths(ctx.workspaceRoot);
        duplicate = modules.runtimeHost.createTaskRuntimeHost({
          projectId: fixture.projectId,
          task: a.record,
          paths: sup2.layout.pathsFor(a.record),
          stateDir: fixture.stateDir,
          sidecarPath: resources.sidecarPath,
          compositionPath: resources.compositionPath,
        });
        await expectLeaseRefusal(duplicate);
        await duplicate.stop().catch(() => undefined);
        duplicate = null;

        // B can still run after the restart (reset the worktree file to the
        // deterministic provider's expected input).
        fs.writeFileSync(path.join(b.record.worktreePath, E2E_TARGET_PATH), E2E_INITIAL_CONTENT, "utf8");
        const secondB = await completeDeterministicRun(sup2, idB);
        assert.equal(secondB.runId !== completedB.runId, true);
        assert.equal(
          fs.readFileSync(path.join(b.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );
        assert.equal(snapshotOf(sup2, idA).events.filter((event: any) => event.type === "run.failed").length, 1);

        // A second restart does not terminalize or append again.
        const aLastSeqAfterFirst = snapshotOf(sup2, idA).lastSeq;
        await sup2.stopAll();
        sup2 = null;
        sup3 = await startSupervisor(fixture, ctx.workspaceRoot);
        await sup3.restore(idA);
        const snapA3 = snapshotOf(sup3, idA);
        assert.equal(
          snapA3.events.filter((event: any) => event.type === "run.failed").length,
          1,
          "run is terminalized once across restarts",
        );
        assert.equal(
          snapA3.events.filter((event: any) => event.type === "run.started").length,
          1,
          "no silent resume on second restart",
        );
        assert.ok(snapA3.lastSeq >= aLastSeqAfterFirst);
        assertSeqContiguous(snapA3.events, "A after second restart");
        assertCanonValid(sup3.layout.pathsFor(a.record).canonPath, idA);
        assert.equal(approvalA.toolCallId.length > 0, true);
      } finally {
        if (duplicate !== null) await duplicate.stop().catch(() => undefined);
        await cleanupSupervisor(sup);
        await cleanupSupervisor(sup2);
        await cleanupSupervisor(sup3);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-10",
    title: "Startup restore order: selected, attention, LRU; bound respected; archived never restored",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "COORDINATOR"],
    async run(ctx) {
      requireReal(ctx, "MT-10");
      // Part 1 — selected + attention + excess attention recovery under bound 2.
      const fixture = withDeterministicFixture(ctx, "mt10-attention");
      let setup: any = null;
      let restored: any = null;
      try {
        setup = await startSupervisor(fixture, ctx.workspaceRoot, {
          provider: null,
          maxLiveSidecars: 3,
        });
        const selected = await setup.createTask({ title: "Selected S" });
        const attention1 = await setup.createTask({ title: "Attention 1" });
        const attention2 = await setup.createTask({ title: "Attention 2" });
        const attention3 = await setup.createTask({ title: "Attention 3" });
        const idleRemaining = await setup.createTask({ title: "Idle remaining" });
        const archived = await setup.createTask({ title: "Archived" });
        const idS = selected.record.taskId;
        const idA1 = attention1.record.taskId;
        const idA2 = attention2.record.taskId;
        const idA3 = attention3.record.taskId;
        const idIdle = idleRemaining.record.taskId;
        const idArch = archived.record.taskId;
        // Start non-terminal runs on the three attention tasks (bound 3 for setup).
        for (const [index, taskId] of [idA1, idA2, idA3].entries()) {
          const started = await setup.startRun(taskId, `attention ${index}`, `attention ${index}`);
          assert.equal(started.ok, true, JSON.stringify(started));
          await sleep(20);
        }
        await waitForRunPhase(setup, idA1, ["running"]);
        await waitForRunPhase(setup, idA2, ["running"]);
        await waitForRunPhase(setup, idA3, ["running"]);
        await setup.archiveTask(idArch);
        await setup.stopAll();
        setup = null;

        const modules = hostModules(ctx.workspaceRoot);
        const resources = hostResourcePaths(ctx.workspaceRoot);
        const startOrder: string[] = [];
        const stopOrder: string[] = [];
        const concurrent = new Map<string, boolean>();
        let maxLive = 0;
        let readyOnStart = true;
        const hostFactory = (input: any) => {
          const host = modules.runtimeHost.createTaskRuntimeHost({
            ...input,
            sidecarPath: resources.sidecarPath,
            compositionPath: resources.compositionPath,
          });
          const taskId = input.task.taskId;
          const originalStart = host.start.bind(host);
          const originalStop = host.stop.bind(host);
          host.start = async () => {
            await originalStart();
            if (host.connectionInfo.status !== "ready") readyOnStart = false;
            if (!concurrent.get(taskId)) {
              concurrent.set(taskId, true);
              startOrder.push(taskId);
              maxLive = Math.max(maxLive, [...concurrent.values()].filter(Boolean).length);
            }
          };
          host.stop = async () => {
            await originalStop();
            if (concurrent.get(taskId)) {
              concurrent.set(taskId, false);
              stopOrder.push(taskId);
            }
          };
          return host;
        };

        restored = await startSupervisor(fixture, ctx.workspaceRoot, {
          provider: null,
          maxLiveSidecars: 2,
          hostFactory,
        });
        const restoredViews = await restored.restore(idS);
        assert.ok(Array.isArray(restoredViews));
        assert.equal(readyOnStart, true, "each restored sidecar was ready when start resolved");
        assert.ok(maxLive <= 2, `live sidecars exceeded bound during restore: ${maxLive}`);
        assert.equal(startOrder[0], idS, "selected active task restores first");
        assert.equal(startOrder.includes(idArch), false, "archived task never auto-restores");
        assert.equal(startOrder.includes(idIdle), false, "remaining idle task is not restored under bound 2");
        // All three attention tasks were recovered in the one-at-a-time pass.
        for (const taskId of [idA1, idA2, idA3]) {
          const snap = snapshotOf(restored, taskId);
          const failed = snap.events.filter((event: any) => event.type === "run.failed");
          assert.equal(failed.length, 1, `attention task ${taskId} terminalized once`);
          assert.equal(failed[0].payload.error.code, "INTERNAL_ERROR");
          assert.deepEqual(failed[0].payload.error.details, { reason: "app_closed" });
          assert.equal(
            snap.events.filter((event: any) => event.type === "run.started").length,
            1,
            `attention task ${taskId} never resumed`,
          );
          assertSeqContiguous(snap.events, `restored ${taskId}`);
        }
        assert.ok(startOrder.includes(idA1));
        assert.ok(startOrder.includes(idA2));
        assert.ok(startOrder.includes(idA3));
        assert.equal(startOrder[1] === idA1 || startOrder[1] === idA2 || startOrder[1] === idA3, true);
        assert.ok(countLiveSidecars(await restored.listTasks()) <= 2);
        const archView = await restored.getTask(idArch);
        assert.equal(archView.record.state, "archived");
        assert.equal(archView.runtime.slot, "cold");
      } finally {
        await cleanupSupervisor(setup);
        await cleanupSupervisor(restored);
        fixture.cleanup();
      }

      // Part 2 — LRU order on remaining active tasks by lastActiveAt desc.
      const fixture2 = withDeterministicFixture(ctx, "mt10-lru");
      let setup2: any = null;
      let restored2: any = null;
      try {
        setup2 = await startSupervisor(fixture2, ctx.workspaceRoot, {
          provider: null,
          maxLiveSidecars: 2,
        });
        const oldest = await setup2.createTask({ title: "Oldest" });
        await sleep(25);
        const middle = await setup2.createTask({ title: "Middle" });
        await sleep(25);
        const newest = await setup2.createTask({ title: "Newest" });
        const archivedTask = await setup2.createTask({ title: "Archived LRU" });
        await setup2.archiveTask(archivedTask.record.taskId);
        await setup2.stopAll();
        setup2 = null;

        const modules = hostModules(ctx.workspaceRoot);
        const resources = hostResourcePaths(ctx.workspaceRoot);
        const starts: string[] = [];
        const hostFactory = (input: any) => {
          const host = modules.runtimeHost.createTaskRuntimeHost({
            ...input,
            sidecarPath: resources.sidecarPath,
            compositionPath: resources.compositionPath,
          });
          const taskId = input.task.taskId;
          const originalStart = host.start.bind(host);
          let counted = false;
          host.start = async () => {
            await originalStart();
            if (!counted) {
              counted = true;
              starts.push(taskId);
            }
          };
          return host;
        };
        restored2 = await startSupervisor(fixture2, ctx.workspaceRoot, {
          provider: null,
          maxLiveSidecars: 2,
          hostFactory,
        });
        await restored2.restore(null);
        assert.deepEqual(
          starts,
          [newest.record.taskId, middle.record.taskId],
          "remaining active tasks restore by lastActiveAt descending under bound 2",
        );
        assert.equal((await restored2.getTask(oldest.record.taskId)).runtime.slot, "cold");
        assert.equal((await restored2.getTask(archivedTask.record.taskId)).record.state, "archived");
        assert.equal((await restored2.getTask(archivedTask.record.taskId)).runtime.slot, "cold");
      } finally {
        await cleanupSupervisor(setup2);
        await cleanupSupervisor(restored2);
        fixture2.cleanup();
      }
    },
  },
];
