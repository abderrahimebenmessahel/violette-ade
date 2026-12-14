import { test } from "node:test";
import assert from "node:assert/strict";
import { JsonLineFramer, encodeFrame, rpcErrorToNovaError } from "../src/node/runtime/json-lines";

test("frames split across chunks, multiple frames per chunk, CRLF and blank lines", () => {
  const framer = new JsonLineFramer();
  const first = '{"jsonrpc":"2.0","id":1,"result":{"a":1}}';
  const second = '{"jsonrpc":"2.0","method":"novaade/event","params":{}}';
  const results = [];
  results.push(...framer.push(first.slice(0, 10)));
  results.push(...framer.push(`${first.slice(10)}\r\n\r\n${second}\n`));
  assert.equal(results.length, 2);
  assert.equal(results[0]?.kind, "message");
  assert.equal(results[1]?.kind, "message");
  assert.deepEqual(framer.end(), []);
});

test("a malformed frame is typed and the decoder stays usable", () => {
  const framer = new JsonLineFramer();
  const results = framer.push('not json\n{"jsonrpc":"2.0","id":2,"result":true}\n');
  assert.equal(results.length, 2);
  assert.equal(results[0]?.kind, "error");
  assert.equal(results[0]?.kind === "error" ? results[0].error.code : undefined, "PARSE_ERROR");
  assert.equal(results[1]?.kind, "message");
});

test("an oversized frame is discarded and the next frame still parses", () => {
  const framer = new JsonLineFramer({ maxFrameBytes: 64 });
  const long = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(80) });
  const results = framer.push(`${long}\n{"jsonrpc":"2.0","id":2,"result":true}\n`);
  assert.equal(results.length, 2);
  assert.equal(results[0]?.kind, "error");
  assert.equal(results[0]?.kind === "error" ? results[0].error.code : undefined, "FRAME_TOO_LARGE");
  assert.equal(results[1]?.kind, "message");
});

test("EOF inside a frame is an error, not silent truncation", () => {
  const framer = new JsonLineFramer();
  framer.push('{"jsonrpc":"2.0"');
  const results = framer.end();
  assert.equal(results.length, 1);
  assert.equal(results[0]?.kind, "error");
});

test("encodeFrame refuses an oversized message with FRAME_TOO_LARGE", () => {
  assert.throws(
    () => encodeFrame({ jsonrpc: "2.0", id: 1, result: "x".repeat(100) }, 32),
    (error: unknown) => (error as { code?: string }).code === "FRAME_TOO_LARGE",
  );
});

test("JSON-RPC application errors preserve the stable NovaError code", () => {
  const error = rpcErrorToNovaError({
    code: -32000,
    message: "approval does not match",
    data: { code: "APPROVAL_MISMATCH", retryable: false },
  });
  assert.equal(error.code, "APPROVAL_MISMATCH");
  assert.equal(error.message, "approval does not match");
  assert.equal(error.retryable, false);
});
