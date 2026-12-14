import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PureCompiler } from "../dist/index.js";
import {
  baseRequest,
  runStartedRow,
  snapshot,
  userMessageRow,
} from "./support/helpers.ts";

const compilerSourcePath = fileURLToPath(new URL("../src/compiler.ts", import.meta.url));

test("the compiler source has no ambient dependency: no filesystem, clock, environment, randomness, or network", async () => {
  const source = await readFile(compilerSourcePath, "utf8");
  for (const forbidden of [
    "node:fs",
    "node:path",
    "node:crypto",
    "node:child_process",
    "node:http",
    "Date.now",
    "process.env",
    "Math.random",
    "randomUUID",
    "fetch(",
  ]) {
    assert.equal(
      source.includes(forbidden),
      false,
      `Compile must not contain ${forbidden}`,
    );
  }
  assert.equal(/\bimport\s*\(\s*["']/.test(source), false, "no dynamic imports in Compile");
});

test("identical requests produce identical prompt bytes, result hash, and provenance", () => {
  const rows = [
    runStartedRow(0),
    userMessageRow(1, "deterministic text"),
  ];
  const request = baseRequest({
    canon: snapshot(rows),
    selection: {
      mode: "provided",
      rowIndices: [1],
      sessionSummary: null,
      selectionHash: null,
    },
  });
  const compiler = new PureCompiler();
  const first = compiler.compile(request);
  const second = compiler.compile(request);
  assert.equal(first.prompt, second.prompt);
  assert.equal(first.promptBytes, second.promptBytes);
  assert.equal(first.estimatedTokens, second.estimatedTokens);
  assert.equal(first.resultHash, second.resultHash);
  assert.deepEqual(first.provenance, second.provenance);
  assert.equal(first.provenance.deterministicAssembly, true);
  assert.equal(first.provenance.selectionDeterministic, false);
});

test("compileId is explicit caller input and is never generated or replaced", () => {
  const compiler = new PureCompiler();
  const explicit = "22222222-2222-4222-8222-222222222222";
  const result = compiler.compile(baseRequest({ compileId: explicit }));
  assert.equal(result.provenance.compileId, explicit);

  assert.throws(
    () => compiler.compile(baseRequest({ compileId: "" })),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({ compileId: undefined as unknown as string }),
      ),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );
});

test("the snapshot must be attested, count-consistent, and digest-bound", () => {
  const compiler = new PureCompiler();
  const rows = [runStartedRow(0), userMessageRow(1)];
  const attested = snapshot(rows);

  const unverified = { ...attested, verified: false } as unknown as typeof attested;
  assert.throws(
    () => compiler.compile(baseRequest({ canon: unverified })),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_UNVERIFIED_CANON",
  );
  assert.throws(
    () =>
      compiler.compile(
        baseRequest({ canon: { ...attested, rowCount: attested.rows.length + 1 } }),
      ),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );

  // Removing a mandatory row while keeping the old digest is rejected.
  const stripped = {
    ...attested,
    rows: [rows[0] as (typeof rows)[number]],
    rowCount: 1,
  };
  assert.throws(
    () => compiler.compile(baseRequest({ canon: stripped })),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_UNVERIFIED_CANON",
  );
});

test("snapshot rows are checked for contiguity and branch identity", () => {
  const compiler = new PureCompiler();
  const first = runStartedRow(0);
  const second = userMessageRow(1);
  const broken = { ...second, seq: 7, canonRef: { branchId: "main", rowIndex: 7 } };
  const nonContiguous = snapshot([first, broken as typeof second]);
  assert.throws(
    () => compiler.compile(baseRequest({ canon: nonContiguous })),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_INVALID_REQUEST",
  );

  const mixed = {
    ...snapshot([runStartedRow(0)], "main"),
    rows: snapshot([runStartedRow(0)], "other").rows,
  };
  assert.throws(
    () => compiler.compile(baseRequest({ canon: mixed })),
    (error: unknown) => (error as { code?: string }).code === "COMPILE_UNVERIFIED_CANON",
  );
});
