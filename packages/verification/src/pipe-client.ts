/**
 * Generic JSON-RPC-over-stdio client for the composed sidecar.
 *
 * The frozen `StdioRpcClient` is hard-wired to the reference sidecar. A6 tests
 * the real composed sidecar, so this client accepts an explicit spawn spec. It
 * is verification tooling: it is never imported by a production runtime.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  JsonLineDecoder,
  buildCommandEnvelope,
  type CommandPayloads,
  type CommandType,
  type EventEnvelope,
  type JsonValue,
  type RpcMessage,
} from "@violette/contracts";
import type { SidecarSpawnSpec } from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;

export interface PipeInitializeResult {
  contractVersion: string;
  protocolVersion: string;
  sessionId: string;
  projectId: string;
  taskId: string;
  branchId: string;
  headSeq: number;
  runState: string;
  methods: string[];
}

export class PipeRpcError extends Error {
  readonly code: string;
  readonly retryable: boolean | null;
  readonly details: unknown;
  constructor(code: string, message: string, retryable: boolean | null, details: unknown) {
    super(message);
    this.name = "PipeRpcError";
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export class PipeSubscription {
  readonly subscriptionId: string;
  private readonly events: EventEnvelope[] = [];
  /**
   * Every event this pipe subscription rendered, in delivery order. Separate
   * from the pull queue so the INT-14 probe can prove exactly-once delivery
   * across the failed subscription and its resync without re-reading.
   */
  private readonly delivered: EventEnvelope[] = [];
  private waiters: Array<(value: EventEnvelope) => void> = [];
  private ended = false;
  private failure: PipeRpcError | null = null;
  private received = 0;

  constructor(subscriptionId: string) {
    this.subscriptionId = subscriptionId;
  }

  get lastFailure(): PipeRpcError | null {
    return this.failure;
  }

  get receivedCount(): number {
    return this.received;
  }

  /** Read-only view of everything rendered on this subscription. */
  get deliveredEvents(): readonly EventEnvelope[] {
    return this.delivered;
  }

  push(event: EventEnvelope): void {
    this.received += 1;
    this.delivered.push(event);
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(event);
      return;
    }
    this.events.push(event);
  }

  end(): void {
    this.ended = true;
  }

  fail(error: PipeRpcError): void {
    this.failure = error;
  }

  async next(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<EventEnvelope> {
    const queued = this.events.shift();
    if (queued !== undefined) return queued;
    if (this.failure !== null) throw this.failure;
    if (this.ended) throw new PipeRpcError("EVENT_GAP", "subscription ended", false, null);
    return new Promise<EventEnvelope>((resolve, reject) => {
      const entry = (event: EventEnvelope): void => {
        clearTimeout(timer);
        resolve(event);
      };
      const timer = setTimeout(() => {
        // Remove the settled waiter so the next event is not delivered to a
        // promise that can no longer be observed.
        this.waiters = this.waiters.filter((waiter) => waiter !== entry);
        reject(new PipeRpcError("INTERNAL_ERROR", "timed out waiting for an event", false, null));
      }, timeoutMs);
      this.waiters.push(entry);
    });
  }
}

export class PipeRpcClient {
  readonly child: ChildProcess;
  private readonly decoder = new JsonLineDecoder({ maxFrameBytes: 8 * 1024 * 1024 });
  private readonly pending = new Map<
    string | number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly subscriptions = new Map<string, PipeSubscription>();
  private nextId = 1;
  private stderrText = "";
  private exited = false;
  private pauseCount = 0;

  private constructor(child: ChildProcess) {
    this.child = child;
    this.child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    // INT-14 asserts the OS reader was never paused. There is no harness API
    // that pauses it; this counter turns "we never call pause" into observed
    // evidence instead of a code-review claim.
    const stdout = this.child.stdout;
    if (stdout !== null) {
      const original = stdout.pause.bind(stdout) as (...args: unknown[]) => unknown;
      const instrumented = stdout as unknown as {
        pause: (...args: unknown[]) => unknown;
      };
      instrumented.pause = (...args: unknown[]): unknown => {
        this.pauseCount += 1;
        return original(...args);
      };
    }
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrText += chunk.toString("utf8");
    });
    const terminate = (message: string): void => {
      if (this.exited) return;
      this.exited = true;
      for (const subscription of this.subscriptions.values()) {
        subscription.fail(new PipeRpcError("INTERNAL_ERROR", message, false, null));
        subscription.end();
      }
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new PipeRpcError("INTERNAL_ERROR", message, false, null));
      }
    };
    this.child.on("exit", () => terminate("sidecar exited"));
    this.child.on("error", (error) => terminate(`sidecar error: ${error.message}`));
    this.child.stdin?.on("error", (error) =>
      terminate(`sidecar stdin error: ${error.message}`),
    );
  }

  static spawn(spec: SidecarSpawnSpec): PipeRpcClient {
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
      ...(spec.env === undefined ? {} : { env: { ...process.env, ...spec.env } }),
    });
    return new PipeRpcClient(child);
  }

  stderr(): string {
    return this.stderrText;
  }

  /** Number of times anything paused the child's stdout reader. INT-14 expects 0. */
  get outputPauseCount(): number {
    return this.pauseCount;
  }

  /**
   * Whether the child's stdout reader is paused right now. The pipe is drained
   * continuously by this client; the probe samples this so a momentary pause
   * cannot hide between assertions.
   */
  get outputPaused(): boolean {
    return this.child.stdout?.isPaused() === true;
  }

  async request<T = unknown>(
    method: string,
    params?: JsonValue,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    const message: RpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };
    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new PipeRpcError("INTERNAL_ERROR", `RPC request ${method} timed out`, false, null),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });
    try {
      this.write(message);
    } catch (error) {
      const entry = this.pending.get(id);
      if (entry !== undefined) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(
          error instanceof Error
            ? error
            : new PipeRpcError("INTERNAL_ERROR", String(error), false, null),
        );
      }
    }
    return result;
  }

  /** Writes a request without waiting for a response (used by the pipe stress probe). */
  fire(method: string, params?: JsonValue): number {
    const id = this.nextId;
    this.nextId += 1;
    this.write({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    return id;
  }

  async initialize(): Promise<PipeInitializeResult> {
    return this.request<PipeInitializeResult>("violette/initialize", {});
  }

  async subscribe(afterSeq: number): Promise<PipeSubscription> {
    const result = await this.request<{ subscriptionId: string }>("violette/subscribe", {
      afterSeq,
    });
    const subscription = new PipeSubscription(result.subscriptionId);
    this.subscriptions.set(result.subscriptionId, subscription);
    return subscription;
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    await this.request("violette/unsubscribe", { subscriptionId });
    this.subscriptions.delete(subscriptionId);
  }

  async close(timeoutMs = 5_000): Promise<void> {
    if (this.exited) return;
    try {
      await this.request("violette/shutdown", {}, 2_000);
    } catch {
      // fall through to a bounded kill
    }
    const exited = await waitForExit(this.child, timeoutMs);
    if (!exited) this.child.kill();
  }

  private write(message: RpcMessage): void {
    if (this.exited) {
      throw new PipeRpcError("INTERNAL_ERROR", "sidecar is not running", false, null);
    }
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: Buffer): void {
    for (const event of this.decoder.push(chunk)) {
      if (event.kind === "error") continue;
      const message = event.value;
      if (typeof message !== "object" || message === null) continue;
      const record = message as unknown as Record<string, unknown>;
      const id = record["id"];
      if (typeof id === "string" || typeof id === "number") {
        const entry = this.pending.get(id);
        if (entry === undefined) continue; // fire-and-forget response
        this.pending.delete(id);
        clearTimeout(entry.timer);
        const error = record["error"];
        if (typeof error === "object" && error !== null) {
          const rpcError = error as Record<string, unknown>;
          const data =
            typeof rpcError["data"] === "object" && rpcError["data"] !== null
              ? (rpcError["data"] as Record<string, unknown>)
              : {};
          entry.reject(
            new PipeRpcError(
              typeof data["code"] === "string" ? data["code"] : "INTERNAL_ERROR",
              typeof rpcError["message"] === "string" ? rpcError["message"] : "rpc error",
              typeof data["retryable"] === "boolean" ? data["retryable"] : null,
              data["details"] ?? null,
            ),
          );
        } else {
          entry.resolve(record["result"]);
        }
        continue;
      }
      const method = record["method"];
      const params =
        typeof record["params"] === "object" && record["params"] !== null
          ? (record["params"] as Record<string, unknown>)
          : undefined;
      if (method === "violette/event") {
        const subscriptionId = params?.["subscriptionId"];
        if (typeof subscriptionId !== "string" || params?.["event"] === undefined) continue;
        this.subscriptions.get(subscriptionId)?.push(params["event"] as EventEnvelope);
      } else if (method === "violette/subscription_failed") {
        const subscriptionId = params?.["subscriptionId"];
        if (typeof subscriptionId !== "string") continue;
        const error = params?.["error"];
        const record2 =
          typeof error === "object" && error !== null
            ? (error as Record<string, unknown>)
            : {};
        this.subscriptions
          .get(subscriptionId)
          ?.fail(
            new PipeRpcError(
              typeof record2["code"] === "string" ? record2["code"] : "INTERNAL_ERROR",
              typeof record2["message"] === "string" ? record2["message"] : "subscription failed",
              typeof record2["retryable"] === "boolean" ? record2["retryable"] : null,
              record2["details"] ?? null,
            ),
          );
      } else if (method === "violette/subscription_ended") {
        const subscriptionId = params?.["subscriptionId"];
        if (typeof subscriptionId === "string") {
          this.subscriptions.get(subscriptionId)?.end();
        }
      }
    }
  }
}

export function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", () => finish(true));
  });
}

export interface SubscriberBackpressureProbeResult {
  /** Typed failure code carried by `violette/subscription_failed` over stdio. */
  failureCode: string;
  failureMessage: string;
  failureRetryable: boolean | null;
  /** Seq the sidecar reported it had delivered when the queue overflowed. */
  lastDeliveredSeq: number;
  /** Bounded queue depth the sidecar reported (from the typed failure details). */
  queueBound: number | null;
  /** Test-only pacing applied at the subscriber boundary (ms per event). */
  pacingMs: number;
  /** Durable notes fired at the paced subscriber. */
  generatedNotes: number;
  /** Durable notes observed exactly once across failure + resync. */
  notesObserved: number;
  firstSubscription: {
    firstSeq: number;
    lastSeq: number;
    eventCount: number;
  };
  resync: {
    afterSeq: number;
    firstSeq: number;
    lastSeq: number;
    eventCount: number;
  };
  /** Total durable rows (headSeq + 1) after the burst settled. */
  durableEvents: number;
  /** Merged failure-window + resync window. */
  mergedEvents: number;
  gapCount: number;
  duplicateEventIds: number;
  /** Production composition module the paced adapter loaded. */
  realCompositionModule: string;
  /** Test-only adapter module that replaced the composition module path. */
  pacedCompositionModule: string;
  /** Observed evidence the OS reader was never paused. */
  osPipePauseCount: number;
  osPipePausedObserved: boolean;
  /**
   * OS-level stdio write backpressure is not claimed by this probe. The child
   * was always free to write; a slow parent reader does not stall the Windows
   * pipe in the harness' runtime (see docs/integration/VERIFICATION_HARDENING.md).
   */
  osWriteBackpressure: "NOT_CLAIMED";
}

export interface SubscriberBackpressureProbeInput {
  spec: SidecarSpawnSpec;
  /** Absolute path to tests/dist/support/paced-subscriber-composition.js. */
  pacedCompositionModule: string;
  projectId: string;
  taskId: string;
  /** Test-only pacing in ms per delivered event (0 disables the delay). */
  pacingMs?: number;
  /** Durable note commands fired faster than the paced subscriber consumes. */
  eventCount?: number;
  timeoutMs?: number;
}

/**
 * Prove TRANS-10/RPC-7 with a real slow subscriber over the real stdio pipe.
 *
 * Premise (documented, test-only): the child's composition is the production
 * composition loaded through `paced-subscriber-composition`, which delays each
 * subscription yield. The parent drains stdout continuously and never pauses
 * it, so the sidecar's bounded durable queue — not the OS pipe — is the only
 * pressure point. When the burst outruns the paced subscriber the queue
 * overflows, the subscription fails with typed `BACKPRESSURE` carrying
 * `lastDeliveredSeq` over `violette/subscription_failed`, and a resync from
 * `lastDeliveredSeq` must replay the rest exactly once.
 *
 * What this does NOT prove: OS-level stdio write backpressure. Pausing the
 * parent reader is not a usable premise on Windows Node 22.24.0 (the child
 * still writes; measured in docs/integration/RUNTIME_COMPOSITION.md §5), so
 * the result records `osWriteBackpressure: "NOT_CLAIMED"`.
 */
export async function probeSubscriberBackpressure(
  input: SubscriberBackpressureProbeInput,
): Promise<SubscriberBackpressureProbeResult> {
  const pacingMs = input.pacingMs ?? 20;
  const eventCount = input.eventCount ?? 240;
  const timeoutMs = input.timeoutMs ?? 120_000;
  const { spec, realCompositionModule } = withPacedComposition(
    input.spec,
    input.pacedCompositionModule,
    pacingMs,
  );
  const client = PipeRpcClient.spawn(spec);
  let pausedObserved = false;
  const sampler = setInterval(() => {
    if (client.outputPaused) pausedObserved = true;
  }, 20);
  sampler.unref?.();
  try {
    const init = await client.initialize();
    const start = await client.request<{ runId: string }>("violette/command", {
      envelope: envelope({
        type: "command.task.start",
        payload: { objective: "paced subscriber backpressure probe", message: "generate events" },
        commandId: randomUUID(),
        projectId: init.projectId,
        taskId: init.taskId,
        runId: null,
      }),
    });
    // The start command itself appends several rows; read the head *after* it
    // so the replay window and the burst baseline are exact.
    const replayHead = (await client.initialize()).headSeq;

    const first = await client.subscribe(-1);
    // Consume the full replay head before the burst. This proves the
    // subscription was healthy first and gives BACKPRESSURE a precise
    // lastDeliveredSeq floor (the replay head) to compare against.
    for (let seq = 0; seq <= replayHead; seq += 1) {
      const event = await first.next(30_000);
      assertProbe(event.seq === seq, `replay delivered seq ${event.seq}; expected ${seq}`);
    }
    assertProbe(first.lastFailure === null, "subscription failed before the burst");

    // Fire more durable notes than the bounded queue can hold while the paced
    // subscriber is still consuming. Every command is written to the pipe
    // immediately; the server handles them concurrently, so the producer
    // outruns the subscriber by construction. Awaiting the responses is the
    // deterministic "burst fully committed" barrier, not a serialization point.
    const burst: Array<Promise<unknown>> = [];
    for (let index = 0; index < eventCount; index += 1) {
      burst.push(
        client.request(
          "violette/command",
          {
            envelope: envelope({
              type: "command.session.note",
              payload: { noteType: "session_summary", summary: `pipe-probe-${index}` },
              commandId: randomUUID(),
              projectId: init.projectId,
              taskId: init.taskId,
              runId: start.runId,
            }),
          },
          60_000,
        ),
      );
    }
    await Promise.all(burst);

    const failure = await waitForSubscriptionFailure(first, timeoutMs);
    if (failure.code !== "BACKPRESSURE") {
      throw new Error(
        `subscription failed with ${failure.code} (${failure.message}); expected BACKPRESSURE`,
      );
    }
    const details =
      typeof failure.details === "object" && failure.details !== null
        ? (failure.details as Record<string, unknown>)
        : {};
    const reported = details["lastDeliveredSeq"];
    if (typeof reported !== "number" || !Number.isSafeInteger(reported)) {
      throw new Error(
        `subscription failed with ${failure.code} but no integer lastDeliveredSeq was reported`,
      );
    }
    const lastDeliveredSeq = reported;
    const queueBound =
      typeof details["maxQueuedEvents"] === "number" ? details["maxQueuedEvents"] : null;
    if (lastDeliveredSeq < replayHead) {
      throw new Error(
        `lastDeliveredSeq ${lastDeliveredSeq} is below the replay head ${replayHead}; the failure is not evidence of a slow subscriber`,
      );
    }
    if (lastDeliveredSeq >= replayHead + eventCount) {
      throw new Error(
        `lastDeliveredSeq ${lastDeliveredSeq} reached the end of the ${eventCount}-note burst; the bounded queue did not overflow`,
      );
    }

    // The failed window must be exactly the replay + live prefix the sidecar
    // said it delivered: contiguous, no duplicate, no event past
    // lastDeliveredSeq.
    const before = first.deliveredEvents;
    if (before.length !== lastDeliveredSeq + 1) {
      throw new Error(
        `the failed subscription rendered ${before.length} event(s); lastDeliveredSeq ${lastDeliveredSeq} implies ${lastDeliveredSeq + 1}`,
      );
    }
    assertSeqRun(before, 0, "failed subscription");

    // The burst responses are all in, so the durable head is stable. Read it
    // through the real initialize method rather than predicting row counts:
    // one command may append more than one durable row.
    const expectedHead = (await client.initialize()).headSeq;
    if (expectedHead < replayHead + eventCount) {
      throw new Error(
        `durable head ${expectedHead} is below the ${eventCount}-note burst baseline ${replayHead + eventCount}`,
      );
    }

    const resync = await client.subscribe(lastDeliveredSeq);
    const tail: EventEnvelope[] = [];
    for (let seq = lastDeliveredSeq + 1; seq <= expectedHead; seq += 1) {
      const event = await resync.next(30_000);
      if (event.seq !== seq) {
        throw new Error(
          `resync after ${lastDeliveredSeq} delivered seq ${event.seq}; expected ${seq}`,
        );
      }
      tail.push(event);
    }
    assertProbe(resync.lastFailure === null, "resync failed while replaying the tail");
    await client.unsubscribe(resync.subscriptionId).catch(() => undefined);

    // Exactly once: the tail starts after lastDeliveredSeq and the merged
    // transcript is every durable row in order with no repeated event id.
    const merged = [...before, ...tail];
    if (merged.length !== expectedHead + 1) {
      throw new Error(
        `merged transcript has ${merged.length} event(s); expected ${expectedHead + 1}`,
      );
    }
    const duplicateIds = countDuplicateIds(merged);
    if (duplicateIds !== 0) {
      throw new Error(`${duplicateIds} duplicate eventId(s) across failure and resync`);
    }
    let gaps = 0;
    for (let index = 0; index < merged.length; index += 1) {
      if (merged[index]?.seq !== index) gaps += 1;
    }
    if (gaps !== 0) throw new Error(`${gaps} seq gap(s) in the merged transcript`);

    const notesObserved = countProbeNotes(merged, eventCount);
    if (notesObserved !== eventCount) {
      throw new Error(
        `observed ${notesObserved} of ${eventCount} generated notes exactly once`,
      );
    }

    if (client.outputPauseCount !== 0) {
      throw new Error(
        `the OS stdout reader was paused ${client.outputPauseCount} time(s); the probe requires continuous draining`,
      );
    }
    if (pausedObserved || client.outputPaused) {
      throw new Error("the OS stdout reader was observed paused during the probe");
    }

    return {
      failureCode: failure.code,
      failureMessage: failure.message,
      failureRetryable: failure.retryable,
      lastDeliveredSeq,
      queueBound,
      pacingMs,
      generatedNotes: eventCount,
      notesObserved,
      firstSubscription: {
        firstSeq: before[0]?.seq ?? -1,
        lastSeq: before.at(-1)?.seq ?? -1,
        eventCount: before.length,
      },
      resync: {
        afterSeq: lastDeliveredSeq,
        firstSeq: tail[0]?.seq ?? -1,
        lastSeq: tail.at(-1)?.seq ?? -1,
        eventCount: tail.length,
      },
      durableEvents: merged.length,
      mergedEvents: merged.length,
      gapCount: gaps,
      duplicateEventIds: duplicateIds,
      realCompositionModule,
      pacedCompositionModule: input.pacedCompositionModule,
      osPipePauseCount: client.outputPauseCount,
      osPipePausedObserved: pausedObserved,
      osWriteBackpressure: "NOT_CLAIMED",
    };
  } finally {
    clearInterval(sampler);
    await client.close().catch(() => undefined);
  }
}

/**
 * Replace the production composition module argument with the test-only paced
 * adapter and tell the adapter which production module to load. Every other
 * argument (storage roots, scope, subscription queue bound, frame cap) is
 * untouched.
 */
export function withPacedComposition(
  spec: SidecarSpawnSpec,
  pacedCompositionModule: string,
  pacingMs: number,
): { spec: SidecarSpawnSpec; realCompositionModule: string } {
  const args = [...spec.args];
  let realCompositionModule: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === "--composition") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("sidecar spawn spec has --composition without a value");
      }
      realCompositionModule = value;
      args[index + 1] = pacedCompositionModule;
      break;
    }
    if (token.startsWith("--composition=")) {
      realCompositionModule = token.slice("--composition=".length);
      args[index] = `--composition=${pacedCompositionModule}`;
      break;
    }
  }
  if (realCompositionModule === null || realCompositionModule.length === 0) {
    throw new Error(
      "sidecar spawn spec does not name a --composition module; INT-14 cannot prove the production composition is on the path",
    );
  }
  return {
    realCompositionModule,
    spec: {
      ...spec,
      args,
      env: {
        ...(spec.env ?? {}),
        VIOLETTE_TEST_REAL_COMPOSITION: realCompositionModule,
        VIOLETTE_TEST_SUBSCRIBER_PACING_MS: String(pacingMs),
      },
    },
  };
}

async function waitForSubscriptionFailure(
  subscription: PipeSubscription,
  timeoutMs: number,
): Promise<PipeRpcError> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const failure = subscription.lastFailure;
    if (failure !== null) return failure;
    if (Date.now() >= deadline) {
      throw new Error(
        "no violette/subscription_failed notification arrived; the paced subscriber did not overflow the bounded queue",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function assertSeqRun(
  events: readonly EventEnvelope[],
  startSeq: number,
  label: string,
): void {
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined || event.seq !== startSeq + index) {
      throw new Error(
        `${label} is not a contiguous run: index ${index} has seq ${event?.seq ?? "none"}; expected ${startSeq + index}`,
      );
    }
  }
}

function countDuplicateIds(events: readonly EventEnvelope[]): number {
  const ids = new Set<string>();
  let duplicates = 0;
  for (const event of events) {
    if (ids.has(event.eventId)) duplicates += 1;
    ids.add(event.eventId);
  }
  return duplicates;
}

function countProbeNotes(events: readonly EventEnvelope[], eventCount: number): number {
  const seen = new Map<number, number>();
  for (const event of events) {
    if (event.type !== "session.summary_appended") continue;
    const payload = event.payload as unknown as { summary?: unknown };
    const summary = payload.summary;
    if (typeof summary !== "string") continue;
    const match = /^pipe-probe-(\d+)$/.exec(summary);
    if (match === null) continue;
    const index = Number(match[1]);
    seen.set(index, (seen.get(index) ?? 0) + 1);
  }
  let exactlyOnce = 0;
  for (let index = 0; index < eventCount; index += 1) {
    if (seen.get(index) === 1) exactlyOnce += 1;
  }
  return exactlyOnce;
}

function assertProbe(condition: boolean, message: string): void {
  if (!condition) throw new Error(`backpressure probe assumption failed: ${message}`);
}

function envelope<TType extends CommandType>(input: {
  type: TType;
  payload: CommandPayloads[TType];
  commandId: string;
  projectId: string;
  taskId: string;
  runId: string | null;
}): JsonValue {
  return buildCommandEnvelope({
    type: input.type,
    payload: input.payload,
    commandId: input.commandId,
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
    timestamp: new Date().toISOString(),
  }) as unknown as JsonValue;
}
