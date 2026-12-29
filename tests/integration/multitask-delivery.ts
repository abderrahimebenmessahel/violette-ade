/**
 * MT-11..MT-17: worktree anomalies, merge, archive/removal policy, limits and
 * metrics, Automation API 1.1 scoping, and the wire-neutrality gate. All cases
 * use the real TaskSupervisor, real A3 sidecars and the real A1-A4 composition.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";
import {
  AutomationClient,
  AutomationClientError,
  READ_ONLY_METHODS,
} from "@violette/automation-api";
import { createAutomationServer } from "@violette/automation-api/server";
import {
  CANON_VERSION,
  COMMAND_TYPES,
  CONTRACT_VERSION,
  EVENT_TYPES,
  RPC_METHODS,
  RPC_PROTOCOL_VERSION,
  TOOL_NAMES,
} from "@violette/contracts";
import {
  CaseNotApplicable,
  checkWireNeutrality,
  type VerificationCase,
} from "@violette/verification";
import {
  E2E_INITIAL_CONTENT,
  E2E_TARGET_PATH,
  E2E_UPDATED_CONTENT,
  assertCanonValid,
  assertEventsScoped,
  assertSeqContiguous,
  commitFile,
  completeDeterministicRun,
  createShortGitFixture,
  expectTaskError,
  git,
  gitAllowFailure,
  hostModules,
  isNestedPath,
  isProcessAlive,
  leasePid,
  snapshotOf,
  startSupervisor,
  waitFor,
  waitForEvent,
  waitForPendingApproval,
  waitForRunPhase,
  type GitFixture,
} from "../support/multitask.js";

const REQUIREMENT = "MT-11..MT-17 — anomalies, merge, retention policy, limits, Automation 1.1, wire neutrality";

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

function withFixture(
  ctx: Parameters<VerificationCase["run"]>[0],
  name: string,
): GitFixture {
  return createShortGitFixture(name, {
    "README.md": "initial\n",
    [E2E_TARGET_PATH]: E2E_INITIAL_CONTENT,
  });
}

function nowIso(): string {
  return new Date().toISOString();
}

function jsonEscaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

export const multitaskDeliveryCases: VerificationCase[] = [
  {
    id: "MT-11",
    title: "Worktree anomalies are reported without destructive repair",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2"],
    async run(ctx) {
      requireReal(ctx, "MT-11");
      const fixture = withFixture(ctx, "mt11");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot, { provider: null });
        const missing = await sup.createTask({ title: "Missing worktree" });
        const moved = await sup.createTask({ title: "Moved worktree" });
        const detached = await sup.createTask({ title: "Detached worktree" });
        const dirty = await sup.createTask({ title: "Dirty worktree" });
        const diverged = await sup.createTask({ title: "Diverged task" });
        const { buildAnomalyPanelView } = hostModules(ctx.workspaceRoot).taskViewModel;

        const branchExists = (record: any): boolean =>
          gitAllowFailure(fixture.root, [
            "show-ref",
            "--verify",
            "--quiet",
            `refs/heads/${record.branchName}`,
          ]).status === 0;

        // --- Missing worktree -------------------------------------------------
        const missingRecord = missing.record;
        fs.rmSync(missingRecord.worktreePath, { recursive: true, force: true });
        const missingView = await sup.getTask(missingRecord.taskId);
        assert.ok(missingView.conditions.includes("worktree_missing"), JSON.stringify(missingView.conditions));
        assert.equal(missingView.runtime.slot, "cold");
        assert.equal(missingView.runtime.sidecarPid, null);
        const missingActivation = await sup.activate(missingRecord.taskId, "focus");
        assert.equal(missingActivation.state, "blocked");
        assert.ok(missingActivation.conditions.includes("worktree_missing"));
        await expectTaskError(
          () => sup.startRun(missingRecord.taskId, "objective", "message"),
          "TASK_WORKTREE_INVALID",
        );
        assert.equal(fs.existsSync(missingRecord.worktreePath), false, "missing worktree is not recreated");
        assert.equal(branchExists(missingRecord), true, "task branch is not deleted");
        assert.equal(
          git(fixture.root, ["branch", "--list", missingRecord.branchName]).includes(missingRecord.branchName),
          true,
          "missing worktree branch remains in the project repository",
        );
        const missingSummary = await sup.getTaskSummary(missingRecord.taskId);
        const missingPanel = buildAnomalyPanelView(missingSummary);
        assert.equal(missingPanel.unavailable, true);
        assert.equal(missingPanel.anomalies.some((item: any) => item.condition === "worktree_missing"), true);
        assert.deepEqual(missingPanel.autoRepairActions, [], "no automatic repair action exists");
        assert.equal(missingPanel.terminalEnabled, true, "terminal escape remains available");

        // --- Moved worktree ---------------------------------------------------
        const movedRecord = moved.record;
        const movedDestination = path.join(fixture.dir, "moved-worktree");
        git(fixture.root, ["worktree", "move", movedRecord.worktreePath, movedDestination]);
        assert.equal(fs.existsSync(movedRecord.worktreePath), false);
        assert.equal(fs.existsSync(movedDestination), true);
        const movedView = await sup.getTask(movedRecord.taskId);
        assert.ok(movedView.conditions.includes("worktree_moved"), JSON.stringify(movedView.conditions));
        assert.equal(movedView.record.worktreePath, movedRecord.worktreePath, "host never auto-adopts moved path");
        const movedActivation = await sup.activate(movedRecord.taskId, "focus");
        assert.equal(movedActivation.state, "blocked");
        await expectTaskError(
          () => sup.startRun(movedRecord.taskId, "objective", "message"),
          "TASK_WORKTREE_INVALID",
        );
        assert.equal(fs.existsSync(movedRecord.worktreePath), false, "moved worktree path is not recreated");
        assert.equal(fs.existsSync(movedDestination), true, "moved worktree is left intact");

        // --- Detached HEAD / branch mismatch ----------------------------------
        const detachedRecord = detached.record;
        git(detachedRecord.worktreePath, ["checkout", "--detach"]);
        const detachedView = await sup.getTask(detachedRecord.taskId);
        assert.ok(
          detachedView.conditions.includes("branch_mismatch"),
          JSON.stringify(detachedView.conditions),
        );
        const detachedActivation = await sup.activate(detachedRecord.taskId, "focus");
        assert.equal(detachedActivation.state, "blocked");
        await expectTaskError(
          () => sup.startRun(detachedRecord.taskId, "objective", "message"),
          "TASK_WORKTREE_INVALID",
        );
        const symbolic = gitAllowFailure(detachedRecord.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
        assert.notEqual(symbolic.status, 0, "detached HEAD is never switched back automatically");
        assert.equal(branchExists(detachedRecord), true);

        // --- Dirty worktree ---------------------------------------------------
        const dirtyRecord = dirty.record;
        const dirtyFile = path.join(dirtyRecord.worktreePath, "uncommitted-work.txt");
        fs.writeFileSync(dirtyFile, "uncommitted work stays\n", "utf8");
        const dirtyView = await sup.getTask(dirtyRecord.taskId);
        assert.ok(dirtyView.conditions.includes("worktree_dirty"), JSON.stringify(dirtyView.conditions));
        const dirtySummary = await sup.getTaskSummary(dirtyRecord.taskId);
        assert.equal(dirtySummary.merge.ready, false);
        assert.equal(dirtySummary.merge.reason, "dirty");
        const dirtyPanel = buildAnomalyPanelView(dirtySummary);
        assert.equal(dirtyPanel.unavailable, false, "dirty is informational for normal work");
        assert.equal(
          dirtyPanel.anomalies.some((item: any) => item.condition === "worktree_dirty" && item.severity === "warning"),
          true,
        );
        assert.deepEqual(dirtyPanel.autoRepairActions, []);
        // Dirty task can still run; no unresolved/active issue exists.
        const dirtyActivation = await sup.activate(dirtyRecord.taskId, "focus");
        assert.equal(dirtyActivation.state, "live");
        const dirtyRun = await sup.startRun(dirtyRecord.taskId, "dirty run", "dirty run");
        assert.equal(dirtyRun.ok, true, JSON.stringify(dirtyRun));
        await waitForRunPhase(sup, dirtyRecord.taskId, ["running"]);
        const dirtyCancel = await sup.cancelRun(dirtyRecord.taskId, "test cleanup");
        assert.equal(dirtyCancel.ok, true, JSON.stringify(dirtyCancel));
        await waitForRunPhase(sup, dirtyRecord.taskId, ["cancelled"]);
        // Merge is blocked while dirty; nothing is reset/cleaned/stashed.
        const dirtyBaseHead = git(fixture.root, ["rev-parse", "HEAD"]);
        const dirtyTaskHead = git(dirtyRecord.worktreePath, ["rev-parse", "HEAD"]);
        const dirtyMerge = await sup.mergeTask({
          taskId: dirtyRecord.taskId,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: dirtyBaseHead,
          expectedTaskHead: dirtyTaskHead,
          confirmed: true,
        });
        assert.equal(dirtyMerge.kind, "blocked");
        assert.equal(dirtyMerge.reason, "dirty");
        assert.equal(fs.readFileSync(dirtyFile, "utf8"), "uncommitted work stays\n");
        assert.equal(git(dirtyRecord.worktreePath, ["rev-parse", "HEAD"]), dirtyTaskHead);
        // Archive preserves the dirty worktree intact.
        const dirtyArchived = await sup.archiveTask(dirtyRecord.taskId);
        assert.equal(dirtyArchived.record.state, "archived");
        assert.ok(typeof dirtyArchived.record.archivedAt === "string");
        assert.equal(fs.readFileSync(dirtyFile, "utf8"), "uncommitted work stays\n");
        assert.equal(fs.existsSync(dirtyRecord.worktreePath), true);
        assert.equal(branchExists(dirtyRecord), true);

        // --- Diverged task ----------------------------------------------------
        const divergedRecord = diverged.record;
        const taskSideHead = commitFile(
          divergedRecord.worktreePath,
          "task-side.txt",
          "task change\n",
          "task commit",
        );
        const baseSideHead = commitFile(
          fixture.root,
          "base-side.txt",
          "base change\n",
          "base commit",
        );
        const divergedView = await sup.getTask(divergedRecord.taskId);
        assert.ok(
          divergedView.conditions.includes("manual_merge_required"),
          JSON.stringify(divergedView.conditions),
        );
        const divergedSummary = await sup.getTaskSummary(divergedRecord.taskId);
        assert.equal(divergedSummary.merge.ready, false);
        assert.equal(divergedSummary.merge.reason, "manual_merge_required");
        // A diverged task remains available for work.
        const divergedActivation = await sup.activate(divergedRecord.taskId, "focus");
        assert.equal(divergedActivation.state, "live");
        const divergedRun = await sup.startRun(divergedRecord.taskId, "resume work", "resume work");
        assert.equal(divergedRun.ok, true, JSON.stringify(divergedRun));
        await waitForRunPhase(sup, divergedRecord.taskId, ["running"]);
        await sup.cancelRun(divergedRecord.taskId, "test cleanup");
        await waitForRunPhase(sup, divergedRecord.taskId, ["cancelled"]);
        const divergedMerge = await sup.mergeTask({
          taskId: divergedRecord.taskId,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: baseSideHead,
          expectedTaskHead: taskSideHead,
          confirmed: true,
        });
        assert.equal(divergedMerge.kind, "manual_merge_required");
        assert.equal(divergedMerge.reason, "diverged");
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), baseSideHead, "base branch unchanged");
        assert.equal(git(divergedRecord.worktreePath, ["rev-parse", "HEAD"]), taskSideHead, "task worktree unchanged");
        assert.equal(fs.existsSync(path.join(divergedRecord.worktreePath, "base-side.txt")), false);
        assert.equal(fs.existsSync(path.join(fixture.root, "task-side.txt")), false);
        assert.equal(git(fixture.root, ["status", "--porcelain"]), "");
        assert.equal(git(divergedRecord.worktreePath, ["status", "--porcelain"]), "");
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-12",
    title: "Fast-forward merge succeeds only with exact confirmed heads and clean trees",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2"],
    async run(ctx) {
      requireReal(ctx, "MT-12");
      const fixture = withFixture(ctx, "mt12");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot, { provider: null });
        const a = await sup.createTask({ title: "FF merge task" });
        const b = await sup.createTask({ title: "Dirty task" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        assert.equal((await sup.activate(idB, "focus")).state, "live");
        const baseHead = git(fixture.root, ["rev-parse", "HEAD"]);
        const taskHeadA = commitFile(
          a.record.worktreePath,
          "feature-ff.txt",
          "fast forward feature\n",
          "task feature commit",
        );
        const taskHeadB = commitFile(
          b.record.worktreePath,
          "feature-b.txt",
          "dirty feature\n",
          "task b commit",
        );

        const readiness = await sup.mergeReadiness(idA);
        assert.equal(readiness.ready, true, JSON.stringify(readiness));
        assert.equal(readiness.baseBranch, fixture.baseBranch);
        assert.equal(readiness.baseHead, baseHead);
        assert.equal(readiness.taskHead, taskHeadA);

        // Explicit confirmation is required; absent/false confirmation performs
        // no Git change.
        const unconfirmed = await sup.mergeTask({
          taskId: idA,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: baseHead,
          expectedTaskHead: taskHeadA,
          confirmed: false,
        });
        assert.equal(unconfirmed.kind, "blocked");
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), baseHead);

        // Stale confirmations return confirmation_mismatch with no Git change.
        const staleBase = await sup.mergeTask({
          taskId: idA,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: "0".repeat(40),
          expectedTaskHead: taskHeadA,
          confirmed: true,
        });
        assert.equal(staleBase.kind, "confirmation_mismatch");
        assert.equal(staleBase.actualBaseHead, baseHead);
        assert.equal(staleBase.actualTaskHead, taskHeadA);
        const staleTask = await sup.mergeTask({
          taskId: idA,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: baseHead,
          expectedTaskHead: "0".repeat(40),
          confirmed: true,
        });
        assert.equal(staleTask.kind, "confirmation_mismatch");
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), baseHead);
        assert.equal(git(fixture.root, ["rev-parse", `refs/heads/${a.record.branchName}`]), taskHeadA);

        // Dirty project root blocks the merge without change.
        const dirtyBaseFile = path.join(fixture.root, "base-untracked.txt");
        fs.writeFileSync(dirtyBaseFile, "base dirt\n", "utf8");
        const blockedBaseDirty = await sup.mergeTask({
          taskId: idA,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: baseHead,
          expectedTaskHead: taskHeadA,
          confirmed: true,
        });
        assert.equal(blockedBaseDirty.kind, "blocked");
        assert.equal(blockedBaseDirty.reason, "base_dirty");
        fs.rmSync(dirtyBaseFile);
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), baseHead);

        // Dirty task worktree blocks the merge without change.
        const dirtyTaskFile = path.join(b.record.worktreePath, "dirty-task.txt");
        fs.writeFileSync(dirtyTaskFile, "task dirt\n", "utf8");
        const dirtyReadiness = await sup.mergeReadiness(idB);
        assert.equal(dirtyReadiness.ready, false);
        assert.equal(dirtyReadiness.reason, "dirty");
        const blockedDirty = await sup.mergeTask({
          taskId: idB,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: baseHead,
          expectedTaskHead: taskHeadB,
          confirmed: true,
        });
        assert.equal(blockedDirty.kind, "blocked");
        assert.equal(blockedDirty.reason, "dirty");
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), baseHead);
        assert.equal(fs.readFileSync(dirtyTaskFile, "utf8"), "task dirt\n");

        // Valid exact confirmation fast-forwards the project branch.
        const merged = await sup.mergeTask({
          taskId: idA,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: baseHead,
          expectedTaskHead: taskHeadA,
          confirmed: true,
        });
        assert.equal(merged.kind, "fast_forwarded", JSON.stringify(merged));
        assert.equal(merged.fromHead, baseHead);
        assert.equal(merged.toHead, taskHeadA);
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), taskHeadA);
        assert.equal(git(fixture.root, ["symbolic-ref", "--short", "HEAD"]), fixture.baseBranch);
        assert.equal(
          git(fixture.root, ["rev-list", "--merges", `${baseHead}..HEAD`]),
          "",
          "no merge commit was created",
        );
        const parentLines = git(fixture.root, ["cat-file", "-p", "HEAD"])
          .split(/\r?\n/)
          .filter(line => line.startsWith("parent "));
        assert.equal(parentLines.length, 1, "fast-forward keeps single-parent history");
        // Task branch, worktree, Canon and storage remain in place.
        assert.equal(git(fixture.root, ["rev-parse", `refs/heads/${a.record.branchName}`]), taskHeadA);
        assert.equal(fs.existsSync(a.record.worktreePath), true);
        assert.equal(
          fs.readFileSync(path.join(a.record.worktreePath, "feature-ff.txt"), "utf8"),
          "fast forward feature\n",
        );
        assertCanonValid(sup.layout.pathsFor(a.record).canonPath, idA);
        assert.equal(fs.existsSync(path.join(a.record.storageDir, "blobs")), true);

        // Repeating with current heads is up_to_date and changes nothing.
        const again = await sup.mergeTask({
          taskId: idA,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: taskHeadA,
          expectedTaskHead: taskHeadA,
          confirmed: true,
        });
        assert.equal(again.kind, "up_to_date", JSON.stringify(again));
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), taskHeadA);
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-13",
    title: "Divergence yields manual_merge_required and the terminal escape hatch is host/UI-only",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2"],
    async run(ctx) {
      requireReal(ctx, "MT-13");
      const fixture = withFixture(ctx, "mt13");
      let sup: any = null;
      const terminalCalls: any[] = [];
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot, {
          provider: null,
          openTerminal: async (input: { taskId: string; worktreePath: string }) => {
            terminalCalls.push(input);
            return true;
          },
        });
        const a = await sup.createTask({ title: "Manual merge task" });
        const idA = a.record.taskId;
        const taskHead = commitFile(
          a.record.worktreePath,
          "task-side.txt",
          "task side content\n",
          "task divergence commit",
        );
        const baseHead = commitFile(
          fixture.root,
          "base-side.txt",
          "base side content\n",
          "base divergence commit",
        );
        const view = await sup.getTask(idA);
        assert.ok(view.conditions.includes("manual_merge_required"), JSON.stringify(view.conditions));
        assert.equal(view.record.state, "active");
        const readiness = await sup.mergeReadiness(idA);
        assert.equal(readiness.ready, false);
        assert.equal(readiness.reason, "manual_merge_required");
        const outcome = await sup.mergeTask({
          taskId: idA,
          baseBranch: fixture.baseBranch,
          expectedBaseHead: baseHead,
          expectedTaskHead: taskHead,
          confirmed: true,
        });
        assert.equal(outcome.kind, "manual_merge_required");
        assert.equal(outcome.reason, "diverged");
        assert.equal(outcome.baseHead, baseHead);
        assert.equal(outcome.taskHead, taskHead);
        // Nothing was merged, rebased, or conflict-resolved.
        assert.equal(git(fixture.root, ["rev-parse", "HEAD"]), baseHead);
        assert.equal(git(a.record.worktreePath, ["rev-parse", "HEAD"]), taskHead);
        assert.equal(fs.existsSync(path.join(a.record.worktreePath, "base-side.txt")), false);
        assert.equal(fs.existsSync(path.join(fixture.root, "task-side.txt")), false);
        assert.equal(git(fixture.root, ["status", "--porcelain"]), "");
        assert.equal(git(a.record.worktreePath, ["status", "--porcelain"]), "");
        assert.equal(fs.existsSync(path.join(fixture.root, ".git", "MERGE_HEAD")), false);
        assert.equal(fs.existsSync(path.join(fixture.root, ".git", "rebase-merge")), false);
        assert.equal(fs.existsSync(path.join(fixture.root, ".git", "rebase-apply")), false);
        assert.equal(
          fs.readFileSync(path.join(a.record.worktreePath, "task-side.txt"), "utf8"),
          "task side content\n",
        );
        // Task remains usable for work.
        assert.equal((await sup.activate(idA, "focus")).state, "live");
        const run = await sup.startRun(idA, "continue work", "continue work");
        assert.equal(run.ok, true, JSON.stringify(run));
        await waitForRunPhase(sup, idA, ["running"]);
        await sup.cancelRun(idA, "cleanup");
        await waitForRunPhase(sup, idA, ["cancelled"]);

        // UI merge result exposes the terminal escape hatch; the host terminal
        // port is validated and only invoked through the host-only callback.
        const { buildMergeOutcomeView } = hostModules(ctx.workspaceRoot).taskViewModel;
        const outcomeView = buildMergeOutcomeView(outcome);
        assert.equal(outcomeView.kind, "manual_merge_required");
        assert.equal(outcomeView.showTerminalEscape, true);
        assert.equal(/terminal/i.test(outcomeView.detail), true);
        const terminal = await sup.openTerminalInWorktree(idA);
        assert.deepEqual(terminal, {
          opened: true,
          taskId: idA,
          worktreePath: a.record.worktreePath,
        });
        assert.equal(terminalCalls.length, 1);
        assert.deepEqual(terminalCalls[0], { taskId: idA, worktreePath: a.record.worktreePath });
        // Invalid worktree -> worktree_invalid and no callback invocation.
        const broken = await sup.createTask({ title: "Broken worktree" });
        fs.rmSync(broken.record.worktreePath, { recursive: true, force: true });
        const invalidTerminal = await sup.openTerminalInWorktree(broken.record.taskId);
        assert.equal(invalidTerminal.opened, false);
        assert.equal(invalidTerminal.reason, "worktree_invalid");
        assert.equal(terminalCalls.length, 1);

        // Terminal/merge are not agent tools or automation methods.
        const automation = await import("@violette/automation-api");
        assert.deepEqual([...TOOL_NAMES].sort(), ["edit", "read", "write"]);
        assert.equal(
          [...automation.READ_ONLY_METHODS].some((method: string) =>
            /terminal|merge/i.test(method),
          ),
          false,
          "terminal/merge are not automation methods",
        );
        assert.equal(
          Object.keys(RPC_METHODS).some(key => /terminal|merge/i.test(key)),
          false,
        );
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }

      // Without a terminal callback the host port reports unsupported.
      const fixture2 = withFixture(ctx, "mt13-unsupported");
      let sup2: any = null;
      try {
        sup2 = await startSupervisor(fixture2, ctx.workspaceRoot, { provider: null });
        const task = await sup2.createTask({ title: "No terminal backend" });
        const result = await sup2.openTerminalInWorktree(task.record.taskId);
        assert.deepEqual(result, {
          opened: false,
          taskId: task.record.taskId,
          reason: "unsupported",
        });
      } finally {
        await cleanupSupervisor(sup2);
        fixture2.cleanup();
      }
    },
  },

  {
    id: "MT-14",
    title: "Archive keeps files; removal and branch deletion are not offered in v0.3.0",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2"],
    async run(ctx) {
      requireReal(ctx, "MT-14");
      const fixture = withFixture(ctx, "mt14");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot);
        const a = await sup.createTask({ title: "Archive keep task" });
        const b = await sup.createTask({ title: "Archive busy task" });
        const idA = a.record.taskId;
        const idB = b.record.taskId;
        const completed = await completeDeterministicRun(sup, idA);
        const pathsA = sup.layout.pathsFor(a.record);
        const pidA = (await sup.getTask(idA)).runtime.sidecarPid;
        assert.ok(typeof pidA === "number" && pidA > 0);
        assert.equal(
          fs.readFileSync(path.join(a.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );
        const archiveHead = git(a.record.worktreePath, ["rev-parse", "HEAD"]);
        const canonScanBefore = assertCanonValid(pathsA.canonPath, idA);

        // Active-run task cannot be archived.
        assert.equal((await sup.activate(idB, "focus")).state, "live");
        const startB = await sup.startRun(idB, "busy", "busy");
        assert.equal(startB.ok, true);
        await waitForPendingApproval(sup, idB);
        await expectTaskError(() => sup.archiveTask(idB), "TASK_STATE_CONFLICT");
        await sup.cancelRun(idB, "cleanup");
        await waitForRunPhase(sup, idB, ["cancelled"]);

        // Archive stops only that task's sidecar and preserves every resource.
        const archived = await sup.archiveTask(idA);
        assert.equal(archived.record.state, "archived");
        assert.ok(typeof archived.record.archivedAt === "string");
        assert.equal(archived.runtime.slot, "cold");
        assert.equal(archived.runtime.sidecarPid, null);
        assert.equal(isProcessAlive(pidA), false, "archive stopped the sidecar");
        assert.equal(fs.existsSync(a.record.worktreePath), true, "worktree preserved");
        assert.equal(
          fs.readFileSync(path.join(a.record.worktreePath, E2E_TARGET_PATH), "utf8"),
          E2E_UPDATED_CONTENT,
        );
        assert.equal(git(fixture.root, ["rev-parse", `refs/heads/${a.record.branchName}`]), archiveHead);
        assert.equal(fs.existsSync(pathsA.canonPath), true, "Canon preserved");
        const canonScanAfter = assertCanonValid(pathsA.canonPath, idA);
        assert.ok(canonScanAfter.rows.length >= canonScanBefore.rows.length);
        assert.equal(fs.existsSync(pathsA.blobDir), true, "blobs preserved");
        const listed = await sup.listTasks();
        assert.ok(listed.some((view: any) => view.record.taskId === idA && view.record.state === "archived"));
        // Archived tasks are not auto-restored.
        await sup.stopAll();
        sup = await startSupervisor(fixture, ctx.workspaceRoot);
        await sup.restore(idA);
        const archivedAfterRestore = await sup.getTask(idA);
        assert.equal(archivedAfterRestore.record.state, "archived");
        assert.equal(archivedAfterRestore.runtime.slot, "cold");
        assert.equal(archivedAfterRestore.runtime.sidecarPid, null);

        // v0.3.0 offers neither task removal nor branch deletion.
        await expectTaskError(
          () =>
            sup.removeTask({
              taskId: idA,
              confirmCleanWorktreeRemoval: true,
              confirmTaskStorageRemoval: true,
              deleteBranch: { confirmed: true, expectedHead: archiveHead },
            }),
          "TASK_STATE_CONFLICT",
        );
        assert.equal(fs.existsSync(a.record.worktreePath), true, "failed removal deletes nothing");
        assert.equal(git(fixture.root, ["rev-parse", `refs/heads/${a.record.branchName}`]), archiveHead);
        assert.equal(fs.existsSync(pathsA.canonPath), true);
        assert.equal(fs.existsSync(pathsA.blobDir), true);
        const supervisorMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(sup));
        assert.equal(
          supervisorMethods.some(name => /deleteBranch|deleteMergedBranch|removeBranch|deleteTask|purge/i.test(name)),
          false,
          `unexpected deletion API on TaskSupervisor: ${supervisorMethods.join(",")}`,
        );
        assert.equal(
          supervisorMethods.some(name => /^deleteMergedBranch$|^removeTask$/i.test(name) && name !== "removeTask"),
          false,
        );
        const modules = hostModules(ctx.workspaceRoot);
        const gitPortMethods = Object.getOwnPropertyNames(modules.tasks.NodeGitPort.prototype);
        assert.equal(
          gitPortMethods.some(name => /delete|removeBranch|force|reset|clean|stash/i.test(name) && name !== "removeWorktree"),
          false,
          `unexpected Git port method: ${gitPortMethods.join(",")}`,
        );
        assert.equal(gitPortMethods.includes("removeWorktree"), true);
        assert.equal(gitPortMethods.includes("deleteMergedBranch"), false);
        const taskViewModel = modules.taskViewModel;
        assert.equal(
          Object.keys(taskViewModel).some(name => /deleteBranch|removeTask|deleteTask/i.test(name)),
          false,
          "UI view models expose no deletion surface",
        );
        const automation = await import("@violette/automation-api");
        assert.equal(
          [...automation.READ_ONLY_METHODS].some((method: string) => /remove|delete/i.test(method)),
          false,
        );

        // Unarchive returns the task to active without deleting anything.
        const restored = await sup.unarchiveTask(idA);
        assert.equal(restored.record.state, "active");
        assert.equal(restored.record.archivedAt, null);
        assert.equal(fs.existsSync(a.record.worktreePath), true);
        assert.equal(git(fixture.root, ["rev-parse", `refs/heads/${a.record.branchName}`]), archiveHead);
        assertCanonValid(pathsA.canonPath, idA);
        assert.equal(completed.runId.length > 0, true);
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-15",
    title: "Task limits 20/100, disk/Canon warnings at 2 GiB/64 MiB, sanitized per-task diagnostics",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2"],
    async run(ctx) {
      requireReal(ctx, "MT-15");
      // Defaults and constants.
      const fixtureA = withFixture(ctx, "mt15-defaults");
      let supDefaults: any = null;
      try {
        const modules = hostModules(ctx.workspaceRoot);
        assert.equal(modules.tasks.DEFAULT_CANON_WARNING_BYTES, 64 * 1024 * 1024);
        assert.equal(modules.tasks.DEFAULT_TASK_DISK_WARNING_BYTES, 2 * 1024 * 1024 * 1024);
        assert.equal(CONTRACT_VERSION, "2.0.0");
        supDefaults = await startSupervisor(fixtureA, ctx.workspaceRoot, { provider: null });
        assert.deepEqual(supDefaults.limits, {
          maxLiveSidecars: 2,
          maxActiveTasks: 20,
          maxTotalTasks: 100,
        });
        // Exercise the real 20-active default: 20 succeed, the 21st fails
        // before any Git branch/worktree is created.
        for (let index = 0; index < 20; index += 1) {
          await supDefaults.createTask({ title: `Default active limit ${index}` });
        }
        assert.equal((await supDefaults.listTasks()).length, 20);
        await expectTaskError(
          () => supDefaults.createTask({ title: "Default active overflow" }),
          "TASK_LIMIT_REACHED",
        );
        assert.equal(
          git(fixtureA.root, ["branch", "--list", "violette/task-*"])
            .split(/\r?\n/).filter(line => line.trim().length > 0).length,
          20,
          "21st active task created no Git branch",
        );
        const archivedOne = await supDefaults.archiveTask(
          (await supDefaults.listTasks())[0].record.taskId,
        );
        assert.equal(archivedOne.record.state, "archived");
        const afterArchive = await supDefaults.createTask({ title: "Default active after archive" });
        assert.equal(afterArchive.record.state, "active");
        assert.equal((await supDefaults.listTasks()).length, 21);
      } finally {
        await cleanupSupervisor(supDefaults);
        fixtureA.cleanup();
      }

      // Active/total limit enforcement (configured small for speed) happens
      // before any Git mutation.
      const fixtureLimits = withFixture(ctx, "mt15-limits");
      let supLimits: any = null;
      try {
        supLimits = await startSupervisor(fixtureLimits, ctx.workspaceRoot, {
          provider: null,
          maxLiveSidecars: 2,
          maxActiveTasks: 2,
          maxTotalTasks: 3,
        });
        const one = await supLimits.createTask({ title: "Limit one" });
        const two = await supLimits.createTask({ title: "Limit two" });
        const branches = () =>
          git(fixtureLimits.root, ["branch", "--list", "violette/task-*"])
            .split(/\r?\n/)
            .filter(line => line.trim().length > 0).length;
        assert.equal(branches(), 2);
        await expectTaskError(
          () => supLimits.createTask({ title: "Limit active overflow" }),
          "TASK_LIMIT_REACHED",
        );
        assert.equal(branches(), 2, "active limit enforced before Git branch creation");
        assert.equal((await supLimits.listTasks()).length, 2);
        await supLimits.archiveTask(one.record.taskId);
        const three = await supLimits.createTask({ title: "Limit three" });
        assert.equal((await supLimits.listTasks()).length, 3);
        await expectTaskError(
          () => supLimits.createTask({ title: "Limit total overflow" }),
          "TASK_LIMIT_REACHED",
        );
        assert.equal(branches(), 3, "total limit enforced before Git branch creation");
        assert.equal(three.record.state, "active");
        assert.equal(two.record.taskId.length > 0, true);
      } finally {
        await cleanupSupervisor(supLimits);
        fixtureLimits.cleanup();
      }

      // Metrics, 64 MiB Canon warning, disk threshold, sanitized diagnostics.
      const fixture = withFixture(ctx, "mt15-metrics");
      let sup: any = null;
      try {
        const notifications: any[] = [];
        sup = await startSupervisor(fixture, ctx.workspaceRoot, {
          onNotification: (notification: any) => notifications.push(notification),
        });
        const A = await sup.createTask({ title: "MT15-ALPHA-ONLY" });
        const B = await sup.createTask({ title: "MT15-BETA-ONLY" });
        const idA = A.record.taskId;
        const idB = B.record.taskId;
        const fileSecretA = "MT15-FILE-SECRET-ALPHA";
        const fileSecretB = "MT15-FILE-SECRET-BETA";
        fs.writeFileSync(path.join(A.record.worktreePath, "secret-a.txt"), fileSecretA, "utf8");
        fs.writeFileSync(path.join(B.record.worktreePath, "secret-b.txt"), fileSecretB, "utf8");

        // A real deterministic run gives A durable Canon and blobs.
        await completeDeterministicRun(sup, idA);
        const summaryA = await sup.getTaskSummary(idA);
        const summaryB = await sup.getTaskSummary(idB);
        assert.equal(typeof summaryA.metrics.disk.totalBytes, "number");
        assert.ok(summaryA.metrics.disk.worktreeBytes > 0, "worktree bytes measured");
        assert.ok(summaryA.metrics.disk.canonBytes > 0, "Canon bytes measured");
        assert.ok(summaryA.metrics.disk.blobBytes >= 0, "blob bytes measured");
        assert.equal(
          summaryA.metrics.disk.totalBytes,
          summaryA.metrics.disk.worktreeBytes +
            summaryA.metrics.disk.canonBytes +
            summaryA.metrics.disk.blobBytes +
            summaryA.metrics.disk.otherBytes,
          "total equals component bytes",
        );
        assert.equal(typeof summaryA.metrics.disk.partial, "boolean");
        assert.equal(Number.isNaN(Date.parse(summaryA.metrics.disk.measuredAt)), false);
        assert.equal(summaryA.metrics.canonWarning, false);
        assert.equal(summaryA.metrics.diskWarning, false);

        // Per-task summaries never leak another task's metadata, paths or file content.
        const jsonA = JSON.stringify(summaryA);
        const jsonB = JSON.stringify(summaryB);
        for (const forbidden of [
          "MT15-BETA-ONLY",
          idB,
          jsonEscaped(B.record.worktreePath),
          B.record.branchName,
          fileSecretB,
          fileSecretA,
        ]) {
          assert.equal(jsonA.includes(forbidden), false, `A summary leaked ${forbidden}`);
        }
        for (const forbidden of [
          "MT15-ALPHA-ONLY",
          idA,
          jsonEscaped(A.record.worktreePath),
          A.record.branchName,
          fileSecretA,
          fileSecretB,
        ]) {
          assert.equal(jsonB.includes(forbidden), false, `B summary leaked ${forbidden}`);
        }
        assert.equal(summaryA.record.worktreePath, A.record.worktreePath, "own worktree path is reported");
        const listAll = await sup.listTaskSummaries();
        const listA = JSON.stringify(listAll.find((item: any) => item.record.taskId === idA));
        assert.equal(listA.includes("MT15-BETA-ONLY"), false);
        assert.equal(listA.includes(fileSecretB), false);

        // Canon warning appears per task at the 64 MiB threshold without writing
        // Canon or emitting an event. Synthetic padding file in the task's own
        // Canon directory (no sidecar started, no Canon row appended).
        const C = await sup.createTask({ title: "Canon warning fixture" });
        const idC = C.record.taskId;
        const pathsC = sup.layout.pathsFor(C.record);
        const padding = path.join(pathsC.canonDir, "synthetic-padding.bin");
        const paddingBytes = 64 * 1024 * 1024 + 1;
        try {
          fs.writeFileSync(padding, "");
          fs.truncateSync(padding, paddingBytes);
          if (fs.statSync(padding).size !== paddingBytes) {
            const buffer = Buffer.alloc(paddingBytes);
            fs.writeFileSync(padding, buffer);
          }
        } catch {
          fs.writeFileSync(padding, Buffer.alloc(paddingBytes));
        }
        assert.ok(fs.statSync(padding).size >= 64 * 1024 * 1024);
        const summaryC = await sup.getTaskSummary(idC);
        assert.ok(summaryC.metrics.canonSizeBytes >= 64 * 1024 * 1024);
        assert.equal(summaryC.metrics.canonWarning, true, "64 MiB Canon warning is per task");
        assert.equal(summaryA.metrics.canonSizeBytes >= 64 * 1024 * 1024, false);
        assert.equal(sup.getTaskSnapshot(idC)?.lastSeq ?? -1, -1, "metrics write no Canon row/event");
        assert.equal(fs.existsSync(pathsC.canonPath), false, "metrics never create a Canon branch");
        assert.equal(JSON.stringify(notifications).includes("canon"), false, "no Canon warning event/notification");

        // Disk warning threshold behavior (default pushed to 2 GiB; configured
        // override exercised with a small synthetic blob file).
        const D = await sup.createTask({ title: "Disk warning fixture" });
        const pathsD = sup.layout.pathsFor(D.record);
        fs.writeFileSync(path.join(pathsD.blobDir, "disk-padding.bin"), Buffer.alloc(4096));
        const smallThresholdSup = await startSupervisor(fixture, ctx.workspaceRoot, {
          provider: null,
          maxTaskDiskBytes: 1024,
        });
        try {
          const smallSummary = await smallThresholdSup.getTaskSummary(D.record.taskId);
          assert.equal(smallSummary.metrics.diskWarning, true, "small diskWarning");
          assert.equal(smallSummary.metrics.disk.totalBytes > 1024, true, "small total > threshold");
          assert.equal(smallSummary.metrics.canonWarning, false, "small canonWarning");
        } finally {
          await smallThresholdSup.stopAll();
        }

        // Notifications carry only sanitized metadata; never content or paths.
        const longTitle = `MT15-${"z".repeat(120)}`;
        const E = await sup.createTask({ title: longTitle });
        const startE = await sup.startRun(E.record.taskId, "approval notification", "approval notification");
        assert.equal(startE.ok, true, JSON.stringify(startE));
        await waitForPendingApproval(sup, E.record.taskId);
        const approvalNotification = notifications.find(
          (item: any) => item.taskId === E.record.taskId && item.kind === "approval_requested",
        );
        assert.ok(approvalNotification, "approval notification emitted");
        assert.equal(Object.keys(approvalNotification).sort().join(","), "at,kind,taskId,title");
        assert.ok(Array.from(String(approvalNotification.title)).length <= 80, "title truncated");
        assert.equal(/[\u0000-\u001f\u007f]/.test(approvalNotification.title), false);
        assert.equal(JSON.stringify(approvalNotification).includes(jsonEscaped(E.record.worktreePath)), false);
        assert.equal(JSON.stringify(notifications).includes(fileSecretA), false);
        assert.equal(JSON.stringify(notifications).includes(fileSecretB), false);
        await sup.cancelRun(E.record.taskId, "cleanup");
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-16",
    title: "Automation API 1.1 scopes: read-only vs E2E, taskId filtering, no cross-task payloads",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2"],
    async run(ctx) {
      requireReal(ctx, "MT-16");
      const fixture = withFixture(ctx, "mt16");
      let sup: any = null;
      let serverReadOnly: any = null;
      let serverE2e: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot, {
          maxLiveSidecars: 2,
          maxActiveTasks: 3,
          maxTotalTasks: 4,
        });
        const A = await sup.createTask({ title: "MT16-ALPHA-SECRET" });
        const B = await sup.createTask({ title: "MT16-BETA-SECRET" });
        const idA = A.record.taskId;
        const idB = B.record.taskId;
        sup.selectedTaskId = idA;
        await completeDeterministicRun(sup, idA);
        const modules = hostModules(ctx.workspaceRoot);
        assert.equal(modules.tasks.TaskSupervisor !== undefined, true);

        const backend = modules.automationBackend.createTaskAutomationBackend({
          supervisor: sup,
          providerSettings: async () => ({
            configured: false,
            saved: false,
            credentialStatus: "not-configured",
            keychainAvailable: true,
            provider: null,
          }),
          backendInfo: {
            backendPid: process.pid,
            backendBootId: "mt16-boot",
            startedAt: nowIso(),
            appVersion: "0.1.0",
            electronVersion: null,
            nodeVersion: process.version,
            userDataPath: fixture.stateDir,
          },
        });

        // --- Read-only profile ------------------------------------------------
        const readOnlyStateDir = path.join(ctx.tempDir, "automation-readonly");
        serverReadOnly = createAutomationServer({
          stateDir: readOnlyStateDir,
          profile: "read-only",
          build: { e2e: false },
          adapter: "violette-automation-adapter-readonly",
          backend,
        });
        await serverReadOnly.start();
        const client = await AutomationClient.connect({ stateDir: readOnlyStateDir });
        try {
          assert.equal(client.apiVersion, "1.1");
          const status = await client.getStatus();
          assert.equal(status.profile, "read-only");
          assert.equal(status.build.e2e, false);
          for (const method of READ_ONLY_METHODS) {
            assert.ok(status.methods.includes(method), `read-only method missing: ${method}`);
          }
          assert.ok(status.methods.includes("listTasks"));
          for (const forbidden of [
            "createTask",
            "archiveTask",
            "startTask",
            "cancelRun",
            "decideTool",
            "executeTool",
            "reconcileTool",
            "restartBackend",
            "restartSidecar",
            "armNamedFault",
          ]) {
            assert.equal(status.methods.includes(forbidden), false, `read-only advertised ${forbidden}`);
          }
          await assert.rejects(
            client.createTask("forbidden task"),
            (error: unknown) => error instanceof AutomationClientError && error.code === "METHOD_FORBIDDEN",
          );
          await assert.rejects(
            client.archiveTask(idA),
            (error: unknown) => error instanceof AutomationClientError && error.code === "METHOD_FORBIDDEN",
          );
          await assert.rejects(
            client.call("startTask", { taskId: idA, message: "x", objective: "x" }),
            (error: unknown) => error instanceof AutomationClientError && error.code === "METHOD_FORBIDDEN",
          );
          assert.equal((await sup.listTasks()).length, 2, "forbidden mutations changed nothing");

          // Sanitized listTasks: own paths only, no other task's fields/content.
          const listed = await client.listTasks();
          assert.equal(listed.apiVersion, "1.1");
          assert.deepEqual(listed.limits, { maxLiveSidecars: 2, maxActiveTasks: 3, maxTotalTasks: 4 });
          assert.equal(listed.tasks.length, 2);
          const summaryA = listed.tasks.find((task: any) => task.taskId === idA);
          const summaryB = listed.tasks.find((task: any) => task.taskId === idB);
          assert.ok(summaryA && summaryB);
          assert.equal(summaryA.worktreePath, A.record.worktreePath);
          assert.equal(summaryB.worktreePath, B.record.worktreePath);
          const summaryAJson = JSON.stringify(summaryA);
          const summaryBJson = JSON.stringify(summaryB);
          for (const forbidden of [
            "MT16-BETA-SECRET",
            idB,
            jsonEscaped(B.record.worktreePath),
            B.record.branchName,
            "alpha\nBETA\ngamma",
            "BETA",
          ]) {
            assert.equal(summaryAJson.includes(forbidden), false, `listTasks A leaked ${forbidden}`);
          }
          for (const forbidden of [
            "MT16-ALPHA-SECRET",
            idA,
            jsonEscaped(A.record.worktreePath),
            A.record.branchName,
            "alpha\nBETA\ngamma",
          ]) {
            assert.equal(summaryBJson.includes(forbidden), false, `listTasks B leaked ${forbidden}`);
          }

          // Task-scoped reads: exact task, or TASK_NOT_FOUND (internal code).
          const statusA = await client.getStatus({ taskId: idA });
          const statusB = await client.getStatus({ taskId: idB });
          assert.equal(statusA.task?.taskId, idA);
          assert.equal(statusB.task?.taskId, idB);
          const taskB = await client.getTask({ taskId: idB });
          assert.equal(taskB.task?.taskId, idB);
          const missingTaskId = "task-" + "f".repeat(16);
          await assert.rejects(
            client.getTask({ taskId: missingTaskId }),
            (error: unknown) => error instanceof AutomationClientError && error.code === "TASK_NOT_FOUND",
          );
          await assert.rejects(
            client.listEvents({ afterSeq: -1, taskId: missingTaskId }),
            (error: unknown) => error instanceof AutomationClientError && error.code === "TASK_NOT_FOUND",
          );
          const eventsA = await client.listEvents({ afterSeq: -1, taskId: idA });
          assert.equal(eventsA.taskId, idA);
          assert.ok(eventsA.events.length > 0);
          for (const event of eventsA.events) {
            assert.ok(event.taskId === null || event.taskId === idA, "A events are task-scoped");
            assert.equal(event.canonRef.branchId, idA);
            const runtimeScoped =
              event.type.startsWith("runtime.") || event.type.startsWith("canon.");
            assert.equal(
              event.schemaVersion,
              runtimeScoped ? "2.0.0" : "2.1.0",
              `${event.type} carries the negotiated run contract version`,
            );
          }
          assertSeqContiguous(eventsA.events, "automation A events");
          const eventsB = await client.listEvents({ afterSeq: -1, taskId: idB });
          assert.equal(eventsB.taskId, idB);
          assert.equal(
            eventsB.events.some((event: any) => event.runId !== null && eventsA.events.some((a: any) => a.runId === event.runId)),
            false,
          );
          // Task-scoped processes/review/errors never return another task's state.
          const processesA = await client.getRuntimeProcesses({ taskId: idA });
          const processesB = await client.getRuntimeProcesses({ taskId: idB });
          assert.notEqual(processesA.sidecar.pid ?? null, processesB.sidecar.pid ?? null);
          const viewA = await sup.getTask(idA);
          assert.equal(processesA.sidecar.pid, viewA.runtime.sidecarPid);
          const reviewA = await client.getReview({ toolCallId: "tool-missing", taskId: idA });
          assert.equal(JSON.stringify(reviewA).includes("BETA"), false);
          const errorsA = await client.getRecentErrors({ taskId: idA });
          assert.equal(errorsA.taskId, idA);

          // Task-scoped subscriptions: one task per subscription, branch-local seq.
          const subscriptionA = await client.subscribe({ afterSeq: -1, taskId: idA });
          assert.equal(subscriptionA.taskId, idA);
          const startB = await sup.startRun(idB, "B run", "B run");
          assert.equal(startB.ok, true, JSON.stringify(startB));
          const runB = String(startB.result?.runId ?? "");
          await waitForPendingApproval(sup, idB);
          await assert.rejects(
            subscriptionA.waitFor((event: any) => event.runId === runB, { timeoutMs: 300 }),
            (error: unknown) => error instanceof AutomationClientError && error.code === "TIMEOUT",
            "B events must never reach A's subscription",
          );
          const startA = await sup.startRun(idA, "A run", "A run");
          assert.equal(startA.ok, true, JSON.stringify(startA));
          const runA = String(startA.result?.runId ?? "");
          await waitForPendingApproval(sup, idA);
          const deliveredA = await subscriptionA.waitFor(
            (event: any) => event.runId === runA && event.type === "run.started",
            { timeoutMs: 10_000 },
          );
          assert.equal(deliveredA.seq >= 0, true);
          assert.ok(deliveredA.taskId === null || deliveredA.taskId === idA);
          assert.equal(deliveredA.canonRef.branchId, idA);
          await subscriptionA.unsubscribe();

          // 1.0 client defaults task-scoped reads to the focused task.
          sup.selectedTaskId = idA;
          const legacy = await AutomationClient.connect({ stateDir: readOnlyStateDir, apiVersion: "1.0" });
          try {
            assert.equal(legacy.apiVersion, "1.0");
            const legacyStatus = await legacy.getStatus();
            assert.equal(legacyStatus.task?.taskId, idA);
          } finally {
            legacy.close();
          }
        } finally {
          client.close();
        }
        await serverReadOnly.stop();
        serverReadOnly = null;

        // --- E2E profile ------------------------------------------------------
        const e2eStateDir = path.join(ctx.tempDir, "automation-e2e");
        serverE2e = createAutomationServer({
          stateDir: e2eStateDir,
          profile: "e2e",
          build: { e2e: true },
          adapter: "violette-automation-adapter-readonly",
          backend,
          control: { methods: {} },
        });
        await serverE2e.start();
        const e2e = await AutomationClient.connect({ stateDir: e2eStateDir });
        try {
          const status = await e2e.getStatus();
          assert.equal(status.profile, "e2e");
          assert.equal(status.build.e2e, true);
          assert.ok(status.methods.includes("createTask"));
          assert.ok(status.methods.includes("archiveTask"));
          const created = await e2e.createTask({ title: "MT16-E2E-CREATED" });
          assert.equal(created.apiVersion, "1.1");
          const createdId = created.task.taskId;
          assert.match(createdId, /^task-[0-9a-f]{16}$/);
          assert.equal(fs.existsSync(created.task.worktreePath), true);
          assert.equal(
            git(fixture.root, ["rev-parse", `refs/heads/${created.task.branchName}`]),
            fixture.baseCommit,
          );
          const afterCreate = await e2e.listTasks();
          assert.equal(afterCreate.tasks.some((task: any) => task.taskId === createdId), true);
          // Active limit (3) is enforced through the internal TASK_LIMIT_REACHED
          // code, not a runtime wire error.
          await assert.rejects(
            e2e.createTask({ title: "MT16-over-limit" }),
            (error: unknown) =>
              error instanceof AutomationClientError && error.code === "TASK_LIMIT_REACHED",
          );
          // Task-scoped events for the new task have their own branch-local seq.
          const newEvents = await e2e.listEvents({ afterSeq: -1, taskId: createdId });
          assert.equal(newEvents.taskId, createdId);
          const archived = await e2e.archiveTask({ taskId: createdId });
          assert.equal(archived.task.state, "archived");
          assert.equal(fs.existsSync(created.task.worktreePath), true, "archive kept the worktree");
          assert.equal(
            gitAllowFailure(fixture.root, [
              "show-ref",
              "--verify",
              "--quiet",
              `refs/heads/${created.task.branchName}`,
            ]).status,
            0,
            "archive kept the branch",
          );
          // Creating another task after archiving succeeds (total 4 <= 4).
          const fourth = await e2e.createTask({ title: "MT16-E2E-FOURTH" });
          assert.equal(fourth.task.state, "active");
        } finally {
          e2e.close();
        }
        await serverE2e.stop();
        serverE2e = null;
      } finally {
        if (serverReadOnly !== null) await serverReadOnly.stop().catch(() => undefined);
        if (serverE2e !== null) await serverE2e.stop().catch(() => undefined);
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },

  {
    id: "MT-17",
    title: "Wire-neutrality gate: frozen contracts/catalogs unchanged and Canon verifies",
    layer: "integration",
    requirement: REQUIREMENT,
    owners: ["M1", "M2", "M3"],
    async run(ctx) {
      requireReal(ctx, "MT-17");
      // Version constants and frozen catalogs.
      assert.equal(CONTRACT_VERSION, "2.0.0");
      assert.equal(RPC_PROTOCOL_VERSION, "2.0");
      assert.equal(CANON_VERSION, "2.0.0");
      assert.deepEqual([...TOOL_NAMES].sort(), ["edit", "read", "write"]);
      assert.deepEqual(
        [...COMMAND_TYPES],
        [
          "command.task.start",
          "command.run.cancel",
          "command.tool.propose",
          "command.tool.decide",
          "command.tool.execute",
          "command.tool.reconcile",
          "command.session.note",
        ],
      );
      assert.deepEqual(
        [...EVENT_TYPES],
        [
          "runtime.started",
          "runtime.restarted",
          "user.message",
          "run.started",
          "run.blocked",
          "run.unblocked",
          "run.cancel_requested",
          "run.cancelled",
          "run.completed",
          "run.failed",
          "provider.started",
          "provider.message_completed",
          "provider.aborted",
          "provider.failed",
          "session.summary_appended",
          "tool.proposed",
          "tool.approval_requested",
          "tool.approved",
          "tool.denied",
          "tool.cancelled",
          "tool.aborted",
          "tool.started",
          "tool.finished",
          "tool.failed",
          "tool.outcome_unknown",
          "tool.reconciled",
          "tool.result_projected",
          "command.received",
          "command.completed",
          "canon.repaired",
          "canon.lease_broken",
        ],
      );
      assert.deepEqual(RPC_METHODS, {
        initialize: "violette/initialize",
        command: "violette/command",
        subscribe: "violette/subscribe",
        unsubscribe: "violette/unsubscribe",
        ping: "violette/ping",
        shutdown: "violette/shutdown",
        event: "violette/event",
      });
      // Frozen packages/catalogs/schemas hash-identical to the baseline.
      const wire = checkWireNeutrality(ctx.workspaceRoot);
      assert.equal(wire.ok, true, `${wire.message}\n${JSON.stringify(wire.differences)}`);
      assert.ok(wire.checkedFiles > 0);

      // Canon rows produced by a real task verify under the frozen scanner and
      // carry only the frozen envelope shape/types.
      const fixture = withFixture(ctx, "mt17");
      let sup: any = null;
      try {
        sup = await startSupervisor(fixture, ctx.workspaceRoot);
        const A = await sup.createTask({ title: "Wire neutrality task" });
        const idA = A.record.taskId;
        const completed = await completeDeterministicRun(sup, idA);
        const paths = sup.layout.pathsFor(A.record);
        const scan = assertCanonValid(paths.canonPath, idA);
        const frozenKeys = [
          "canonRef",
          "causationId",
          "commandId",
          "correlationId",
          "eventId",
          "payload",
          "projectId",
          "runId",
          "schemaVersion",
          "seq",
          "taskId",
          "timestamp",
          "type",
        ];
        const knownEventTypes = new Set<string>(EVENT_TYPES as readonly string[]);
        for (const row of scan.rows) {
          assert.equal(row.canonVersion, "2.0.0");
          assert.equal(row.branchId, idA);
          const envelope = row.envelope;
          assert.deepEqual(Object.keys(envelope).sort(), frozenKeys, "envelope shape is frozen");
          const runtimeScoped =
            envelope.type.startsWith("runtime.") || envelope.type.startsWith("canon.");
          assert.equal(
            envelope.schemaVersion,
            runtimeScoped ? "2.0.0" : "2.1.0",
            `${envelope.type} carries the negotiated run contract version`,
          );
          assert.equal(knownEventTypes.has(envelope.type), true, `unknown event type ${envelope.type}`);
          assert.equal(envelope.projectId, fixture.projectId);
          assert.equal(envelope.taskId === null || envelope.taskId === idA, true);
          assert.equal(envelope.canonRef.branchId, idA);
          assert.equal(envelope.canonRef.rowIndex, envelope.seq);
        }
        assert.ok(scan.rows.some((row: any) => row.envelope.type === "run.completed"));
        const canonText = fs.readFileSync(paths.canonPath, "utf8");
        for (const automationOnly of [
          "TASK_NOT_FOUND",
          "TASK_CONCURRENCY_LIMIT",
          "TASK_LIMIT_REACHED",
          "TASK_STATE_CONFLICT",
          "TASK_MERGE_MANUAL_REQUIRED",
          "apiVersion",
          "multiTask",
        ]) {
          assert.equal(
            canonText.includes(automationOnly),
            false,
            `Canon contains non-wire marker ${automationOnly}`,
          );
        }
        const snapshot = snapshotOf(sup, idA);
        assertSeqContiguous(snapshot.events, "wire neutrality snapshot");
        assertEventsScoped(snapshot.events, idA, "wire neutrality snapshot");
        assert.equal(completed.events.length, scan.rows.length);
        // The frozen conformance packages/tests were not edited by this branch.
        for (const pathFragment of [
          "packages/contracts/schemas/v2",
          "packages/conformance/test",
          "packages/conformance-adversarial/test",
        ]) {
          assert.equal(
            wire.differences.some((difference: any) => difference.path.includes(pathFragment)),
            false,
          );
        }
      } finally {
        await cleanupSupervisor(sup);
        fixture.cleanup();
      }
    },
  },
];
