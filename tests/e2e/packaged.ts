import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CaseNotRun,
  PackagedAppDriver,
  discoverPackagedApp,
  isProcessAlive,
  killPid,
  readCanonBytes,
  readStoredCanonRows,
  signatureStatus,
  waitFor,
} from "@violette/verification";
import type { E2EEvent, VerificationCase } from "@violette/verification";

const REQUIREMENT = "A6 objective 4 — unsigned packaged Windows E2E";

async function withDriver(
  ctx: Parameters<VerificationCase["run"]>[0],
  run: (driver: PackagedAppDriver, executable: string) => Promise<void>,
  options: { deterministicProvider?: boolean } = {},
): Promise<void> {
  if (process.platform !== "win32") {
    const { CaseNotApplicable } = await import("@violette/verification");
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
    ...(options.deterministicProvider === true ? { deterministicProvider: true } : {}),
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
      await withDriver(ctx, async (driver, executable) => {
        const runtime = await driver.runtime();
        assert.equal(runtime.kind, "composed");
        // The normal production package must not carry the old test runtime.
        // It may only exist in the explicitly test-only resource slot during
        // the A5 transition; the integrated package excludes it entirely.
        assert.equal(
          existsSync(path.join(path.dirname(executable), "resources", "test-resources", "test-runtime")),
          false,
          "the normal production package ships the old test runtime under test-resources/test-runtime",
        );
        assert.equal(runtime.contractVersion, "2.1.0");
        assert.equal(
          runtime.provider?.configured,
          false,
          "a packaged launch without an explicit provider must report no provider configured",
        );
        assert.ok(runtime.sidecarPid > 0, "sidecar pid is reported");
        assert.ok(runtime.backendPid > 0, "backend pid is reported");
        assert.notEqual(runtime.sidecarPid, runtime.backendPid, "sidecar and backend are distinct processes");
        assert.equal(isProcessAlive(runtime.sidecarPid), true);
        assert.equal(isProcessAlive(runtime.backendPid), true);
        assert.deepEqual([...runtime.tools].sort(), ["command", "edit", "read", "write"]);
        assert.ok(runtime.events.length > 0, "durable runtime events reached the shell");
        assert.ok(
          runtime.events.some(
            (event) => event.type === "runtime.started" || event.type === "runtime.restarted",
          ),
          "a runtime lifecycle event is present",
        );
        // `writerPid` is optional test-delivery metadata, never a stored Canon
        // field. When the projection supplies it, it must identify the
        // sidecar; stored-row authority is checked in E2E-08.
        for (const event of runtime.events) {
          if (event.writerPid !== undefined && event.writerPid !== null) {
            assert.equal(
              event.writerPid,
              runtime.sidecarPid,
              `projected writer metadata for ${event.eventId} is not the sidecar`,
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
        assert.equal(runtime.contractVersion, "2.1.0");
      } finally {
        await reopened.close();
      }
    },
  },

  {
    id: "E2E-07",
    title: "The user terminal operates while the agent tool surface is read/write/edit/command",
    layer: "e2e",
    requirement: `${REQUIREMENT} — user terminal operation; no agent shell beyond the approved command tool (SEC-3, TOOL-1, ADR-0006)`,
    owners: ["A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver) => {
        const tools = await driver.tools();
        assert.deepEqual([...tools].sort(), ["command", "edit", "read", "write"]);
        for (const forbidden of ["bash", "shell", "terminal", "exec", "process"]) {
          assert.equal(tools.includes(forbidden), false);
        }
        const opened = await driver.openTerminal();
        assert.equal(opened.opened, true);
        const result = await driver.terminalRun("echo violette-e2e-marker");
        assert.equal(result.exitCode, 0);
        assert.ok(result.output.includes("violette-e2e-marker"), "terminal output is visible");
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
    title: "Every durable seq originates from the sidecar; the shell never appends",
    layer: "e2e",
    requirement: `${REQUIREMENT} — no runtime event writes from the shell (stored Canon authority)`,
    owners: ["A5", "A6"],
    async run(ctx) {
      await withDriver(ctx, async (driver) => {
        const before = await driver.runtime();
        assert.ok(before.events.length > 0);
        assert.ok(before.canonPath.length > 0, "runtime() must report the Canon path for E2E-08");
        const canon = before.canonPath;

        // The stored transcript is the authority. The shell's event list is a
        // delivery projection; `writerPid` is never required in stored rows.
        const storedBefore = readStoredCanonRows(canon);
        assert.equal(storedBefore.unparsedLines, 0, "stored Canon has an unparsed frame");
        assert.ok(storedBefore.rows.length > 0, "stored Canon has no rows");
        for (let index = 0; index < storedBefore.rows.length; index += 1) {
          assert.equal(
            storedBefore.rows[index]?.seq,
            index,
            "durable seq is not contiguous from 0",
          );
        }
        assert.equal(
          storedBefore.rows.some((row) => row.hasWriterPid),
          false,
          "a stored Canon envelope contains a writer-pid field; writer identity is delivery metadata, not Canon",
        );

        // The projection must be exactly the stored transcript, in order.
        const projected = before.events;
        assert.equal(
          projected.length,
          storedBefore.rows.length,
          "the shell projection and the stored transcript disagree on row count",
        );
        for (let index = 0; index < storedBefore.rows.length; index += 1) {
          assert.equal(
            projected[index]?.seq,
            storedBefore.rows[index]?.seq,
            "projection seq diverges from the stored row",
          );
          assert.equal(
            projected[index]?.eventId,
            storedBefore.rows[index]?.eventId,
            "projection event identity diverges from the stored row",
          );
        }
        // Optional delivery metadata, when present, names the sidecar.
        for (const event of projected) {
          if (event.writerPid !== undefined && event.writerPid !== null) {
            assert.equal(
              event.writerPid,
              before.sidecarPid,
              "projected writer metadata names a process other than the sidecar",
            );
            assert.notEqual(
              event.writerPid,
              before.backendPid,
              "the shell backend is projected as a durable writer",
            );
          }
        }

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
        const storedAfterKill = readStoredCanonRows(canon);
        assert.equal(
          storedAfterKill.unparsedLines,
          0,
          "stored Canon has an unparsed frame after the writer died",
        );
        assert.ok(
          storedAfterKill.rows.length >= storedBefore.rows.length,
          "stored rows disappeared while the writer was dead",
        );

        // Recovery is written by the new sidecar; seq continues and the
        // projection catches up to the stored transcript exactly.
        const recovered = await waitFor(async () => {
          const runtime = await driver.runtime();
          if (runtime.sidecarPid === before.sidecarPid) return null;
          if (!isProcessAlive(runtime.sidecarPid)) return null;
          if (!runtime.events.some((event) => event.type === "runtime.restarted")) return null;
          return runtime;
        }, 90_000);
        assert.notEqual(recovered, null, "the sidecar did not recover with runtime.restarted");
        if (recovered === null) return;
        const storedRecovered = readStoredCanonRows(canon);
        assert.equal(storedRecovered.unparsedLines, 0);
        assert.equal(
          recovered.events.length,
          storedRecovered.rows.length,
          "the recovered projection and the stored transcript disagree on row count",
        );
        const seen = new Set<string>();
        for (let index = 0; index < storedRecovered.rows.length; index += 1) {
          const row = storedRecovered.rows[index];
          assert.ok(row !== undefined);
          assert.equal(row.seq, index, "recovered durable seq is not contiguous");
          assert.equal(seen.has(row.eventId), false, `duplicate stored eventId ${row.eventId}`);
          seen.add(row.eventId);
          assert.equal(recovered.events[index]?.eventId, row.eventId);
        }
        assert.equal(
          storedRecovered.rows.some((row) => row.hasWriterPid),
          false,
          "a stored row after recovery contains a writer-pid field",
        );
        assert.ok(
          storedRecovered.rows.some(
            (row) => row.type === "runtime.restarted" && row.seq > maxSeq(before.events),
          ),
          "the recovered sidecar appended runtime.restarted after the old head",
        );
      });
    },
  },

  {
    id: "E2E-09",
    title: "A packaged composer-driven real model/tool flow completes through the composed runtime",
    layer: "e2e",
    requirement: `${REQUIREMENT} — at least one real composer-driven model/tool flow in the package`,
    owners: ["A5", "A6"],
    async run(ctx) {
      assert.equal(ctx.composition.kind, "real", "E2E-09 requires a real composition");
      await withDriver(
        ctx,
        async (driver) => {
          const prompt = "Update review-target.txt from its current content";
          const targetPath = path.join(driver.rootDirectory, "review-target.txt");
          writeFileSync(targetPath, "alpha\nbeta\n", "utf8");

          const runtime = await driver.runtime();
          assert.equal(runtime.kind, "composed", "the packaged app is not running the composed runtime");
          assert.equal(runtime.contractVersion, "2.1.0");
          assert.equal(
            runtime.provider?.configured,
            true,
            "the designated E2E launch must configure the deterministic provider in the sidecar",
          );
          assert.equal(runtime.provider?.providerId, "violette-e2e-local");
          assert.equal(runtime.provider?.model, "deterministic-local");
          assert.equal(runtime.provider?.transport, "fake");

          const composerState = await waitFor(async () => {
            const state = await driver.call<{
              providerStatus: string;
              composerEnabled: boolean;
              sendEnabled: boolean;
              notConfiguredNotice: string | null;
            }>("composerState");
            return state.composerEnabled ? state : null;
          }, 30_000);
          assert.notEqual(
            composerState,
            null,
            "the actual composer is enabled when a provider is explicitly configured",
          );
          if (composerState === null) return;
          assert.equal(composerState.notConfiguredNotice, null);
          assert.match(composerState.providerStatus, /violette-e2e-local/);

          // The E2E surface drives the actual composer when a provider is
          // configured; this prompt reaches the real sidecar through the UI.
          const started = await driver.startTask(prompt);

          const driven = await waitFor(async () => {
            const state = await driver.runtime();
            const events = state.events.filter((event) => event.runId === started.runId);
            const readProposal = events.find(
              (event) =>
                event.type === "tool.proposed" && event.payload?.["toolName"] === "read",
            );
            if (readProposal === undefined) return null;
            const readToolCallId = String(readProposal.payload?.["toolCallId"] ?? "");
            if (readToolCallId.length === 0) return null;
            const readFinished = events.find(
              (event) =>
                event.type === "tool.finished" &&
                event.payload?.["toolCallId"] === readToolCallId,
            );
            const readProjection = events.find(
              (event) =>
                event.type === "tool.result_projected" &&
                event.payload?.["toolCallId"] === readToolCallId,
            );
            const writeProposal = events.find(
              (event) =>
                event.type === "tool.proposed" && event.payload?.["toolName"] === "write",
            );
            if (
              readFinished === undefined ||
              readProjection === undefined ||
              writeProposal === undefined
            ) {
              return null;
            }
            const payload = writeProposal.payload ?? {};
            const toolCallId = payload["toolCallId"];
            const proposalHash = payload["proposalHash"];
            if (typeof toolCallId !== "string" || typeof proposalHash !== "string") {
              return null;
            }
            return {
              state,
              events,
              readToolCallId,
              readProjection,
              writeToolCallId: toolCallId,
              proposalHash,
              writeProposal,
            };
          }, 90_000);
          assert.notEqual(
            driven,
            null,
            "the packaged composer did not drive read → bounded projection → write proposal",
          );
          if (driven === null) return;

          assert.ok(
            driven.events.some(
              (event) =>
                event.type === "user.message" && event.payload?.["text"] === prompt,
            ),
            "the prompt entered through the composer is the durable user message",
          );
          assert.equal(
            driven.readProjection.payload?.["status"],
            "succeeded",
            "the bounded read projection is durable",
          );
          assert.ok(
            typeof driven.readProjection.payload?.["projectionBytes"] === "number" &&
              (driven.readProjection.payload?.["projectionBytes"] as number) > 0,
            "the bounded read projection has content bytes",
          );
          assert.ok(
            driven.events.some(
              (event) =>
                event.type === "provider.started" &&
                event.seq > driven.readProjection.seq &&
                event.seq < driven.writeProposal.seq,
            ),
            "the provider resumed with the bounded read result before proposing the write",
          );
          assert.equal(driven.writeProposal.payload?.["origin"], "provider");
          assert.equal(
            driven.writeProposal.payload?.["providerToolCallId"],
            "e2e-write-1",
          );
          assert.equal(
            readFileSync(targetPath, "utf8"),
            "alpha\nbeta\n",
            "no mutation occurs before the UI approval",
          );

          const approval = await driver.approveViaUi(driven.writeToolCallId);
          assert.equal(approval.clicked, true, "the rendered UI approval button was clicked");

          const final = await waitFor(async () => {
            const state = await driver.runtime();
            const events = state.events.filter((event) => event.runId === started.runId);
            const finished = events.some(
              (event) =>
                event.type === "tool.finished" &&
                event.payload?.["toolCallId"] === driven.writeToolCallId,
            );
            const writeProjection = events.some(
              (event) =>
                event.type === "tool.result_projected" &&
                event.payload?.["toolCallId"] === driven.writeToolCallId,
            );
            const completed = events.some((event) => event.type === "run.completed");
            const messages = events.filter(
              (event) => event.type === "provider.message_completed",
            );
            const lastMessage = messages[messages.length - 1];
            if (
              !finished ||
              !writeProjection ||
              !completed ||
              lastMessage === undefined ||
              lastMessage.payload?.["finishReason"] !== "stop"
            ) {
              return null;
            }
            return { state, events, lastMessage };
          }, 90_000);
          assert.notEqual(
            final,
            null,
            "the sidecar did not resume the model after approval/execution and complete the run",
          );
          if (final === null) return;

          assert.equal(
            final.events.filter(
              (event) =>
                event.type === "tool.started" &&
                event.payload?.["toolCallId"] === driven.writeToolCallId,
            ).length,
            1,
            "the approved write executes exactly once",
          );
          assert.equal(
            final.events.filter(
              (event) =>
                event.type === "tool.finished" &&
                event.payload?.["toolCallId"] === driven.writeToolCallId,
            ).length,
            1,
            "exactly one durable finish for the write",
          );
          assert.equal(
            final.events.filter((event) => event.type === "run.completed").length,
            1,
            "exactly one run.completed",
          );
          assert.equal(
            final.events.filter((event) => event.type === "provider.message_completed").length,
            3,
            "read turn, write turn, and resumed final turn each complete",
          );
          assert.equal(
            final.lastMessage.payload?.["text"],
            "Updated the review target.",
          );
          assert.equal(
            readFileSync(targetPath, "utf8"),
            "alpha\nBETA\ngamma\n",
            "the approved write changed the target exactly once",
          );
          const again = await driver.execute(driven.writeToolCallId, driven.proposalHash);
          assert.equal(again.status, "failed");
          assert.ok(
            again.error?.code === "TOOL_ALREADY_FINISHED" ||
              again.error?.code === "RUN_TERMINAL",
            `second execute code ${again.error?.code ?? "none"} is a frozen terminal refusal`,
          );

          const review = await driver.review(driven.writeToolCallId);
          assert.equal(review.source, "runtime-host");
          assert.equal(review.before.text, "alpha\nbeta\n");
          assert.equal(review.after.text, "alpha\nBETA\ngamma\n");
          assert.ok(review.diff !== null && review.diff.text.length > 0, "A4 diff is present");
          assert.equal(review.verification, "content_hash");
          assert.equal(
            typeof review.preImageRef === "string" && review.preImageRef.length === 64,
            true,
            "the A4 pre-image ref is present",
          );
          const opened = await driver.openReview(driven.writeToolCallId);
          assert.equal(opened.opened, true, "Monaco opens the real A4 review diff");

          // Every durable row of this model-driven run was delivered by the
          // sidecar process, never by the Theia backend.
          for (const event of final.state.events.filter(
            (candidate) => candidate.runId === started.runId,
          )) {
            assert.equal(
              event.writerPid,
              final.state.sidecarPid,
              `model-driven row ${event.eventId} was not written by the sidecar`,
            );
            assert.notEqual(event.writerPid, final.state.backendPid);
          }
          assert.ok(maxSeq(final.state.events) >= 0);
        },
        { deterministicProvider: true },
      );
    },
  },
];
