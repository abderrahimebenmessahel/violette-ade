import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { READ_ONLY_METHODS, resolveAutomationPaths } from "@violette/automation-api";
import { inspectAutomationArtifactMarkers } from "@violette/verification";

const repoRoot = process.cwd();
const shellRoot = path.join(repoRoot, "apps", "ade", "packages", "ade-shell");
const automationRoot = path.join(repoRoot, "packages", "automation-api");

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function read(relative: string): string {
  return readFileSync(path.join(repoRoot, relative), "utf8");
}

const CONTROL_NAMES = [
  "startTask",
  "cancelRun",
  "decideTool",
  "executeTool",
  "reconcileTool",
  "restartBackend",
  "restartSidecar",
  "armNamedFault",
] as const;

test("automation client/server code never imports RuntimeCore or a runtime package", () => {
  const files = [
    "packages/automation-api/src/index.ts",
    "packages/automation-api/src/client.ts",
    "packages/automation-api/src/protocol.ts",
    "packages/automation-api/src/cli.ts",
    "packages/automation-api/src/sanitize.ts",
    "packages/automation-api/src/server/server.ts",
    "packages/automation-api/src/server/read-only.ts",
    "packages/automation-api/src/server/backend.ts",
    "apps/ade/packages/ade-shell/src/node/automation/automation-service.ts",
    "apps/ade/packages/ade-shell/src/node/automation/e2e-control.ts",
    "apps/ade/packages/ade-shell/src/node/automation/e2e-deps.ts",
  ];
  for (const relative of files) {
    const text = stripComments(read(relative));
    assert.equal(
      /(?:from|require\(|import\()\s*["'][^"']*(?:runtime-core|runtime-host|skeleton-composition|@violette\/execution)["']/i.test(
        text,
      ),
      false,
      `${relative} must not import runtime internals`,
    );
    assert.equal(
      /\bRuntimeCore\b/.test(text),
      false,
      `${relative} must not reference RuntimeCore`,
    );
  }
  const manifest = JSON.parse(read("packages/automation-api/package.json")) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0);
});

test("the normal build automation stub contains no E2E control methods or fault adapter", () => {
  const stub = read("apps/ade/packages/ade-shell/src/node/automation/e2e-control.ts");
  for (const name of CONTROL_NAMES) {
    assert.equal(stub.includes(name), false, `normal stub must not contain ${name}`);
  }
  assert.equal(stub.includes("sidecar.crash"), false);
  assert.equal(stub.includes("__violetteAutomationE2E"), false);
  assert.match(stub, /return null;/);
});

test("the E2E template contains every control method and the named fault adapter, and the E2E build wires it", () => {
  const templatePath = path.join(
    shellRoot,
    "e2e",
    "node",
    "automation",
    "e2e-control.ts",
  );
  assert.equal(existsSync(templatePath), true, "the E2E automation template must exist");
  const template = readFileSync(templatePath, "utf8");
  for (const name of CONTROL_NAMES) {
    assert.equal(template.includes(name), true, `E2E template must implement ${name}`);
  }
  assert.match(template, /__violetteAutomationE2E/);
  assert.match(template, /sidecar\.crash/);
  assert.match(template, /process\.kill\(pid, "SIGKILL"\)/);
  const buildScript = read("apps/ade/scripts/build-e2e.mjs");
  assert.match(buildScript, /"node\/automation\/e2e-control\.ts"/);
});

test("Theia automation adapter is disabled by default and gates E2E control on build-time and runtime flags", () => {
  const service = read(
    "apps/ade/packages/ade-shell/src/node/automation/automation-service.ts",
  );
  assert.match(service, /VIOLETTE_AUTOMATION/);
  assert.match(service, /if \(!launch\.enabled\) return;/);
  assert.match(service, /if \(!E2E_BUILD \|\| input\.e2e\.build !== true \|\| input\.e2e\.enabled !== true\)/);
  assert.match(service, /if \(launch\.profile === "e2e"\)/);
  assert.match(service, /AUTOMATION_ADAPTER_MARKER = "violette-automation-adapter-readonly"/);
  // The normal stub is the committed file; the E2E template is only copied by
  // build-e2e.mjs.
  assert.match(read("apps/ade/scripts/build-prod.mjs"), /E2E_BUILD = false/);
});

test("automation transport uses a state-derived local endpoint and never opens TCP", () => {
  const paths = resolveAutomationPaths(path.join(path.parse(process.cwd()).root, "violette-state-test"));
  if (process.platform === "win32") {
    assert.equal(paths.endpoint.startsWith("\\\\.\\pipe\\violette-automation-"), true);
  } else {
    assert.equal(paths.endpoint.endsWith(".sock"), true);
  }
  assert.equal(read("packages/automation-api/src/server/server.ts").includes("listen("), true);
  const serverSource = stripComments(read("packages/automation-api/src/server/server.ts"));
  assert.match(serverSource, /server\.listen\(this\.paths\.endpoint\)/);
  assert.equal(/listen\s*\(\s*\d/.test(serverSource), false);
  assert.equal(/\.listen\s*\(\s*\{[^}]*port/.test(serverSource), false);
  assert.equal(/createConnection\s*\(\s*\{[^}]*host/.test(read("packages/automation-api/src/client.ts")), false);
});

test("artifact marker inspection enforces normal/E2E automation surface separation", () => {
  const readOnly = Buffer.from("violette-automation-adapter-readonly", "utf8");
  const e2e = Buffer.from("__violetteAutomationE2E", "utf8");
  const fault = Buffer.from("armNamedFault", "utf8");
  const normalOk = inspectAutomationArtifactMarkers(
    Buffer.concat([Buffer.from("prefix"), readOnly]),
    "production",
    "app.asar",
  );
  assert.deepEqual(normalOk.findings, []);
  assert.equal(normalOk.surface.readOnlyAdapterMarker, true);
  assert.equal(normalOk.surface.e2eControlMarker, false);
  assert.equal(normalOk.surface.e2eFaultMethodMarker, false);

  const normalLeak = inspectAutomationArtifactMarkers(
    Buffer.concat([readOnly, e2e, fault]),
    "production",
    "app.asar",
  );
  assert.deepEqual(
    normalLeak.findings.map(finding => finding.kind).sort(),
    ["automation-control-method-in-normal-package", "automation-e2e-surface-in-normal-package"],
  );

  const normalMissing = inspectAutomationArtifactMarkers(
    Buffer.from("unrelated bundle"),
    "production",
    "app.asar",
  );
  assert.deepEqual(
    normalMissing.findings.map(finding => finding.kind),
    ["automation-readonly-surface-missing"],
  );

  const e2eOk = inspectAutomationArtifactMarkers(
    Buffer.concat([readOnly, e2e, fault]),
    "e2e",
    "app.asar",
  );
  assert.deepEqual(e2eOk.findings, []);
  assert.equal(e2eOk.surface.readOnlyAdapterMarker, true);
  assert.equal(e2eOk.surface.e2eControlMarker, true);
  assert.equal(e2eOk.surface.e2eFaultMethodMarker, true);

  const e2eMissing = inspectAutomationArtifactMarkers(
    readOnly,
    "e2e",
    "app.asar",
  );
  assert.deepEqual(
    e2eMissing.findings.map(finding => finding.kind),
    ["automation-e2e-surface-missing"],
  );
});

test("client-only waitForEvent is not a server method; server advertises only read-only + gated control", () => {
  assert.equal((READ_ONLY_METHODS as readonly string[]).includes("waitForEvent"), false);
  const server = read("packages/automation-api/src/server/server.ts");
  assert.equal(server.includes('"waitForEvent"'), false);
});
