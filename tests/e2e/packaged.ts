import assert from "node:assert/strict";
import {
  CaseNotRun,
  PackagedAppDriver,
  discoverPackagedApp,
  isProcessAlive,
  killPid,
  readCanonBytes,
  signatureStatus,
  waitFor,
} from "@novaade/verification";
import type { E2EEvent, VerificationCase } from "@novaade/verification";

const REQUIREMENT = "A6 objective 4 — unsigned packaged Windows E2E";

async function withDriver(
  ctx: Parameters<VerificationCase["run"]>[0],
  run: (driver: PackagedAppDriver, executable: string) => Promise<void>,
): Promise<void> {
  if (process.platform !== "win32") {
    const { CaseNotApplicable } = await import("@novaade/verification");
    throw new CaseNotApplicable(`packaged Windows E2E is not applicable on ${process.platform}`);
  }
  const discovery = discoverPackagedApp({
    workspaceRoot: ctx.workspaceRoot,
    composition: ctx.composition,
  });
  if (discovery.app === null) throw new CaseNotRun(discovery.reason);
  const driver = await PackagedAppDriver.launch({
    executable: discovery.app.executable,
    runDir: ctx.tempDir,
    ...(ctx.composition.e2e?.controlSurface === undefined
      ? {}
      : { controlSurface: ctx.composition.e2e.controlSurface }),
  });
  try {
    await driver.call<{ ready: boolean }>("ready");
    await run(driver, discovery.app.executable);
  } finally {
    await driver.close();
  }
}

function maxSeq(events: readonly E2EEvent[]): number {
  return events.reduce((highest, event) => Math.max(highest, event.seq), -1);
}

function assertEventIntegrity(events: readonly E2EEvent[]): void {
  const ids = new Set<string>();
  let previous = -1;
  for (const event of events) {
    assert.equal(ids.has(event.eventId), false, `duplicate eventId ${event.eventId}`);
    ids.add(event.eventId);
    assert.ok(event.seq > previous, `non-increasing seq at ${event.eventId}`);
    previous = event.seq;
  }
}

export const packagedCases: VerificationCase[] = [
  {
    id: "E2E-01",
    title: "Unsigned packaged Windows application launches",
    layer: "e2e",
    requirement: REQUIREMENT,
    owners: ["A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver, executable) => {
        const status = signatureStatus(executable);
        if (status === null) {
          throw new CaseNotRun("Authenticode status could not be read (PowerShell unavailable)");
        }
        assert.equal(status, "NotSigned", `packaged executable must be unsigned, got ${status}`);
        const boot = await driver.boot();
        assert.ok(boot.timeOrigin > 0);
      });
    },
  },

  {
    id: "E2E-02",
    title: "The packaged shell runs the real composed runtime, not the reference fake",
    layer: "e2e",
    requirement: `${REQUIREMENT} — real composed runtime when integrated`,
    owners: ["A5", "A6"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E requires a real composition");
      await withDriver(ctx, async (driver) => {
        const runtime = await driver.runtime();
        assert.equal(runtime.kind, "composed");
        assert.equal(runtime.contractVersion, "2.0.0");
        assert.ok(runtime.sidecarPid > 0, "sidecar pid is reported");
        assert.ok(runtime.backendPid > 0, "backend pid is reported");
        assert.notEqual(runtime.sidecarPid, runtime.backendPid, "sidecar and backend are distinct processes");
        assert.equal(isProcessAlive(runtime.sidecarPid), true);
        assert.equal(isProcessAlive(runtime.backendPid), true);
        assert.deepEqual([...runtime.tools].sort(), ["edit", "read", "write"]);
        assert.ok(runtime.events.length > 0, "durable runtime events reached the shell");
        assert.ok(
          runtime.events.some(
            (event) => event.type === "runtime.started" || event.type === "runtime.restarted",
          ),
          "a runtime lifecycle event is present",
        );
        for (const event of runtime.events) {
          if (event.writerPid !== undefined && event.writerPid !== null) {
            assert.equal(
              event.writerPid,
              runtime.sidecarPid,
              `durable event ${event.eventId} was not written by the sidecar`,
            );
          }
        }
      });
    },
  },

  {
    id: "E2E-03",
    title: "Killing the shell backend does not reload the window and replays the transcript",
    layer: "e2e",
    requirement: `${REQUIREMENT} — backend kill and restart without reload`,
    owners: ["A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver) => {
        const beforeBoot = await driver.boot();
        const before = await driver.runtime();
        assert.ok(before.backendPid > 0);
        killPid(before.backendPid);
        const recovered = await waitFor(async () => {
          const runtime = await driver.runtime();
          if (runtime.backendPid === before.backendPid) return null;
          if (!isProcessAlive(runtime.backendPid)) return null;
          return runtime;
        }, 90_000);
        assert.notEqual(recovered, null, "backend did not restart");
        const afterBoot = await driver.boot();
        assert.equal(afterBoot.timeOrigin, beforeBoot.timeOrigin, "the window was not reloaded");
        const after = await driver.runtime();
        assertEventIntegrity(after.events);
        const headBefore = maxSeq(before.events);
        assert.ok(
          after.events.some(
            (event) => event.type === "runtime.restarted" && event.seq > headBefore,
          ),
          "runtime.restarted follows the killed backend",
        );
      });
    },
  },

  {
    id: "E2E-04",
    title: "Terminating the runtime sidecar recovers without duplicate events",
    layer: "e2e",
    requirement: `${REQUIREMENT} — sidecar termination and recovery`,
    owners: ["A3", "A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver) => {
        const before = await driver.runtime();
        assert.ok(before.sidecarPid > 0);
        const headBefore = maxSeq(before.events);
        killPid(before.sidecarPid);
        const recovered = await waitFor(async () => {
          const runtime = await driver.runtime();
          if (runtime.sidecarPid === before.sidecarPid) return null;
          if (!isProcessAlive(runtime.sidecarPid)) return null;
          return runtime;
        }, 90_000);
        assert.notEqual(recovered, null, "sidecar did not recover");
        const after = await driver.runtime();
        assertEventIntegrity(after.events);
        assert.ok(
          after.events.some(
            (event) => event.type === "runtime.restarted" && event.seq > headBefore,
          ),
          "the restarted writer appended runtime.restarted",
        );
        // Historical rows preserve their original writer; only new rows belong
        // to the recovered sidecar.
        for (const event of after.events) {
          if (event.writerPid === undefined || event.writerPid === null) continue;
          if (event.seq <= headBefore) {
            assert.equal(
              event.writerPid,
              before.sidecarPid,
              `historical event ${event.eventId} changed its writer`,
            );
          } else {
            assert.equal(
              event.writerPid,
              after.sidecarPid,
              `new event ${event.eventId} was not written by the recovered sidecar`,
            );
          }
        }
      });
    },
  },

  {
    id: "E2E-05",
    title: "Two packaged windows resolve one approval exactly once",
    layer: "e2e",
    requirement: `${REQUIREMENT} — two packaged windows, one approval (TOOL-5, CMD-3)`,
    owners: ["A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver) => {
        await driver.startTask("two-window approval");
        const proposal = await driver.proposeWrite("two-windows.txt", "written once\n");
        assert.equal(proposal.state, "awaiting_approval");
        const windowB = await driver.spawnSecondInstance();
        await driver.callOn<{ ready: boolean }>(windowB, "ready");
        assert.ok(driver.windowCount() >= 2, "a second packaged window is open");

        const decisions = await Promise.allSettled([
          driver.decide(proposal.toolCallId, proposal.proposalHash, "approve"),
          driver.callOn<{ ok: boolean; error?: { code?: string } | null }>(
            windowB,
            "decide",
            proposal.toolCallId,
            proposal.proposalHash,
            "approve",
          ),
        ]);
        const fulfilled = decisions.filter(
          (entry): entry is PromiseFulfilledResult<{ ok: boolean; error?: { code?: string } | null }> =>
            entry.status === "fulfilled",
        );
        assert.equal(fulfilled.length, 2, "both decision calls answer");
        const winners = fulfilled.filter((entry) => entry.value.ok === true);
        const losers = fulfilled.filter((entry) => entry.value.ok !== true);
        assert.equal(winners.length, 1, "exactly one window wins the approval");
        assert.equal(losers.length, 1);
        assert.equal(losers[0]?.value.error?.code, "TOOL_NOT_APPROVED");

        const runtime = await driver.runtime();
        const approvals = runtime.events.filter(
          (event) =>
            event.type === "tool.approved" &&
            event.payload?.["toolCallId"] === proposal.toolCallId,
        );
        assert.equal(approvals.length, 1, "one durable approval row");

        const executed = await driver.execute(proposal.toolCallId, proposal.proposalHash);
        assert.equal(executed.status, "succeeded");
        const again = await driver.execute(proposal.toolCallId, proposal.proposalHash);
        assert.equal(again.status, "failed");
        assert.equal(again.error?.code, "TOOL_ALREADY_FINISHED");
        const after = await driver.runtime();
        assert.equal(
          after.events.filter(
            (event) => event.type === "tool.finished" || event.type === "tool.failed",
          ).length >= 1,
          true,
        );
      });
    },
  },

  {
    id: "E2E-06",
    title: "Full transcript replays after closing and reopening the packaged application",
    layer: "e2e",
    requirement: `${REQUIREMENT} — full transcript replay after reopen (CANON-6, TRANS-6)`,
    owners: ["A5", "A6"],
    async run(ctx) {
      const discovery = discoverPackagedApp({
        workspaceRoot: ctx.workspaceRoot,
        composition: ctx.composition,
      });
      if (discovery.app === null) throw new CaseNotRun(discovery.reason);
      const first = await PackagedAppDriver.launch({
        executable: discovery.app.executable,
        runDir: ctx.tempDir,
        ...(ctx.composition.e2e?.controlSurface === undefined
          ? {}
          : { controlSurface: ctx.composition.e2e.controlSurface }),
      });
      let before: E2EEvent[] = [];
      try {
        await first.call<{ ready: boolean }>("ready");
        await first.startTask("transcript replay");
        await first.proposeWrite("transcript.txt", "persisted\n");
        before = (await first.runtime()).events;
        assert.ok(before.length > 0);
      } finally {
        await first.close();
      }
      const reopened = await PackagedAppDriver.launch({
        executable: discovery.app.executable,
        runDir: ctx.tempDir,
        ...(ctx.composition.e2e?.controlSurface === undefined
          ? {}
          : { controlSurface: ctx.composition.e2e.controlSurface }),
      });
      try {
        await reopened.call<{ ready: boolean }>("ready");
        const after = (await reopened.runtime()).events;
        assertEventIntegrity(after);
        for (let index = 0; index < before.length; index += 1) {
          assert.equal(after[index]?.eventId, before[index]?.eventId, "replay preserves event identity");
        }
        const runtime = await reopened.runtime();
        assert.equal(runtime.contractVersion, "2.0.0");
      } finally {
        await reopened.close();
      }
    },
  },

  {
    id: "E2E-07",
    title: "The user terminal operates while the agent tool surface stays read/write/edit",
    layer: "e2e",
    requirement: `${REQUIREMENT} — user terminal operation; no agent shell (SEC-3, TOOL-1)`,
    owners: ["A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver) => {
        const tools = await driver.tools();
        assert.deepEqual([...tools].sort(), ["edit", "read", "write"]);
        for (const forbidden of ["bash", "shell", "terminal", "exec", "process"]) {
          assert.equal(tools.includes(forbidden), false);
        }
        const opened = await driver.openTerminal();
        assert.equal(opened.opened, true);
        const result = await driver.terminalRun("echo novaade-e2e-marker");
        assert.equal(result.exitCode, 0);
        assert.ok(result.output.includes("novaade-e2e-marker"), "terminal output is visible");
        const events = (await driver.runtime()).events;
        assert.equal(
          events.some((event) => event.type.includes("terminal")),
          false,
          "the user terminal is not a runtime event source",
        );
      });
    },
  },

  {
    id: "E2E-08",
    title: "The shell never writes runtime events or allocates seq",
    layer: "e2e",
    requirement: `${REQUIREMENT} — no runtime event writes from the shell`,
    owners: ["A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver) => {
        const before = await driver.runtime();
        assert.ok(before.events.length > 0);
        for (const event of before.events) {
          assert.equal(
            typeof event.writerPid,
            "number",
            `event ${event.eventId} does not report its writer pid`,
          );
          assert.notEqual(event.writerPid, before.backendPid, "the shell backend is not the writer");
        }
        assert.ok(before.canonPath.length > 0, "runtime() must report the Canon path for E2E-08");
        const canon = before.canonPath;
        const bytesBefore = await readCanonBytes(canon);
        killPid(before.sidecarPid);
        // The shell may reject or queue the action while the writer is dead.
        // Either is acceptable; writing the row itself is not.
        await Promise.race([
          driver.startTask("shell must not write").catch(() => null),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        const after = await driver.runtime();
        if (after.sidecarPid === before.sidecarPid) {
          const bytesAfter = await readCanonBytes(canon);
          assert.equal(
            bytesAfter.sha256,
            bytesBefore.sha256,
            "the Canon changed while the writer was dead",
          );
        }
        for (const event of after.events) {
          if (event.seq <= maxSeq(before.events)) continue;
          assert.equal(
            event.writerPid,
            after.sidecarPid,
            "a new event was not written by the restarted sidecar",
          );
        }
      });
    },
  },
];
