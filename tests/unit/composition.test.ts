import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { referenceTarget } from "@violette/conformance";
import {
  assertComposition,
  assertRealTarget,
  loadRealComposition,
} from "@violette/verification";

test("the frozen reference target is refused on the real path", () => {
  assert.throws(
    () => assertRealTarget(referenceTarget, "unit"),
    /frozen reference target/,
  );
});

test("an invalid composition is rejected with a specific reason", () => {
  assert.throws(() => assertComposition({}, "unit"), /compositionVersion/);
  assert.throws(
    () =>
      assertComposition(
        { compositionVersion: "1", kind: "real", name: "x" },
        "unit",
      ),
    /createTarget/,
  );
});

test("loadRealComposition returns null when no module is declared", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "violette-composition-"));
  try {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }),
    );
    const resolved = await loadRealComposition({ workspaceRoot: root, env: {} });
    assert.equal(resolved, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRealComposition refuses a reference composition in real mode", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "violette-composition-"));
  try {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }),
    );
    const modulePath = path.join(root, "composition.mjs");
    await writeFile(
      modulePath,
      `export default {
        compositionVersion: "1",
        kind: "reference",
        name: "fake-real",
        createTarget() { return {}; }
      };`,
    );
    await assert.rejects(
      loadRealComposition({ workspaceRoot: root, env: {}, explicitPath: modulePath }),
      /requires kind "real"/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace metadata discovery finds a declared real composition module", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "violette-composition-"));
  try {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }),
    );
    const packageDir = path.join(root, "packages", "composition-host");
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({
        name: "composition-host",
        version: "0.0.0",
        private: true,
        violette: { walkingSkeletonComposition: "./composition.mjs" },
      }),
    );
    await writeFile(
      path.join(packageDir, "composition.mjs"),
      `export function createComposition() {
        return {
          compositionVersion: "1",
          kind: "real",
          name: "metadata-discovery",
          createTarget() { return { name: "t", capabilities: {}, async create() { throw new Error("unused"); } }; }
        };
      }`,
    );
    const resolved = await loadRealComposition({ workspaceRoot: root, env: {} });
    assert.equal(resolved?.discovery, "workspace");
    assert.equal(resolved?.composition.name, "metadata-discovery");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("environment discovery is used when no explicit path is supplied", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "violette-composition-"));
  try {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }),
    );
    const modulePath = path.join(root, "composition-env.mjs");
    await writeFile(
      modulePath,
      `export default {
        compositionVersion: "1",
        kind: "real",
        name: "env-discovery",
        createTarget() { return { name: "t", capabilities: {}, async create() { throw new Error("unused"); } }; }
      };`,
    );
    const resolved = await loadRealComposition({
      workspaceRoot: root,
      env: { VIOLETTE_COMPOSITION_MODULE: modulePath },
    });
    assert.equal(resolved?.discovery, "environment");
    assert.equal(resolved?.composition.name, "env-discovery");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a valid real composition module loads through createComposition()", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "violette-composition-"));
  try {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }),
    );
    const modulePath = path.join(root, "composition.mjs");
    await writeFile(
      modulePath,
      `export async function createComposition() {
        return {
          compositionVersion: "1",
          kind: "real",
          name: "unit-composition",
          createTarget() {
            return {
              name: "unit-target",
              capabilities: {
                crashInjection: false, retentionSimulation: false,
                canonCorruptionHook: false, fsAudit: false,
                symlinks: false, canonRepair: false, agentLoop: false
              },
              async create() { throw new Error("not used"); }
            };
          }
        };
      }`,
    );
    const resolved = await loadRealComposition({
      workspaceRoot: root,
      env: {},
      explicitPath: modulePath,
    });
    assert.notEqual(resolved, null);
    assert.equal(resolved?.composition.name, "unit-composition");
    assert.equal(resolved?.composition.kind, "real");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
