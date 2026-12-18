import type { VerificationCase } from "@novaade/verification";
import { automationCases } from "./automation.js";
import { packagedCases } from "./packaged.js";
import { packagedMultitaskCases } from "./multitask.js";

/** Packaged Windows E2E cases. Each is discovery-gated and reports NOT_RUN without an app. */
export const cases: VerificationCase[] = [
  ...packagedCases,
  ...automationCases,
  ...packagedMultitaskCases,
];
