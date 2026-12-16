import { randomUUID } from "node:crypto";

export type Uuid = string;
export type Sha256Hex = string;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isUuid(value: unknown): value is Uuid {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isSha256Hex(value: unknown): value is Sha256Hex {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

/** IDs used for project/task/run/branch identifiers. */
export function isSlugId(value: unknown): value is string {
  return typeof value === "string" && SLUG_PATTERN.test(value);
}

export function newUuid(): Uuid {
  return randomUUID();
}

export interface IdFactory {
  next(): Uuid;
}

export const cryptoIdFactory: IdFactory = {
  next: newUuid,
};

/**
 * Deterministic UUID-shaped ID generator for fakes and tests. Never use in
 * production: IDs must be unique across restarts and concurrent processes.
 */
export function createSequentialIdFactory(prefix = 0): IdFactory {
  let counter = prefix;
  return {
    next(): Uuid {
      counter += 1;
      const tail = counter.toString(16).padStart(12, "0");
      return `00000000-0000-4000-8000-${tail}`;
    },
  };
}
