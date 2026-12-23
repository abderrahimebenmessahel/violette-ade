import assert from "node:assert/strict";
import test from "node:test";
import { referenceTarget } from "@violette/conformance";
import type { ProviderFrame, ProviderPort } from "@violette/contracts";
import { CONFIG, newDir, tryReopen } from "./util.ts";

/**
 * Finding R3: `startTask` explicitly allows a new run after the previous run is
 * terminal, but the run state machine only models `idle -> running` once per
 * branch. The new `run.started` row is appended first and the transition throws
 * afterwards, so the branch is left with an illegal row and fails replay.
 */

test("RUN-3: a second run after a completed run is either rejected cleanly or supported — never corruption", async () => {
  const dir = await newDir("second-run");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);
    await system.completeRun();
    assert.equal(system.runState(), "completed");

    const second = await system
      .startTask({ objective: "second", message: "second" })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));

    if (!second.ok) {
      // A clean refusal is acceptable under RUN-3/RUN-9 if no row was written.
      const code = (second.error as { code?: string }).code;
      assert.ok(
        code === "RUN_ALREADY_ACTIVE" || code === "RUN_TERMINAL",
        `expected a clean RUN_ALREADY_ACTIVE/RUN_TERMINAL refusal, got ${String(code)}`,
      );
    } else {
      assert.equal(system.runState(), "running", "a started run is running");
    }
  } finally {
    await system.dispose();
  }

  const reopened = await tryReopen(dir);
  assert.equal(
    reopened.ok,
    true,
    `a second run must not make the branch unreplayable: ${reopened.ok ? "" : reopened.code}`,
  );
  if (reopened.ok) await reopened.system.dispose();
});

/**
 * Finding R4: `cancel()` tests `this.activeTurn !== null`, then awaits the
 * cancel-request append, then dereferences `this.activeTurn.controller`. If the
 * provider turn finishes inside that await, the dereference throws a raw
 * TypeError and the run is left in `cancelling` with no terminal event.
 */
test("CAN-1/RUN-5: cancelling as a provider turn completes leaves one terminal state and no internal error", async () => {
  const dir = await newDir("cancel-at-completion");
  const system = await referenceTarget.create({ dir });
  try {
    await system.startTask(CONFIG);

    let releaseCompleted!: () => void;
    const aboutToComplete = new Promise<void>((resolve) => {
      releaseCompleted = resolve;
    });
    const provider: ProviderPort & { providerId: string; model: string } = {
      providerId: "completion-gate",
      model: "completion-gate-1",
      async *stream(): AsyncIterable<ProviderFrame> {
        const text = "z".repeat(60_000);
        yield { type: "delta", text };
        // Resolve while the runtime is still inside its completion handling:
        // the completion frame is delivered immediately after this yield.
        releaseCompleted();
        yield { type: "completed", message: text, frameCount: 1 };
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      },
    };

    const turnPromise = system.startTurn(provider);
    await aboutToComplete;
    const cancelOutcome = await system
      .cancel({ reason: "race the completion" })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));

    assert.equal(
      cancelOutcome.ok,
      true,
      `cancel threw ${String((cancelOutcome as { error?: { code?: string } }).error?.code)}; a cancellation must be a durable command, not an INTERNAL_ERROR`,
    );
    await turnPromise.catch(() => undefined);

    const state = system.runState();
    assert.notEqual(state, "cancelling", "a completed turn must not leave the run stuck in cancelling");
    const events = await system.events();
    assert.equal(
      events.filter((event) => event.type === "run.cancelled").length +
        events.filter((event) => event.type === "run.completed").length,
      1,
      "exactly one terminal run event",
    );
  } finally {
    await system.dispose();
  }
});
