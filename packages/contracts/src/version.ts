/**
 * Contract version. This is the only version this package emits or accepts
 * without an explicit compatibility adapter.
 *
 * `2.0.0` is frozen. The freeze record is
 * docs/decisions/CONTRACTS_FREEZE_V2.md. The freeze covers the contract surface,
 * not production behaviour; implementation-specific gaps remain owned and tested
 * by the A1–A6 tracks (docs/contracts/V2_SKELETON_LIMITATIONS.md).
 *
 * Versioning policy (see docs/contracts/CONTRACTS.md §2):
 * - MAJOR: breaking envelope, state machine, durability, or framing semantics.
 * - MINOR: additive event/command/error code, additive optional payload field.
 * - PATCH: documentation or schema clarification with no wire change.
 */
export const CONTRACT_VERSION = "2.0.0" as const;

export type ContractVersion = typeof CONTRACT_VERSION;

export const SUPPORTED_CONTRACT_VERSIONS: readonly string[] = [CONTRACT_VERSION];

export function isSupportedContractVersion(value: unknown): value is ContractVersion {
  return typeof value === "string" && SUPPORTED_CONTRACT_VERSIONS.includes(value);
}

/** JSON-RPC protocol version announced during `initialize`. */
export const RPC_PROTOCOL_VERSION = "2.0" as const;
