import type { VerificationCase } from "@novaade/verification";
import { canonFencingCases } from "./canon-fencing.js";
import { crashCases } from "./crash.js";
import { flowCases } from "./flows.js";
import { pipeCases } from "./pipe.js";
import { recoveryCases } from "./recovery.js";

/** Every A6 integration/crash-matrix case, in execution order. */
export const cases: VerificationCase[] = [
  ...flowCases,
  ...crashCases,
  ...recoveryCases,
  ...pipeCases,
  ...canonFencingCases,
];
