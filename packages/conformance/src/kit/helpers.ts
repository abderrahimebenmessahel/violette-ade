import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CANON_VERSION,
  EMPTY_CONTENT_HASH,
  buildEventDraft,
  computeCanonRowHash,
  decodeCanonFrames,
  encodeCanonFrame,
  newUuid,
  sha256Hex,
  type CompileBudget,
  type CompileResult,
  type EventEnvelope,
  type EventPayloads,
  type EventType,
  type VioletteError,
  type VioletteErrorCode,
  type ProviderConfig,
  type SelectionInput,
} from "@violette/contracts";
import { FakeProvider, type FakeProviderScript } from "../reference/provider.ts";
import type {
  ConformanceScenario,
  ConformanceSystem,
  ScenarioContext,
} from "./target.ts";

export const DEFAULT_BUDGET: CompileBudget = {
  maxPromptBytes: 64 * 1024,
  maxEstimatedTokens: null,
};

export async function makeProjectDir(base: string, name: string): Promise<string> {
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, `${name}-`));
}

export async function writeProjectFile(
  system: ConformanceSystem,
  path: string,
  content: string,
): Promise<string> {
  const absolute = join(system.root, ...path.split("/"));
  await mkdir(join(absolute, ".."), { recursive: true });
  await writeFile(absolute, content, "utf8");
  return sha256Hex(Buffer.from(content, "utf8"));
}

export async function readProjectFile(
  system: ConformanceSystem,
  path: string,
): Promise<string | null> {
  try {
    return await readFile(join(system.root, ...path.split("/")), "utf8");
  } catch {
    return null;
  }
}

/** External write (outside the tool gateway); returns the content hash. */
export async function externalWrite(
  system: ConformanceSystem,
  path: string,
  content: string,
): Promise<string> {
  await writeAt(system.root, path, content);
  return sha256Hex(Buffer.from(content, "utf8"));
}

/** External write at an arbitrary root (used for escape-target assertions). */
export async function writeAt(root: string, path: string, content: string): Promise<void> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(join(absolute, ".."), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

export async function readAt(root: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(root, ...path.split("/")), "utf8");
  } catch {
    return null;
  }
}

export async function startRun(system: ConformanceSystem): Promise<string> {
  const result = await system.startTask({
    objective: "walking skeleton contract test",
    message: "make the requested change",
  });
  assert.equal(typeof result.runId, "string");
  assert.equal(system.runState(), "running");
  return result.runId;
}

export async function proposeWrite(
  system: ConformanceSystem,
  path: string,
  content: string,
  baseContentHash: string,
  commandId?: string,
) {
  return system.propose({
    toolName: "write",
    args: { path, content, baseContentHash },
    ...(commandId === undefined ? {} : { commandId }),
  });
}

export async function proposeRead(system: ConformanceSystem, path: string, commandId?: string) {
  return system.propose({
    toolName: "read",
    args: { path },
    ...(commandId === undefined ? {} : { commandId }),
  });
}

export function newProviderConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    providerId: "fake-provider",
    model: "fake-model-1",
    transport: "fake",
    maxOutputBytes: 16 * 1024,
    ...overrides,
  };
}

export function newFakeProvider(
  script: FakeProviderScript | FakeProviderScript[],
  overrides: Partial<ProviderConfig> = {},
): FakeProvider {
  return new FakeProvider(newProviderConfig(overrides), script);
}

export function selection(rowIndices: number[] = [], summary: string | null = null): SelectionInput {
  return { mode: "provided", rowIndices, sessionSummary: summary, selectionHash: null };
}

export async function compileWithDefaults(
  system: ConformanceSystem,
  userMessage: string,
  overrides: {
    rowIndices?: number[];
    budget?: CompileBudget;
    selection?: SelectionInput;
    compileId?: string;
  } = {},
): Promise<CompileResult> {
  return system.compile({
    userMessage,
    budget: overrides.budget ?? DEFAULT_BUDGET,
    selection: overrides.selection ?? selection(overrides.rowIndices ?? [], null),
    compileId: overrides.compileId ?? newUuid(),
  });
}

export async function expectVioletteError(
  promise: Promise<unknown>,
  code: VioletteErrorCode,
): Promise<VioletteError> {
  try {
    await promise;
  } catch (error) {
    const candidate = error as Partial<VioletteError>;
    assert.equal(candidate.code, code, `expected ${code}, got ${String(candidate.code)}: ${String(candidate.message)}`);
    return error as VioletteError;
  }
  assert.fail(`expected rejection with ${code}, but the promise resolved`);
}

export function eventsOfType<T extends EventType>(
  events: readonly EventEnvelope[],
  type: T,
): Array<Extract<EventEnvelope, { type: T }>> {
  return events.filter(
    (event): event is Extract<EventEnvelope, { type: T }> => event.type === type,
  );
}

export function sequenceOf(events: readonly { seq: number }[]): number[] {
  return events.map((event) => event.seq);
}

export function assertContiguous(events: readonly { seq: number }[]): void {
  const seqs = sequenceOf(events);
  for (let index = 0; index < seqs.length; index += 1) {
    assert.equal(seqs[index], index === 0 ? seqs[0] : (seqs[index - 1] ?? -1) + 1, "event seqs must be contiguous");
  }
}

export const EMPTY_HASH = EMPTY_CONTENT_HASH;

export function scenarioContext(
  target: ScenarioContext["target"],
  dir: string,
): ScenarioContext {
  return {
    target,
    dir,
    newSystem: async (options = {}) => target.create({ dir, ...options }),
  };
}

export async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

export function scenario(id: string, title: string, invariants: string[], run: (ctx: ScenarioContext) => Promise<void>, requires?: ConformanceScenario["requires"]): ConformanceScenario {
  return { id, title, invariants, run, ...(requires === undefined ? {} : { requires }) };
}

/**
 * Appends a well-formed, chain-correct *framed* row to a branch. This models a
 * crash between two events that the runtime would otherwise have written
 * together (for example `tool.reconciled` without `run.unblocked`).
 */
export async function appendFramedRow<T extends EventType>(
  system: ConformanceSystem,
  type: T,
  payload: EventPayloads[T],
  runId: string,
): Promise<number> {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const branchPath = join(system.root, ".violette", "canon", "main.branch");
  const branchId = "main";
  let bytes: Buffer;
  try {
    bytes = await readFile(branchPath);
  } catch {
    bytes = Buffer.alloc(0);
  }
  const decoded = decodeCanonFrames(bytes, branchId);
  if (decoded.failures.length > 0) throw new Error("branch does not verify before fabrication");
  const seq = decoded.rows.length;
  const previous = decoded.rows.at(-1);
  const draft = buildEventDraft<T>({
    type,
    payload,
    eventId: newUuid(),
    projectId: "violette-project",
    taskId: "task-1",
    runId,
    timestamp: new Date().toISOString(),
    commandId: null,
  });
  const envelope = { ...draft, seq, canonRef: { branchId, rowIndex: seq } };
  const rowHash = computeCanonRowHash(
    CANON_VERSION,
    branchId,
    seq,
    previous?.rowHash ?? null,
    envelope as never,
  );
  const frame = encodeCanonFrame({
    canonVersion: CANON_VERSION,
    branchId,
    rowIndex: seq,
    prevRowHash: previous?.rowHash ?? null,
    rowHash,
    envelope: envelope as never,
  });
  await system.hooks.appendCanonBytes?.(frame.text);
  return seq;
}
