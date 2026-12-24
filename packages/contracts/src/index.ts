/**
 * Violette ADE runtime contracts 2.0.0 and additive 2.1.0 (command tool).
 *
 * 2.0.0 remains frozen under `schemas/v2/`; 2.1.0 is the additive frozen
 * contract under `schemas/v2.1/` (normative text:
 * docs/contracts/CONTRACTS_2_1_0.md). Legacy 2.0.0 constants and catalog
 * exports stay unchanged; 2.1.0 additions are explicit. No imports from Theia,
 * Polycode, or any vendor reference tree are permitted here.
 */
export * from "./version.ts";
export * from "./schema-dispatch.ts";
export * from "./canonical-json.ts";
export * from "./ids.ts";
export * from "./errors.ts";
export * from "./tool-types.ts";
export * from "./paths.ts";
export * from "./events.ts";
export * from "./commands.ts";
export * from "./envelope.ts";
export * from "./state-machines.ts";
export * from "./canon-row.ts";
export * from "./canon-frame.ts";
export * from "./event-consumer.ts";
export * from "./budget.ts";
export * from "./jsonrpc.ts";
export * from "./agent.ts";
export * from "./ports/provider.ts";
export * from "./ports/tool-gateway.ts";
export * from "./ports/event-transport.ts";
export * from "./ports/canon.ts";
export * from "./ports/compile.ts";
