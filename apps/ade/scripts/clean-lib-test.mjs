#!/usr/bin/env node
/** Remove stale compiled output so a deleted test or E2E module cannot keep running. */
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
rmSync(path.join(appRoot, "packages", "ade-shell", "lib-test"), { recursive: true, force: true });
rmSync(path.join(appRoot, "packages", "ade-shell", "lib"), { recursive: true, force: true });
