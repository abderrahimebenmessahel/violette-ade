import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ajv, validate } from "../src/index.ts";

const schemasRoot = fileURLToPath(new URL("../../contracts/schemas/", import.meta.url));
const probePath = fileURLToPath(
  new URL("../../conformance-command-proposal/probe.mjs", import.meta.url),
);

test("strict Ajv compile: frozen v2 and v2.1 schema sets", () => {
  assert.ok(ajv.getSchema("v2/event.schema.json"));
  assert.ok(ajv.getSchema("v2/command.schema.json"));
  assert.ok(ajv.getSchema("v2.1/event.schema.json"));
  assert.ok(ajv.getSchema("v2.1/command.schema.json"));
  assert.equal(typeof validate.v21Event, "function");

  const v2Index = JSON.parse(
    readFileSync(`${schemasRoot}v2/index.json`, "utf8"),
  ) as Record<string, unknown>;
  const v21Index = JSON.parse(
    readFileSync(`${schemasRoot}v2.1/index.json`, "utf8"),
  ) as Record<string, unknown>;
  assert.equal(v2Index["contractVersion"], "2.0.0");
  assert.deepEqual(v2Index["toolNames"], ["read", "write", "edit"]);
  assert.equal(v21Index["contractVersion"], "2.1.0");
  assert.equal(v21Index["rpcProtocolVersion"], "2.0");
  assert.equal(v21Index["canonVersion"], "2.0.0");
  assert.deepEqual(v21Index["toolNames"], ["read", "write", "edit", "command"]);
  assert.deepEqual(v21Index["mutatingToolNames"], ["write", "edit", "command"]);
  assert.equal((v21Index["eventTypes"] as unknown[]).length, 31);
  assert.equal((v21Index["commandTypes"] as unknown[]).length, 7);

  const manifestDigest = createHash("sha256")
    .update(readFileSync(`${schemasRoot}v2/index.json`))
    .digest("hex");
  assert.equal(
    manifestDigest,
    "a8da6464905883e7da69a9578433f416b80d7d63c1567a792dffec47cfa8cf5c",
    "frozen v2 schema manifest digest must remain unchanged",
  );
});

test("accepted 54 schema boundary assertions remain green", () => {
  const result = spawnSync(process.execPath, [probePath], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const summary = JSON.parse(result.stdout) as {
    strictCompile: boolean;
    boundaryAssertions: { total: number; passed: number; failed: number };
    failures: unknown[];
  };
  assert.equal(summary.strictCompile, true);
  assert.equal(summary.boundaryAssertions.total, 54);
  assert.equal(summary.boundaryAssertions.passed, 54);
  assert.equal(summary.boundaryAssertions.failed, 0);
  assert.deepEqual(summary.failures, []);
});
