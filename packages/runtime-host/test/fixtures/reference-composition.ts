/**
 * TEST-ONLY composition adapter.
 *
 * Wraps the frozen conformance reference runtime so the A3 sidecar can be
 * exercised through its real stdio pipe. This file is never shipped: the
 * production composition is supplied by the integration module (see
 * docs/implementation/A3_RUNTIME_HOST.md).
 */
import type { CanonPort, EventTransport, ToolArguments } from "@violette/contracts";
import { ReferenceSystem } from "@violette/conformance";
import type {
  OpenRuntime,
  RuntimeComposition,
  RuntimeCore,
  RuntimeHostConfig,
} from "../../src/composition/types.ts";

function adapt(
  system: ReferenceSystem,
  config: RuntimeHostConfig,
): OpenRuntime {
  const transport: EventTransport = {
    append: () =>
      Promise.reject(new Error("the reference system owns its transport append path")),
    subscribe: (afterSeq) => system.subscribe(afterSeq),
    headSeq: () => system.headSeq(),
    close: () => Promise.resolve(),
  };

  const core: RuntimeCore = {
    init: () =>
      Promise.resolve({
        runState: system.runState(),
        runId: system.runId(),
      }),
    startTask: (input) => system.startTask(input),
    cancel: (input) => system.cancel(input),
    propose: (input) =>
      system.propose({ ...input, args: input.args as ToolArguments }),
    decide: (input) => system.decide(input),
    execute: (input) => system.execute(input),
    reconcile: (input) => system.reconcile(input),
    appendSessionSummary: (input) => system.appendSessionSummary(input),
    runState: () => system.runState(),
    runId: () => system.runId(),
    dispose: () => system.dispose(),
  };

  const canon: CanonPort = {
    branchId: config.scope.branchId,
    readAll: () => system.events(),
    readAfter: async (seq) =>
      (await system.events()).filter((event) => event.seq > seq),
    headSeq: () => system.headSeq(),
    verify: () => system.verifyCanon(),
    append: () =>
      Promise.reject(new Error("the reference system owns its canon append path")),
    close: () => Promise.resolve(),
  };

  return {
    scope: config.scope,
    core,
    transport,
    canon,
    startup: { runState: system.runState(), runId: system.runId() },
    controls: { leaseBreak: null, repair: null, lease: null },
    dispose: () => system.dispose(),
  };
}

export function createRuntimeComposition(config: RuntimeHostConfig): RuntimeComposition {
  let opened = false;
  return {
    async open(openConfig: RuntimeHostConfig): Promise<OpenRuntime> {
      if (opened) throw new Error("fixture composition is already open");
      opened = true;
      const system = new ReferenceSystem({
        dir: openConfig.storageRoot,
        projectId: openConfig.scope.projectId,
        taskId: openConfig.scope.taskId,
        branchId: openConfig.scope.branchId,
        maxQueuedEvents: openConfig.subscriptionQueue,
        ...(openConfig.repair === null ? {} : { repair: openConfig.repair }),
        ...(openConfig.leaseOverride === null
          ? {}
          : { leaseOverride: openConfig.leaseOverride }),
      });
      await system.init();
      return adapt(system, { ...config, scope: openConfig.scope });
    },
  };
}
