#!/usr/bin/env node
/** Remove stale compiled test output so a deleted test cannot keep running. */
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
rmSync(path.join(appRoot, "packages", "ade-shell", "lib-test"), { recursive: true, force: true });
