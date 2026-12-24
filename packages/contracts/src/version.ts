/**
 * Contract versions supported by this package.
 *
 * `2.0.0` remains the frozen legacy constant used by existing 2.0.0 code and
 * frozen conformance tests. `2.1.0` is the additive command-tool contract
 * frozen in docs/contracts/CONTRACTS_2_1_0.md.
 *
 * Versioning policy (see docs/contracts/CONTRACTS.md §2 and
 * docs/contracts/CONTRACTS_2_1_0.md):
 * - MAJOR: breaking envelope, state machine, durability, or framing semantics.
 * - MINOR: additive event/command/error code, additive optional payload field.
 * - PATCH: documentation or schema clarification with no wire change.
 */
export const CONTRACT_VERSION = "2.0.0" as const;

/** Additive 2.1.0 contract version (command tool); legacy 2.0.0 remains the default. */
export const CONTRACT_VERSION_2_1_0 = "2.1.0" as const;

/** New code uses the latest accepted contract version explicitly. */
export const LATEST_CONTRACT_VERSION = CONTRACT_VERSION_2_1_0;

export const SUPPORTED_CONTRACT_VERSIONS = ["2.0.0", "2.1.0"] as const;

export type ContractVersion = (typeof SUPPORTED_CONTRACT_VERSIONS)[number];

export function isSupportedContractVersion(value: unknown): value is ContractVersion {
  return value === "2.0.0" || value === "2.1.0";
}

/** JSON-RPC protocol version announced during `initialize`. */
export const RPC_PROTOCOL_VERSION = "2.0" as const;
