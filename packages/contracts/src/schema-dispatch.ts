import { isSupportedContractVersion, type ContractVersion } from "./version.ts";

/**
 * Frozen JSON Schema sets for contract 2.0.0 and 2.1.0.
 *
 * A validator selects the schema set from the envelope `schemaVersion`; it
 * never guesses and never validates a 2.1.0 envelope against v2 schemas (or
 * vice versa). Frozen 2.0.0 and 2.1.0 documents remain in sibling directories
 * under packages/contracts/schemas/.
 */
export const CONTRACT_SCHEMA_SETS = ["v2", "v2.1"] as const;
export type ContractSchemaSet = (typeof CONTRACT_SCHEMA_SETS)[number];

export const SCHEMA_SET_FOR_VERSION: Readonly<Record<ContractVersion, ContractSchemaSet>> = {
  "2.0.0": "v2",
  "2.1.0": "v2.1",
};

export const VERSION_FOR_SCHEMA_SET: Readonly<Record<ContractSchemaSet, ContractVersion>> = {
  v2: "2.0.0",
  "v2.1": "2.1.0",
};

/** Select `v2` or `v2.1` from a version value; null for unsupported values. */
export function schemaSetForVersion(value: unknown): ContractSchemaSet | null {
  return isSupportedContractVersion(value) ? SCHEMA_SET_FOR_VERSION[value] : null;
}

/** Select the schema set from an envelope-like object's `schemaVersion`. */
export function schemaSetForEnvelope(envelope: unknown): ContractSchemaSet | null {
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) return null;
  return schemaSetForVersion((envelope as { schemaVersion?: unknown }).schemaVersion);
}

/** Directory name under packages/contracts/schemas/ for an envelope version. */
export function schemaDirectoryForVersion(
  version: ContractVersion,
): "schemas/v2" | "schemas/v2.1" {
  return SCHEMA_SET_FOR_VERSION[version] === "v2" ? "schemas/v2" : "schemas/v2.1";
}

/** Directory selector for an envelope's `schemaVersion`; null if unsupported. */
export function schemaDirectoryForEnvelope(
  envelope: unknown,
): "schemas/v2" | "schemas/v2.1" | null {
  const set = schemaSetForEnvelope(envelope);
  if (set === null) return null;
  return set === "v2" ? "schemas/v2" : "schemas/v2.1";
}

/** Version corresponding to a schema set name; null if unknown. */
export function versionForSchemaSet(set: unknown): ContractVersion | null {
  return set === "v2" || set === "v2.1" ? VERSION_FOR_SCHEMA_SET[set] : null;
}
