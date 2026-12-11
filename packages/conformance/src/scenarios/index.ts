import type { ConformanceScenario } from "../kit/target.ts";
import {
  cancelBeforeToolEffectScenario,
  compileReadOnlyScenario,
  duplicateCommandScenario,
  emptyFileWriteScenario,
  externalModificationScenario,
  oversizedUserInputScenario,
  selectedNonRenderableScenario,
  unknownOutcomeBlocksScenario,
} from "./core.ts";
import { reconnectGapScenario, restartReplayScenario } from "./transport.ts";
import {
  ambiguousOutcomeScenario,
  crashAfterRenameScenario,
  crashAfterStartedScenario,
  crashBeforeStartedScenario,
  fileDurabilityOrderScenario,
  symlinkAndStaleBaseScenario,
} from "./crash.ts";
import {
  providerCancellationScenario,
  providerIndependenceScenario,
} from "./provider.ts";
import { malformedCanonTailScenario, tamperedHashScenario } from "./canon.ts";
import {
  approvalBindingScenario,
  cancelDuringExecutionScenario,
  canonLeaseScenario,
  durableBeforePublishScenario,
} from "./durability.ts";

/** Ordered conformance suite. IDs are stable for traceability. */
export const scenarios: readonly ConformanceScenario[] = [
  duplicateCommandScenario,
  cancelBeforeToolEffectScenario,
  externalModificationScenario,
  crashBeforeStartedScenario,
  crashAfterStartedScenario,
  crashAfterRenameScenario,
  unknownOutcomeBlocksScenario,
  ambiguousOutcomeScenario,
  reconnectGapScenario,
  restartReplayScenario,
  providerCancellationScenario,
  providerIndependenceScenario,
  oversizedUserInputScenario,
  selectedNonRenderableScenario,
  compileReadOnlyScenario,
  malformedCanonTailScenario,
  tamperedHashScenario,
  symlinkAndStaleBaseScenario,
  fileDurabilityOrderScenario,
  emptyFileWriteScenario,
  approvalBindingScenario,
  cancelDuringExecutionScenario,
  canonLeaseScenario,
  durableBeforePublishScenario,
];

export {
  ambiguousOutcomeScenario,
  cancelBeforeToolEffectScenario,
  compileReadOnlyScenario,
  crashAfterRenameScenario,
  crashAfterStartedScenario,
  crashBeforeStartedScenario,
  duplicateCommandScenario,
  emptyFileWriteScenario,
  externalModificationScenario,
  fileDurabilityOrderScenario,
  malformedCanonTailScenario,
  oversizedUserInputScenario,
  providerCancellationScenario,
  providerIndependenceScenario,
  reconnectGapScenario,
  restartReplayScenario,
  selectedNonRenderableScenario,
  symlinkAndStaleBaseScenario,
  tamperedHashScenario,
  unknownOutcomeBlocksScenario,
  approvalBindingScenario,
  cancelDuringExecutionScenario,
  canonLeaseScenario,
  durableBeforePublishScenario,
};
