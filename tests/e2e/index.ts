import type { VerificationCase } from "@violette/verification";
import { automationCases } from "./automation.js";
import { packagedCommandCases } from "./command.js";
import { packagedCases } from "./packaged.js";
import { packagedMultitaskCases } from "./multitask.js";
import { packagedPreviewCases } from "./preview.js";

/** Packaged Windows E2E cases. Each is discovery-gated and reports NOT_RUN without an app. */
export const cases: VerificationCase[] = [
  ...packagedCases,
  ...automationCases,
  ...packagedMultitaskCases,
  ...packagedPreviewCases,
  ...packagedCommandCases,
];
