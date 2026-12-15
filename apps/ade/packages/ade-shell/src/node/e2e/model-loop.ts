/**
 * E2E-only model → tool loop against the REAL A1–A4 composition.
 *
 * Why this exists
 * ---------------
 * The A3 sidecar exposes no provider-turn RPC (RUNTIME_COMPOSITION §8.3): a
 * live sidecar can serve commands but cannot run a model turn. To exercise the
 * composer/model/tool loop in a packaged application, this module opens the
 * *real* composition module (`<resources>/runtime/skeleton-composition/dist/
 * index.js`, the same artifact the sidecar loads) in the backend process on a
 * separate, E2E-only project and storage root, and drives A1's documented
 * `runAgentLoop` with a deterministic local provider.
 *
 * This is not the product path and never runs unless the E2E control surface is
 * enabled. It is not a test runtime: every component is the real A1/A2/A4
 * implementation, the provider is the explicitly permitted deterministic local
 * model, and nothing is faked or shimmed. The product project's Canon stays
 * owned by its own sidecar; this loop uses a different storage root, so there
 * are never two writers for one project.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { FileBlobStore } from "@novaade/execution";
import { mutationRecordFrom, ReviewService } from "@novaade/review";
import type { E2eModelLoopResult } from "../../common/rpc";

// ---------------------------------------------------------------- contracts

/** Structural projection of the frozen ProviderPort (contract 2.0.0). */
interface ProviderFrameLike {
  type: "delta" | "completed" | "tool_call" | "error";
  text?: string;
  message?: string;
  frameCount?: number;
  toolCall?: { providerToolCallId: string; toolName: "read" | "write" | "edit"; arguments: unknown };
}

interface ProviderPortLike {
  readonly providerId: string;
  readonly model: string;
  stream(
    request: { iteration: number },
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrameLike>;
}

interface LoopResultLike {
  status: "completed" | "awaiting_approval" | "failed" | "cancelled" | "iteration_limit";
  iterations: number;
  toolCallIds: string[];
  toolCallId?: string;
  proposalHash?: string;
  state?: string;
  message?: string;
  error?: { code?: string; message?: string };
}

interface MutationRecordPayloads {
  started: unknown;
  finished: unknown;
}

interface RuntimeEnvelopeLike {
  seq: number;
  eventId: string;
  type: string;
  runId: string | null;
  payload: unknown;
}

interface CompositionRuntimeLike {
  core: unknown;
  canon: {
    readAll(): Promise<readonly RuntimeEnvelopeLike[]>;
    close(): Promise<void>;
  };
  dispose(): Promise<void>;
}

interface CompositionModuleLike {
  createRuntimeComposition(config: unknown): { open(config: unknown): Promise<CompositionRuntimeLike> };
  COMPOSITION_NAME?: string;
  COMPOSITION_VERSION?: string;
}

interface LoopCapableCore {
  startTask(input: { objective: string; message: string }): Promise<{ runId: string }>;
  runAgentLoop(provider: ProviderPortLike, options?: { maxToolIterations?: number }): Promise<LoopResultLike>;
  cancel(input?: { reason?: string | null }): Promise<unknown>;
  decide(input: {
    toolCallId: string;
    proposalHash: string;
    decision: "approve" | "deny";
    approvalId: string | null;
    reason: string | null;
  }): Promise<unknown>;
  execute(input: {
    toolCallId: string;
    proposalHash: string;
  }): Promise<{ status: string; error: { code?: string; message?: string } | null }>;
  completeRun(): Promise<{ seq: number }>;
}

// ------------------------------------------------------------------ provider

/**
 * Deterministic local provider. No network, no credential, no module-level
 * state; it is a legitimate `ProviderPort` supplied to the real RuntimeCore.
 */
export class LocalDeterministicProvider implements ProviderPortLike {
  readonly providerId = "novaade-e2e-local";
  readonly model = "deterministic-local";
  private callIndex = 0;

  constructor(private readonly turns: ProviderTurn[]) {}

  async *stream(
    _request: { iteration: number },
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrameLike> {
    const turn = this.turns[this.callIndex];
    this.callIndex += 1;
    if (turn === undefined) {
      yield {
        type: "completed",
        message: "No further deterministic turn is scripted.",
        frameCount: 1,
      };
      return;
    }
    for (const delta of turn.deltas) {
      if (options.signal.aborted) throw abortError();
      yield { type: "delta", text: delta };
    }
    if (options.signal.aborted) throw abortError();
    if (turn.toolCall !== undefined) {
      yield {
        type: "tool_call",
        toolCall: turn.toolCall,
        frameCount: turn.deltas.length + 1,
      };
      return;
    }
    yield {
      type: "completed",
      message: turn.message ?? "",
      frameCount: turn.deltas.length + 1,
    };
  }
}

export interface ProviderTurn {
  deltas: string[];
  toolCall?: { providerToolCallId: string; toolName: "read" | "write" | "edit"; arguments: unknown };
  message?: string;
}

/**
 * A provider that yields one delta and then blocks until the driver releases
 * it. Used to cancel the run *while a provider turn is in flight* and prove the
 * runtime emits exactly one terminal run row (RUN-5/CAN-7).
 */
export class GatedProvider implements ProviderPortLike {
  readonly providerId = "novaade-e2e-local";
  readonly model = "deterministic-local";
  readonly started: Promise<void>;
  private resolveStarted!: () => void;
  private release!: () => void;
  private readonly released: Promise<void>;

  constructor() {
    this.started = new Promise<void>(resolve => {
      this.resolveStarted = resolve;
    });
    this.released = new Promise<void>(resolve => {
      this.release = resolve;
    });
  }

  releaseNow(): void {
    this.release();
  }

  async *stream(
    _request: { iteration: number },
    options: { signal: AbortSignal },
  ): AsyncIterable<ProviderFrameLike> {
    if (options.signal.aborted) throw abortError();
    yield { type: "delta", text: "partial provider output" };
    this.resolveStarted();
    await this.released;
    if (options.signal.aborted) throw abortError();
    yield {
      type: "completed",
      message: "partial provider output",
      frameCount: 2,
    };
  }
}

function abortError(): Error {
  const error = new Error("provider aborted");
  error.name = "AbortError";
  return error;
}

// --------------------------------------------------------------------- loop

export interface ModelLoopOptions {
  /** Packaged `<resources>/runtime/skeleton-composition/dist/index.js`. */
  compositionPath: string;
  /** E2E-only root; product storage is never touched. */
  e2eRoot: string;
  /** `full` completes a run; `provider-cancel` cancels mid-turn. */
  mode?: "full" | "provider-cancel";
}

export interface ModelLoopOutcome extends E2eModelLoopResult {
  beforeReview: boolean;
}

const LOOP_PROJECT_ID = "novaade-e2e-loop";
const LOOP_TASK_ID = "task-main";
const LOOP_BRANCH_ID = "main";
const NOTES_FILE = "notes.txt";
const TARGET_FILE = "review-target.txt";
const BASE_TEXT = "alpha\nbeta\n";
const AFTER_TEXT = "alpha\nBETA\ngamma\n";

/** Native dynamic import; the extension compiles to CommonJS. */
function dynamicImport(specifier: string): Promise<unknown> {
  const importer = new Function("specifier", "return import(specifier)") as (
    specifier: string,
  ) => Promise<unknown>;
  return importer(specifier);
}

export async function runPackagedModelLoop(
  options: ModelLoopOptions,
): Promise<ModelLoopOutcome> {
  const loopRoot = path.join(options.e2eRoot, "model-loop");
  const projectRoot = path.join(loopRoot, "project");
  const storageRoot = path.join(loopRoot, "storage");
  const canonDir = path.join(storageRoot, "canon");
  const blobDir = path.join(storageRoot, "blobs");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(canonDir, { recursive: true });
  fs.mkdirSync(blobDir, { recursive: true });
  // Seed the tool-confined project. The write's base hash must match the real
  // bytes on disk or the runtime refuses the proposal with STALE_BASE.
  fs.writeFileSync(path.join(projectRoot, NOTES_FILE), "novaade e2e notes\n", "utf8");
  fs.writeFileSync(path.join(projectRoot, TARGET_FILE), BASE_TEXT, "utf8");
  const baseContentHash = sha256Hex(Buffer.from(BASE_TEXT, "utf8"));

  const notes: string[] = [];
  notes.push("E2E-only path: real composition opened in the backend, not through the sidecar.");

  const module = (await dynamicImport(
    pathToFileURL(options.compositionPath).href,
  )) as CompositionModuleLike;
  if (typeof module.createRuntimeComposition !== "function") {
    throw new Error("composition module does not export createRuntimeComposition");
  }
  const composition = module.createRuntimeComposition({
    storageRoot,
    canonDir,
    blobDir,
    projectRoot,
    scope: { projectId: LOOP_PROJECT_ID, taskId: LOOP_TASK_ID, branchId: LOOP_BRANCH_ID },
    repair: null,
    leaseOverride: null,
    provider: null,
    maxFrameBytes: 1024 * 1024,
    subscriptionQueue: 512,
  });
  const runtime = await composition.open({
    storageRoot,
    canonDir,
    blobDir,
    projectRoot,
    scope: { projectId: LOOP_PROJECT_ID, taskId: LOOP_TASK_ID, branchId: LOOP_BRANCH_ID },
    repair: null,
    leaseOverride: null,
    provider: null,
    maxFrameBytes: 1024 * 1024,
    subscriptionQueue: 512,
  });
  const core = runtime.core as unknown as LoopCapableCore;

  let events: readonly RuntimeEnvelopeLike[] = [];
  let canonSha256 = "";
  try {
    if (options.mode === "provider-cancel") {
      return await runProviderCancel({
        core,
        runtime,
        canonDir,
        notes,
        module,
      });
    }
    const started = await core.startTask({
      objective: "E2E model loop",
      message: "Read the notes, then update the review target.",
    });
    const runId = started.runId;

    const firstLoop = await core.runAgentLoop(
      new LocalDeterministicProvider([
        {
          deltas: ["Reading ", NOTES_FILE],
          toolCall: {
            providerToolCallId: "provider-read-1",
            toolName: "read",
            arguments: { path: NOTES_FILE },
          },
        },
        {
          deltas: ["Updating ", TARGET_FILE],
          toolCall: {
            providerToolCallId: "provider-write-1",
            toolName: "write",
            arguments: { path: TARGET_FILE, content: AFTER_TEXT, baseContentHash },
          },
        },
      ]),
      { maxToolIterations: 4 },
    );
    if (firstLoop.status !== "awaiting_approval") {
      notes.push(
        `First loop ended as ${firstLoop.status}${firstLoop.error?.code === undefined ? "" : ` (${firstLoop.error.code})`}.`,
      );
      throw new Error(`expected an awaiting_approval stop, got ${firstLoop.status}`);
    }
    const writeToolCallId = firstLoop.toolCallId ?? "";
    const proposalHash = firstLoop.proposalHash ?? "";
    const readToolCallId = firstLoop.toolCallIds[0] ?? "";

    // The user approval is a separate durable decision, then exactly one
    // execute — the same ownership split the UI uses.
    await core.decide({
      toolCallId: writeToolCallId,
      proposalHash,
      decision: "approve",
      approvalId: null,
      reason: null,
    });
    const executed = await core.execute({ toolCallId: writeToolCallId, proposalHash });
    if (executed.status !== "succeeded") {
      notes.push(`Execute returned ${executed.status} (${executed.error?.code ?? "no code"}).`);
    }

    const secondLoop = await core.runAgentLoop(
      new LocalDeterministicProvider([
        {
          // A1 requires the completed message to equal the streamed text.
          deltas: ["Updated the review target."],
          message: "Updated the review target.",
        },
      ]),
      { maxToolIterations: 2 },
    );
    const completedRun = secondLoop.status === "completed";
    if (completedRun) await core.completeRun();

    events = await runtime.canon.readAll();
    canonSha256 = sha256Hex(fs.readFileSync(path.join(canonDir, `${LOOP_BRANCH_ID}.branch`)));

    const mutation = mutationPayloads(events, writeToolCallId);
    if (mutation === null) throw new Error("durable mutation pair was not found");
    const record = mutationRecordFrom(
      mutation.started as Parameters<typeof mutationRecordFrom>[0],
      mutation.finished as Parameters<typeof mutationRecordFrom>[1],
    );
    const review = new ReviewService({
      projectRoot,
      blobs: new FileBlobStore({ directory: blobDir }),
    });
    const document = await review.getMutationReview(record);

    return {
      mode: "in-process-real-composition",
      compositionName: module.COMPOSITION_NAME ?? "novaade-skeleton-composition",
      compositionVersion: module.COMPOSITION_VERSION ?? "1",
      runId,
      status: secondLoop.status,
      iterations: firstLoop.iterations + secondLoop.iterations,
      completedRun,
      readToolCallId,
      writeToolCallId,
      proposalHash,
      mutationApplied: executed.status === "succeeded",
      targetPath: record.targetPath,
      beforeText: document.preImage.text ?? "",
      afterText: document.after?.text ?? "",
      diffText: document.diff?.text ?? "",
      diffSource: document.diff?.source ?? "none",
      baseContentHash: record.baseContentHash,
      postContentHash: record.postContentHash,
      directorySync: record.directorySync,
      events: events.map(event => ({
        seq: event.seq,
        eventId: event.eventId,
        type: event.type,
        runId: event.runId,
      })),
      canonPath: path.join(canonDir, `${LOOP_BRANCH_ID}.branch`),
      canonSha256,
      provider: {
        providerId: "novaade-e2e-local",
        model: "deterministic-local",
        transport: "fake",
      },
      notes,
      beforeReview: document.preImage.bytes > 0,
    };
  } finally {
    await runtime.dispose().catch(() => undefined);
  }
}

/**
 * Cancel the active run while a provider turn is in flight. The runtime must
 * write exactly one terminal run row and must not execute a tool.
 */
async function runProviderCancel(input: {
  core: LoopCapableCore;
  runtime: CompositionRuntimeLike;
  canonDir: string;
  notes: string[];
  module: CompositionModuleLike;
}): Promise<ModelLoopOutcome> {
  const { core, runtime, canonDir, notes, module } = input;
  const started = await core.startTask({
    objective: "E2E provider-completion cancellation",
    message: "Start a turn the host cancels while the provider is still streaming.",
  });
  const provider = new GatedProvider();
  const turn = core.runAgentLoop(provider, { maxToolIterations: 2 });
  await provider.started;
  await core.cancel({ reason: "host cancelled during the provider turn" });
  provider.releaseNow();
  const loop = await turn;

  const events = await runtime.canon.readAll();
  const cancelledRows = events.filter(event => event.type === "run.cancelled").length;
  const terminalRows = events.filter(
    event =>
      event.type === "run.cancelled" || event.type === "run.completed" || event.type === "run.failed",
  ).length;
  notes.push(
    `cancel mode: loop=${loop.status} run.cancelled=${cancelledRows} terminalRows=${terminalRows}`,
  );
  return {
    mode: "in-process-real-composition",
    compositionName: module.COMPOSITION_NAME ?? "novaade-skeleton-composition",
    compositionVersion: module.COMPOSITION_VERSION ?? "1",
    runId: started.runId,
    status: loop.status,
    iterations: loop.iterations,
    completedRun: false,
    readToolCallId: "",
    writeToolCallId: "",
    proposalHash: "",
    mutationApplied: false,
    targetPath: "",
    beforeText: "",
    afterText: "",
    diffText: "",
    diffSource: "none",
    baseContentHash: "",
    postContentHash: "",
    directorySync: "not_applicable",
    events: events.map(event => ({
      seq: event.seq,
      eventId: event.eventId,
      type: event.type,
      runId: event.runId,
    })),
    canonPath: path.join(canonDir, `${LOOP_BRANCH_ID}.branch`),
    canonSha256: sha256Hex(fs.readFileSync(path.join(canonDir, `${LOOP_BRANCH_ID}.branch`))),
    provider: {
      providerId: "novaade-e2e-local",
      model: "deterministic-local",
      transport: "fake",
    },
    notes,
    beforeReview: false,
  };
}

function mutationPayloads(
  events: readonly RuntimeEnvelopeLike[],
  toolCallId: string,
): MutationRecordPayloads | null {
  let started: unknown = null;
  let finished: unknown = null;
  for (const event of events) {
    if (event.type === "tool.started") {
      const payload = record(event.payload);
      if (payload?.["toolCallId"] === toolCallId) started = payload;
    } else if (event.type === "tool.finished") {
      const payload = record(event.payload);
      if (payload?.["toolCallId"] === toolCallId) finished = payload;
    }
  }
  if (started === null || finished === null) return null;
  return { started, finished };
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
