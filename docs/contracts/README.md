# Violette ADE Contract Documentation

This directory is the index of the frozen runtime contracts and their design
record.

## Frozen normative contracts

| Contract | Status | Normative document | Freeze record | Schemas |
|---|---|---|---|---|
| `2.0.0` | **Frozen** (legacy) | [CONTRACTS.md](CONTRACTS.md) | [CONTRACTS_FREEZE_V2.md](../decisions/CONTRACTS_FREEZE_V2.md) | `packages/contracts/schemas/v2/**` |
| `2.1.0` | **Frozen** (additive command tool) | [CONTRACTS_2_1_0.md](CONTRACTS_2_1_0.md) | [CONTRACTS_FREEZE_V2_1.md](CONTRACTS_FREEZE_V2_1.md) | `packages/contracts/schemas/v2.1/**` |

Both contracts use RPC protocol `2.0` and Canon format `2.0.0`. Contract
`2.1.0` adds the `command` tool without modifying the frozen `2.0.0` schemas,
catalogs, conformance suites, or Compile format.

## Contract 2.1.0 accepted design record (historical)

- [ADR-0006: Agent Command Execution](../adr/ADR-0006-agent-command-execution.md)
- [CONTRACT_2_1_0_PROPOSAL.md](CONTRACT_2_1_0_PROPOSAL.md)
- [COMMAND_TOOL_INTERFACE.md](../integration/COMMAND_TOOL_INTERFACE.md)
- [COMMAND_OPEN_QUESTIONS.md](COMMAND_OPEN_QUESTIONS.md)
- [COMMAND_DESIGN_REMEDIATION.md](../decisions/COMMAND_DESIGN_REMEDIATION.md)
- [COMMAND_DESIGN_ACCEPTANCE.md](../decisions/COMMAND_DESIGN_ACCEPTANCE.md)
- [COMMAND_DESIGN_ACCEPTANCE_FIXES.md](../decisions/COMMAND_DESIGN_ACCEPTANCE_FIXES.md)
- [COMMAND_DESIGN_ACCEPTANCE_2.md](../decisions/COMMAND_DESIGN_ACCEPTANCE_2.md)
- Accepted design copies of the schema set: `proposals/v2.1/**` (frozen copies
  are `packages/contracts/schemas/v2.1/**`)
- Probe/historical evidence: `packages/conformance-command-proposal/`

## Historical 2.0.0 materials

- [ERRATA_2_0_1.md](ERRATA_2_0_1.md)
- [TRACEABILITY.md](TRACEABILITY.md)
- [IMPLEMENTATION_GUIDE.md](IMPLEMENTATION_GUIDE.md)
- [OPEN_QUESTIONS.md](OPEN_QUESTIONS.md)
- [V2_SKELETON_LIMITATIONS.md](V2_SKELETON_LIMITATIONS.md)
- `schemas/v1/` in `packages/contracts` is retained historical evidence only;
  nothing in v2/v2.1 reads it.
