import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  COMMAND_TYPES,
  CONTRACT_VERSION,
  EVENT_TYPES,
  MAX_EVENT_BYTES,
  RPC_METHODS,
  RPC_PROTOCOL_VERSION,
} from "../src/common/contracts";

const contractRoot = path.resolve(process.cwd(), "..", "..", "packages", "contracts");

test("the shell projection still matches the frozen schema manifest", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(contractRoot, "schemas", "v2", "index.json"), "utf8"),
  ) as {
    contractVersion: string;
    rpcProtocolVersion: string;
    maxEventBytes: number;
    eventTypes: string[];
    commandTypes: string[];
    toolNames: string[];
  };
  assert.equal(CONTRACT_VERSION, manifest.contractVersion);
  assert.equal(RPC_PROTOCOL_VERSION, manifest.rpcProtocolVersion);
  assert.equal(MAX_EVENT_BYTES, manifest.maxEventBytes);
  assert.deepEqual([...EVENT_TYPES], manifest.eventTypes);
  assert.deepEqual([...COMMAND_TYPES], manifest.commandTypes);
});

test("the shell did not add a JSON-RPC method", () => {
  assert.deepEqual(
    Object.values(RPC_METHODS).sort(),
    [
      "violette/command",
      "violette/event",
      "violette/initialize",
      "violette/ping",
      "violette/shutdown",
      "violette/subscribe",
      "violette/unsubscribe",
    ].sort(),
  );
});

test("the frozen contract source declares the same version", () => {
  const versionSource = fs.readFileSync(
    path.join(contractRoot, "src", "version.ts"),
    "utf8",
  );
  assert.match(versionSource, /CONTRACT_VERSION = "2\.0\.0"/);
  assert.match(versionSource, /RPC_PROTOCOL_VERSION = "2\.0"/);
});
