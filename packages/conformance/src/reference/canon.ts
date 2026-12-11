import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  CANON_VERSION,
  GENESIS_ROW_HASH,
  computeCanonRowHash,
  novaError,
  validateEventEnvelope,
  type CanonFailure,
  type CanonPort,
  type CanonRow,
  type CanonVerifyResult,
  type DurableEventDraft,
  type EventEnvelope,
} from "@novaade/contracts";
import { FsAudit, fsyncDirectory, fsyncFile, isNotFound } from "./fs-audit.ts";

export interface JsonlCanonOptions {
  dir: string;
  branchId: string;
  audit: FsAudit;
  clock?: () => string;
  /** Acquire the single-writer lease. Default true. */
  lock?: boolean;
}

interface LockFile {
  pid: number;
  branchId: string;
  startedAt: string;
}

/**
 * Reference single-writer, append-only, SHA-256 chained JSONL Canon.
 *
 * This is a conformance fake, not the production persistence layer. It is
 * deliberately strict: a malformed, truncated, reordered, or tampered tail
 * fails verification and no append is permitted afterwards.
 */
export class JsonlCanon implements CanonPort {
  readonly branchId: string;
  readonly dir: string;
  readonly filePath: string;
  readonly lockPath: string;

  private readonly audit: FsAudit;
  private readonly clock: () => string;
  private readonly useLock: boolean;
  private lockHeld = false;

  private rows: EventEnvelope[] = [];
  private rowHashes: string[] = [];

  constructor(options: JsonlCanonOptions) {
    this.branchId = options.branchId;
    this.dir = options.dir;
    this.audit = options.audit;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.useLock = options.lock ?? true;
    const fileBase = encodeURIComponent(options.branchId);
    this.filePath = join(this.dir, `${fileBase}.jsonl`);
    this.lockPath = join(this.dir, `${fileBase}.lock`);
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    if (this.useLock) await this.acquireLock();
    try {
      await this.reloadVerified();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async acquireLock(): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(this.lockPath, "wx");
        try {
          const lock: LockFile = {
            pid: process.pid,
            branchId: this.branchId,
            startedAt: this.clock(),
          };
          await handle.writeFile(JSON.stringify(lock), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        this.lockHeld = true;
        this.audit.record("lock.acquire", this.lockPath, this.branchId);
        return;
      } catch (error) {
        if ((error as { code?: unknown }).code !== "EEXIST") throw error;
        const stale = await this.isStaleLock();
        if (!stale) {
          throw novaError("CANON_LOCKED", "another writer holds the Canon lease", {
            details: { branchId: this.branchId, lockPath: this.lockPath },
          });
        }
        await unlink(this.lockPath).catch(() => undefined);
      }
    }
    throw novaError("CANON_LOCKED", "could not acquire the Canon lease");
  }

  private async isStaleLock(): Promise<boolean> {
    try {
      const raw = await readFile(this.lockPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<LockFile>;
      if (typeof parsed.pid !== "number") return false;
      try {
        process.kill(parsed.pid, 0);
        return false;
      } catch (error) {
        return (error as { code?: unknown }).code === "ESRCH";
      }
    } catch {
      return false;
    }
  }

  private async reloadVerified(): Promise<void> {
    const result = await this.verify();
    if (!result.ok) {
      throw novaError("CANON_INTEGRITY", "Canon failed verification; refusing to open", {
        details: { failures: result.failures as unknown as Record<string, never> },
      });
    }
    const rows = await this.parseRows();
    this.rows = rows.map((row) => row.envelope);
    this.rowHashes = rows.map((row) => row.rowHash);
  }

  /** Parses after a successful verify(); throws if the file is unreadable. */
  private async parseRows(): Promise<CanonRow[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    if (text.length === 0) return [];
    const lines = text.slice(0, -1).split("\n");
    return lines.map((line) => JSON.parse(line) as CanonRow);
  }

  async verify(): Promise<CanonVerifyResult> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.filePath);
    } catch (error) {
      if (isNotFound(error)) {
        return { ok: true, rows: 0, lastRowHash: GENESIS_ROW_HASH, lastSeq: -1 };
      }
      throw error;
    }

    if (bytes.length === 0) {
      return { ok: true, rows: 0, lastRowHash: GENESIS_ROW_HASH, lastSeq: -1 };
    }

    const text = bytes.toString("utf8");
    const complete = text.endsWith("\n");
    const lines = (complete ? text.slice(0, -1) : text).split("\n");
    const failures: CanonFailure[] = [];
    let prevHash: string | null = null;
    let validRows = 0;

    if (!complete) {
      failures.push({
        kind: "truncated_tail",
        rowIndex: null,
        line: lines.length,
        message: "branch file does not end with a complete newline-terminated row",
      });
    }

    const rowsToCheck = complete ? lines : lines.slice(0, -1);

    for (let index = 0; index < rowsToCheck.length; index += 1) {
      const line = rowsToCheck[index] ?? "";
      const lineNumber = index + 1;

      if (line.length === 0) {
        failures.push({
          kind: "malformed_row",
          rowIndex: null,
          line: lineNumber,
          message: "empty row",
        });
        break;
      }

      let row: CanonRow;
      try {
        row = JSON.parse(line) as CanonRow;
      } catch {
        failures.push({
          kind: "malformed_row",
          rowIndex: null,
          line: lineNumber,
          message: "row is not valid JSON",
        });
        break;
      }

      if (
        typeof row !== "object" ||
        row === null ||
        row.canonVersion !== CANON_VERSION ||
        row.branchId !== this.branchId ||
        typeof row.rowIndex !== "number" ||
        typeof row.rowHash !== "string" ||
        typeof row.envelope !== "object" ||
        row.envelope === null
      ) {
        failures.push({
          kind: "malformed_row",
          rowIndex: null,
          line: lineNumber,
          message: "row header is missing or has the wrong shape",
        });
        break;
      }

      if (row.rowIndex !== index) {
        failures.push({
          kind: "row_index_gap",
          rowIndex: index,
          line: lineNumber,
          message: `expected rowIndex ${index}, found ${row.rowIndex}`,
        });
        break;
      }

      if (row.prevRowHash !== prevHash) {
        failures.push({
          kind: "chain_break",
          rowIndex: index,
          line: lineNumber,
          message: `prevRowHash does not match row ${index - 1}`,
        });
        break;
      }

      const envelopeResult = validateEventEnvelope(row.envelope);
      if (!envelopeResult.ok) {
        failures.push({
          kind: "envelope_invalid",
          rowIndex: index,
          line: lineNumber,
          message: envelopeResult.issues.map((entry) => `${entry.path}: ${entry.message}`).join("; "),
        });
        break;
      }

      if (row.envelope.seq !== index) {
        failures.push({
          kind: "seq_mismatch",
          rowIndex: index,
          line: lineNumber,
          message: `envelope seq ${row.envelope.seq} does not equal row index ${index}`,
        });
        break;
      }

      const expectedHash = computeCanonRowHash(
        row.canonVersion,
        row.branchId,
        row.rowIndex,
        row.prevRowHash,
        row.envelope,
      );
      if (row.rowHash !== expectedHash) {
        failures.push({
          kind: "hash_mismatch",
          rowIndex: index,
          line: lineNumber,
          message: "row hash does not match row contents",
        });
        break;
      }

      prevHash = row.rowHash;
      validRows += 1;
    }

    if (failures.length > 0) {
      return { ok: false, rowsRead: validRows, failures };
    }
    return {
      ok: true,
      rows: validRows,
      lastRowHash: prevHash ?? GENESIS_ROW_HASH,
      lastSeq: validRows - 1,
    };
  }

  async append(draft: DurableEventDraft): Promise<EventEnvelope> {
    const rowIndex = this.rows.length;
    const prevRowHash = this.rowHashes[rowIndex - 1] ?? null;
    const envelope: EventEnvelope = {
      ...draft,
      seq: rowIndex,
      canonRef: { branchId: this.branchId, rowIndex },
    };

    const check = validateEventEnvelope(envelope);
    if (!check.ok) {
      throw novaError("ENVELOPE_INVALID", "refusing to append an invalid event", {
        details: { issues: check.issues as unknown as Record<string, never> },
      });
    }

    const rowHash = computeCanonRowHash(
      CANON_VERSION,
      this.branchId,
      rowIndex,
      prevRowHash,
      envelope,
    );
    const row: CanonRow = {
      canonVersion: CANON_VERSION,
      branchId: this.branchId,
      rowIndex,
      prevRowHash,
      rowHash,
      envelope,
    };
    const line = `${JSON.stringify(row)}\n`;

    const handle = await open(this.filePath, "a");
    try {
      await handle.writeFile(line, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    this.audit.record("log.append", this.filePath, draft.type);
    this.audit.record("log.fsync", this.filePath, `${draft.type}@${rowIndex}`);
    const sync = await fsyncDirectory(this.dir);
    this.audit.record("log.fsync_dir", this.dir, sync);

    this.rows.push(envelope);
    this.rowHashes.push(rowHash);
    return structuredClone(envelope);
  }

  async readAll(): Promise<readonly EventEnvelope[]> {
    return structuredClone(this.rows);
  }

  async readAfter(seq: number): Promise<readonly EventEnvelope[]> {
    return structuredClone(this.rows.slice(Math.max(0, seq + 1)));
  }

  async headSeq(): Promise<number> {
    return this.rows.length - 1;
  }

  async fsyncLog(): Promise<void> {
    await fsyncFile(this.filePath);
  }

  async close(): Promise<void> {
    if (this.lockHeld) {
      await unlink(this.lockPath).catch(() => undefined);
      this.lockHeld = false;
      this.audit.record("lock.release", this.lockPath, this.branchId);
    }
  }

  /**
   * Models OS resource release at process death: the lease file is removed so
   * a restarted process can open the branch. Temp files and journal rows are
   * intentionally left behind to exercise recovery.
   */
  async releaseForSimulatedCrash(): Promise<void> {
    if (this.lockHeld) {
      await unlink(this.lockPath).catch(() => undefined);
      this.lockHeld = false;
      this.audit.record("lock.release", this.lockPath, "simulated_crash");
    }
  }
}
