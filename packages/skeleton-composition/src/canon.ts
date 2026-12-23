import { open } from "node:fs/promises";
import {
  isVioletteError,
  violetteError,
  type CanonLeaseBrokenPayload,
  type CanonLeaseRecord,
  type CanonPort,
  type CanonRepairTicket,
  type CanonSizeMetric,
  type CanonSnapshot,
  type CanonVerifyResult,
  type DurableEventDraft,
  type EventEnvelope,
  type VioletteError,
} from "@violette/contracts";
import { CanonStore, type CanonStoreOptions } from "@violette/canon";
import type { CompositionAudit } from "./audit.ts";
import { maybeCrash, type CompositionFaults } from "./faults.ts";

export interface OpenCanonOptions {
  canonDir: string;
  branchId: string;
  now: () => string;
  newId: () => string;
  repair: CanonStoreOptions["repair"] | null;
  leaseOverride: CanonStoreOptions["leaseOverride"] | null;
  sizeWarningBytes?: number;
}

export interface CanonControlRecords {
  leaseBreak: CanonLeaseBrokenPayload | null;
  repair: CanonRepairTicket | null;
  lease: CanonLeaseRecord | null;
}

export interface OpenedCanon {
  canon: RealCanon;
  controls: CanonControlRecords;
}

/**
 * A2 Canon adapted to the A3 contract.
 *
 * A2 opens, acquires the lease, verifies, repairs, and offers tickets. It does
 * **not** append control rows: A1 appends `canon.lease_broken`, then
 * `canon.repaired`, then `runtime.started`/`runtime.restarted` exactly once
 * during `init()`, which is why the tickets travel through `controls`.
 *
 * Append uncertainty is a first-class state here. A2 can throw after a frame
 * reached the media (its directory fsync or an audit sink can fail after the
 * row bytes were synced). Retrying in the same writer could duplicate a frame
 * that is already durable, so this adapter poisons itself: the first uncertain
 * failure stops all further appends and the host must reopen and recover.
 */
export class RealCanon implements CanonPort {
  readonly branchId: string;
  readonly filePath: string;
  readonly leasePath: string;
  private degradedReason: VioletteError | null = null;

  constructor(
    readonly store: CanonStore,
    private readonly faults: CompositionFaults | null,
  ) {
    this.branchId = store.branchId;
    this.filePath = store.filePath;
    this.leasePath = store.lockPath;
  }

  get degraded(): boolean {
    return this.degradedReason !== null;
  }

  get degradation(): VioletteError | null {
    return this.degradedReason;
  }

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    if (this.degradedReason !== null) {
      throw {
        ...this.degradedReason,
        message:
          "Canon writes are disabled after an uncertain append; reopen the branch and recover before serving new work",
      } satisfies VioletteError;
    }

    if (this.faults !== null) {
      if (
        this.faults.crashAt === "canon.torn_tool_started" &&
        draft.type === "tool.started"
      ) {
        await writeTornFrame(this.filePath);
        maybeCrash(this.faults, "canon.torn_tool_started");
      }
      if (
        this.faults.crashAt === "canon.torn_tool_finished" &&
        draft.type === "tool.finished"
      ) {
        await writeTornFrame(this.filePath);
        maybeCrash(this.faults, "canon.torn_tool_finished");
      }
    }

    try {
      return await this.store.append(draft);
    } catch (error) {
      if (isPreDurableFailure(error)) throw error;
      this.degradedReason = violetteError(
        "CANON_INTEGRITY",
        "Canon append failed in a state where the frame may be durable; the writer is degraded",
        {
          retryable: false,
          details: {
            cause: describe(error),
          },
        },
      );
      throw error;
    }
  }

  readAll(): Promise<readonly EventEnvelope[]> {
    return this.store.readAll();
  }

  readAfter(seq: number): Promise<readonly EventEnvelope[]> {
    return this.store.readAfter(seq);
  }

  headSeq(): Promise<number> {
    return this.store.headSeq();
  }

  verify(): Promise<CanonVerifyResult> {
    return this.store.verify();
  }

  /** One-read attested snapshot: verify and rows describe the same bytes. */
  attestSnapshot(): Promise<CanonSnapshot> {
    return this.store.attestSnapshot();
  }

  sizeMetric(): Promise<CanonSizeMetric> {
    return this.store.sizeMetric();
  }

  verificationCost(): Promise<{ bytes: number; rows: number; durationMs: number }> {
    return this.store.verificationCost();
  }

  inspectLease() {
    return this.store.inspectLease();
  }

  close(): Promise<void> {
    return this.store.close();
  }
}

const registry = new WeakMap<CanonPort, RealCanon>();

export function realCanonFor(canon: CanonPort): RealCanon | null {
  return registry.get(canon) ?? null;
}

export async function openCanon(
  options: OpenCanonOptions,
  deps: { faults: CompositionFaults | null; audit: CompositionAudit },
): Promise<OpenedCanon> {
  const store = new CanonStore({
    dir: options.canonDir,
    branchId: options.branchId,
    lock: true,
    clock: options.now,
    audit: deps.audit,
    ...(options.repair === null ? {} : { repair: options.repair }),
    ...(options.leaseOverride === null ? {} : { leaseOverride: options.leaseOverride }),
    ...(options.sizeWarningBytes === undefined
      ? {}
      : { sizeWarningBytes: options.sizeWarningBytes }),
  });
  await store.init();

  const canon = new RealCanon(store, deps.faults);
  registry.set(canon, canon);

  const leaseBreak = store.takeLeaseBreak();
  const repair = store.takeRepairTicket();
  const controls: CanonControlRecords = {
    leaseBreak:
      leaseBreak === null
        ? null
        : {
            decisionId: leaseBreak.decisionId,
            previous: leaseBreak.previous,
            newOwnerId: leaseBreak.newOwnerId,
            newFencingToken: leaseBreak.newFencingToken,
            reason: leaseBreak.reason,
          },
    repair,
    lease: null,
  };
  return { canon, controls };
}

function isPreDurableFailure(error: unknown): boolean {
  if (!isVioletteError(error)) return false;
  // These are decided before `store.append` writes any byte.
  switch (error.code) {
    case "EVENT_TOO_LARGE":
    case "SCHEMA_VERSION_UNSUPPORTED":
    case "ENVELOPE_INVALID":
    case "CANON_LOCKED":
    case "CANON_REPAIR_REFUSED":
    case "CANON_INTEGRITY":
      return true;
    default:
      return false;
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (isVioletteError(error)) return `${error.code}: ${error.message}`;
  return String(error);
}

/**
 * Model process death after an incomplete final frame reached the media.
 *
 * The header declares far more payload bytes than are present, which the frozen
 * decoder classifies as `incomplete_final_frame` (repairable) rather than a
 * chain or digest failure. No valid row is durable.
 */
async function writeTornFrame(filePath: string): Promise<void> {
  const zeros = "0".repeat(64);
  const header = `VIOLETTE-CANON-FRAME 2 4096 ${zeros}`;
  const partialPayload = '{"canonVersion":"2.0.0"';
  const handle = await open(filePath, "a");
  try {
    await handle.writeFile(`${header}\n${partialPayload}`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}
