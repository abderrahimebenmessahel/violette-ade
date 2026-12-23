import assert from "node:assert/strict";
import test from "node:test";
import {
  createReferenceComposition,
  discoverPackagedApp,
} from "@violette/verification";

test("packaged app discovery is explicit and never throws when no app exists", () => {
  const composition = createReferenceComposition(process.cwd());
  const discovery = discoverPackagedApp({
    workspaceRoot: process.cwd(),
    composition,
  });
  if (process.platform !== "win32") {
    assert.equal(discovery.app, null);
    return;
  }
  // The walking skeleton has no apps/ package yet. When one lands, this test
  // still passes: discovery returns either an app or a stated reason.
  assert.ok(discovery.app === null || discovery.app.executable.endsWith(".exe"));
  assert.ok(discovery.reason.length > 0);
});
