import type { VerificationCase } from "@violette/verification";
import { canonFencingCases } from "./canon-fencing.js";
import { commandCases } from "./command.js";
import { crashCases } from "./crash.js";
import { flowCases } from "./flows.js";
import { multitaskDeliveryCases } from "./multitask-delivery.js";
import { multitaskFoundationCases } from "./multitask.js";
import { pipeCases } from "./pipe.js";
import { previewCases } from "./preview.js";
import { recoveryCases } from "./recovery.js";

/** Every A6 integration/crash-matrix case, in execution order. */
export const cases: VerificationCase[] = [
  ...flowCases,
  ...crashCases,
  ...recoveryCases,
  ...pipeCases,
  ...canonFencingCases,
  ...multitaskFoundationCases,
  ...multitaskDeliveryCases,
  ...previewCases,
  ...commandCases,
];
