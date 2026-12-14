import type { VerificationCase } from "@novaade/verification";
import { packagedCases } from "./packaged.js";

/** Packaged Windows E2E cases. Each is discovery-gated and reports NOT_RUN without an app. */
export const cases: VerificationCase[] = [...packagedCases];
