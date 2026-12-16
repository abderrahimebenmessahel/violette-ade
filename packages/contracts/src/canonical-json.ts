import { createHash } from "node:crypto";

/**
 * Canonical JSON rules for every hashed or deterministically assembled value.
 *
 * These rules are deliberately narrower than JSON:
 * - No `undefined`, functions, symbols, bigints, or class instances.
 * - Object keys sorted by UTF-16 code unit (JavaScript default sort).
 * - No whitespace.
 * - Numbers must be safe integers. Floats are rejected because JSON float
 *   formatting is not stable across engines and because the contract does not
 *   need them.
 * - Strings are serialized with JSON.stringify escaping, which is stable.
 * - `-0` is normalized to `0` (and therefore rejected as non-positive-zero
 *   only if it would change meaning; here it is simply serialized as 0).
 *
 * Hashing file content uses raw bytes, never this function.
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export class CanonicalJsonError extends Error {
  readonly path: string;

  constructor(message: string, path: string) {
    super(`${message} at ${path || "<root>"}`);
    this.name = "CanonicalJsonError";
    this.path = path;
  }
}

export function canonicalJson(value: unknown): string {
  return encode(value, "");
}

export function canonicalJsonBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), "utf8");
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function sha256OfCanonicalJson(value: unknown): string {
  return sha256Hex(canonicalJsonBytes(value));
}

/** SHA-256 of a zero-length file. Used as the base hash of a new file. */
export const EMPTY_CONTENT_HASH = sha256Hex(Buffer.alloc(0));

function encode(value: unknown, path: string): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError("non-finite number", path);
      }
      if (!Number.isSafeInteger(value)) {
        throw new CanonicalJsonError("non-integer or unsafe number", path);
      }
      return Object.is(value, -0) ? "0" : String(value);
    case "undefined":
      throw new CanonicalJsonError("undefined value", path);
    case "bigint":
      throw new CanonicalJsonError("bigint value", path);
    case "function":
      throw new CanonicalJsonError("function value", path);
    case "symbol":
      throw new CanonicalJsonError("symbol value", path);
    case "object":
      break;
    default:
      throw new CanonicalJsonError(`unsupported type ${typeof value}`, path);
  }

  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const element: unknown = value[i];
      if (element === undefined) {
        throw new CanonicalJsonError("array hole or undefined element", `${path}[${i}]`);
      }
      parts.push(encode(element, `${path}[${i}]`));
    }
    return `[${parts.join(",")}]`;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalJsonError("non-plain object", path);
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const child: unknown = record[key];
    if (child === undefined) {
      throw new CanonicalJsonError("undefined object property", `${path}.${key}`);
    }
    parts.push(`${JSON.stringify(key)}:${encode(child, `${path}.${key}`)}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * Deterministic display normalization for values that will be rendered into a
 * Compile prompt. This does NOT alter stored data or hashes.
 */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}
