import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type {
  CanonPort,
  CanonVerifyResult,
  CompilePort,
  DurableEventDraft,
  EventEnvelope,
  EventTransport,
  ToolGateway,
} from "@violette/contracts";
import { buildEventDraft } from "@violette/contracts";
import { composeRuntime } from "../../src/composition/compose.ts";
import type {
  BlobStorePort,
  CanonControlRecords,
  CompositionFactories,
  RuntimeCore,
  RuntimeCoreOptions,
  RuntimeHostConfig,
} from "../../src/composition/types.ts";

class StubCanon implements CanonPort {
  readonly branchId = "main";
  readonly events: EventEnvelope[] = [];
  closed = false;

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    const seq = this.events.length;
    const envelope = {
      ...draft,
      seq,
      canonRef: { branchId: this.branchId, rowIndex: seq },
    } as unknown as EventEnvelope;
    this.events.push(envelope);
    return envelope;
  }

  async readAll(): Promise<readonly EventEnvelope[]> {
    return this.events;
  }

  async readAfter(seq: number): Promise<readonly EventEnvelope[]> {
    return this.events.filter((event) => event.seq > seq);
  }

  async headSeq(): Promise<number> {
    return this.events.length - 1;
  }

  async verify(): Promise<CanonVerifyResult> {
    return {
      ok: true,
      rows: this.events.length,
      lastRowHash: "0".repeat(64),
      lastSeq: this.events.length - 1,
      fileBytes: 0,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

const CONTROL: CanonControlRecords = {
  leaseBreak: null,
  repair: null,
  lease: null,
};

function config(overrides: Partial<RuntimeHostConfig> = {}): RuntimeHostConfig {
  const root = isAbsolute("C:\\data") ? "C:\\data" : "/data";
  return {
    storageRoot: root,
    canonDir: `${root}/canon`,
    blobDir: `${root}/blobs`,
    projectRoot: root,
    scope: { projectId: "project-1", taskId: "task-1", branchId: "main" },
    repair: null,
    leaseOverride: null,
    provider: null,
    maxFrameBytes: 1024 * 1024,
    subscriptionQueue: 8,
    ...overrides,
  };
}

interface Harness {
  order: string[];
  canon: StubCanon;
  closures: string[];
  composition: ReturnType<typeof composeRuntime>;
  getOptions(): RuntimeCoreOptions | null;
}

function harness(failRuntimeCreate = false): Harness {
  const order: string[] = [];
  const closures: string[] = [];
  const canon = new StubCanon();
  let runtimeOptions: RuntimeCoreOptions | null = null;

  const blobs: BlobStorePort = {
    root: "blobs",
    init: () => {
      order.push("blobs.init");
      return Promise.resolve();
    },
    put: () => Promise.resolve({ hash: "0".repeat(64), ref: "blob" }),
    read: () => Promise.resolve(null),
    close: () => {
      closures.push("blobs.close");
      return Promise.resolve();
    },
  };

  const compile: CompilePort = { compile: () => ({}) as never };
  const tools: ToolGateway = {
    propose: () => Promise.resolve({} as never),
    decide: () => Promise.resolve({} as never),
    execute: () => Promise.resolve({} as never),
    reconcile: () => Promise.resolve({} as never),
  };

  const factories: CompositionFactories = {
    canon: {
      open: () => {
        order.push("canon.open");
        return Promise.resolve({ canon, controls: CONTROL });
      },
    },
    blobs: {
      open: () => {
        order.push("blobs.open");
        return Promise.resolve(blobs);
      },
    },
    compile: {
      create: () => {
        order.push("compile.create");
        return compile;
      },
    },
    tools: {
      create: () => {
        order.push("tools.create");
        return tools;
      },
    },
    runtime: {
      create: (options) => {
        order.push("runtime.create");
        runtimeOptions = options;
        if (failRuntimeCreate) throw new Error("runtime factory failed");
        const core: RuntimeCore = {
          init: async () => {
            order.push("core.init");
            const draft = buildEventDraft({
              type: "runtime.started",
              payload: {
                runtimeId: randomUUID(),
                contractVersion: "2.0.0",
                platform: "other",
                nodeVersion: process.version,
                pid: process.pid,
              },
              eventId: randomUUID(),
              projectId: "project-1",
              taskId: null,
              runId: null,
              timestamp: new Date().toISOString(),
            });
            await options.transport.append(draft);
            return { runState: "idle", runId: null };
          },
          startTask: () => Promise.resolve({}),
          cancel: () => Promise.resolve({}),
          propose: () => Promise.resolve({}),
          decide: () => Promise.resolve({}),
          execute: () => Promise.resolve({}),
          reconcile: () => Promise.resolve({}),
          appendSessionSummary: () => Promise.resolve({}),
          runState: () => "idle",
          runId: () => null,
          dispose: () => {
            closures.push("core.dispose");
            return Promise.resolve();
          },
        };
        return core;
      },
    },
  };

  const composition = composeRuntime(factories, {
    now: () => "2026-01-01T00:00:00.000Z",
    newId: () => randomUUID(),
    transport: { retainFromSeq: 0 },
  });

  return {
    order,
    canon,
    closures,
    composition,
    getOptions: () => runtimeOptions,
  };
}

describe("runtime composition", () => {
  it("wires Canon -> transport -> blobs -> compile -> tools -> core -> init in one order", async () => {
    const h = harness();
    const opened = await h.composition.open(config());
    assert.deepEqual(h.order, [
      "canon.open",
      "blobs.open",
      "blobs.init",
      "compile.create",
      "tools.create",
      "runtime.create",
      "core.init",
    ]);
    const options = h.getOptions();
    assert.ok(options !== null);
    assert.equal(options?.canon, h.canon);
    assert.ok(options?.transport !== undefined);
    assert.equal(options?.controls, CONTROL);
    assert.equal(options?.scope.projectId, "project-1");
    assert.equal(opened.startup.runState, "idle");
    assert.equal(await opened.transport.headSeq(), 0);

    const subscriber = opened.transport.subscribe(-1)[Symbol.asyncIterator]();
    const replayed = await subscriber.next();
    assert.equal(replayed.value?.type, "runtime.started");

    await opened.dispose();
    assert.deepEqual(h.closures, ["core.dispose", "blobs.close"]);
    assert.equal(h.canon.closed, true);
    assert.equal((await subscriber.next()).done, true, "transport closed before canon");
  });

  it("permits exactly one runtime per host", async () => {
    const h = harness();
    await h.composition.open(config());
    await assert.rejects(h.composition.open(config()), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "INTERNAL_ERROR");
      return true;
    });
  });

  it("fails closed for an http provider without an injected credential boundary", async () => {
    const h = harness();
    const http = config({
      provider: {
        networkEnabled: true,
        config: {
          providerId: "openai",
          model: "m",
          transport: "http",
          baseUrl: "https://example.invalid/v1",
          credential: { kind: "secret-ref", handle: "key" },
          maxOutputBytes: 1024,
        },
      },
    });
    await assert.rejects(h.composition.open(http), (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PROVIDER_CONFIG_REQUIRED");
      return true;
    });
    assert.deepEqual(h.order, [], "no factory runs when configuration is refused");
  });

  it("closes Canon when runtime creation fails", async () => {
    const h = harness(true);
    await assert.rejects(h.composition.open(config()), /runtime factory failed/);
    assert.equal(h.canon.closed, true);
    assert.deepEqual(h.closures, ["blobs.close"]);
  });

  it("rejects roots that were not injected as absolute paths", async () => {
    const h = harness();
    await assert.rejects(
      h.composition.open(config({ storageRoot: "relative" })),
      (error: unknown) => (error as { code?: string }).code === "INVALID_PARAMS",
    );
  });
});
