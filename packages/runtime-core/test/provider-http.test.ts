import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  ProviderAbortError,
  type ProviderFrame,
  type ProviderRequest,
} from "@violette/contracts";
import {
  MAX_PROVIDER_BATCH_TOOL_CALLS,
  createOpenAICompatibleProvider,
  type FetchInitLike,
  type FetchLike,
  type HttpResponseLike,
} from "../src/index.ts";

const NL = String.fromCharCode(10);
const SEP = NL + NL;

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      Promise.resolve(handler(req, res, body)).catch(() => {
        res.statusCode = 500;
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  try {
    await run(address.port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function sse(res: ServerResponse, payload: unknown): void {
  res.write("data: " + JSON.stringify(payload) + SEP);
}

function delta(content: string): unknown {
  return { choices: [{ index: 0, delta: { content } }] };
}

function request(model = "mock-model"): ProviderRequest {
  return {
    requestId: "req-1",
    model,
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    maxOutputBytes: 1024 * 1024,
    temperature: 0,
    iteration: 1,
  };
}

const fetchImpl: FetchLike = (url, init: FetchInitLike) =>
  (globalThis.fetch as unknown as (input: string, init: FetchInitLike) => Promise<HttpResponseLike>)(
    url,
    init,
  );

function providerFor(
  port: number,
  overrides: Partial<Parameters<typeof createOpenAICompatibleProvider>[0]> = {},
  secret: string | null = "sk-test-secret",
) {
  return createOpenAICompatibleProvider(
    {
      providerId: "mock",
      model: "mock-model",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      credential: { kind: "secret-ref", handle: "test-key" },
      networkEnabled: true,
      allowLoopbackHttp: true,
      maxOutputBytes: 1024 * 1024,
      ...overrides,
    },
    {
      secrets: {
        resolve: async () => {
          if (secret === null) throw new Error("missing secret");
          return secret;
        },
      },
      fetch: fetchImpl,
    },
  );
}

async function collect(provider: ReturnType<typeof providerFor>, signal: AbortSignal) {
  const frames: ProviderFrame[] = [];
  for await (const frame of provider.stream(request(), { signal })) frames.push(frame);
  return frames;
}

// Tests are appended below.

test("mock server sanity", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("Hi"));
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port), new AbortController().signal);
      assert.equal(frames.length, 2);
    },
  );
});

// next test

test("streaming text completes with concatenated deltas", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("Hel"));
      sse(res, delta("lo"));
      sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port), new AbortController().signal);
      assert.deepEqual(frames[0], { type: "delta", text: "Hel" });
      assert.deepEqual(frames[1], { type: "delta", text: "lo" });
      assert.deepEqual(frames[2], { type: "completed", message: "Hello", frameCount: 2 });
    },
  );
});

test("request shape", async () => {
  let seenUrl = "";
  let seenAuth = "";
  let seenBody: Record<string, unknown> = {};
  await withServer(
    (req, res, raw) => {
      seenUrl = req.url ?? "";
      const header = req.headers.authorization;
      seenAuth = typeof header === "string" ? header : "";
      seenBody = JSON.parse(raw) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("ok"));
      res.end();
    },
    async (port) => {
      await collect(providerFor(port), new AbortController().signal);
    },
  );
  assert.equal(seenUrl, "/v1/chat/completions");
  assert.equal(seenAuth, "Bearer sk-test-secret");
  assert.equal(seenBody["model"], "mock-model");
  assert.equal(seenBody["stream"], true);
  assert.equal(JSON.stringify(seenBody).includes("sk-test-secret"), false);
});

test("a complete chunked tool call becomes one parsed tool_call frame", async () => {
  const args = JSON.stringify({ path: "a.txt" });
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_1", function: { name: "read", arguments: args.slice(0, 7) } },
              ],
            },
          },
        ],
      });
      sse(res, {
        choices: [
          { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(7) } }] } },
        ],
      });
      sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port), new AbortController().signal);
      assert.equal(frames.length, 1);
      const frame = frames[0];
      assert.equal(frame?.type, "tool_call");
      if (frame?.type !== "tool_call") return;
      assert.equal(frame.toolCall.providerToolCallId, "call_1");
      assert.equal(frame.toolCall.toolName, "read");
      assert.deepEqual(frame.toolCall.arguments, { path: "a.txt" });
    },
  );
});

test("malformed and truncated tool arguments become error frames, never execution", async () => {
  const variants = ["{not json", JSON.stringify({ path: "a.txt" }).slice(0, -1)];
  for (const args of variants) {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        sse(res, {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: "call_bad", function: { name: "write", arguments: args } },
                ],
              },
            },
          ],
        });
        sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        res.end();
      },
      async (port) => {
        const frames = await collect(providerFor(port), new AbortController().signal);
        assert.equal(frames.length, 1);
        assert.equal(frames[0]?.type, "error");
        if (frames[0]?.type === "error") {
          assert.equal(frames[0].error.code, "PROVIDER_FAILED");
        }
      },
    );
  }
});

test("malformed SSE JSON and provider error events become error frames", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {not json}" + SEP);
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port), new AbortController().signal);
      assert.equal(frames.length, 1);
      assert.equal(frames[0]?.type, "error");
    },
  );
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, { error: { message: "upstream failed" } });
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port), new AbortController().signal);
      assert.equal(frames.length, 1);
      assert.equal(frames[0]?.type, "error");
    },
  );
});

test("abort stops the stream and never yields a completion", async () => {
  const controller = new AbortController();
  await withServer(
    async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("first"));
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      sse(res, delta("late"));
      res.end();
    },
    async (port) => {
      let frames = 0;
      let thrown: unknown = null;
      try {
        for await (const frame of providerFor(port).stream(request(), {
          signal: controller.signal,
        })) {
          frames += 1;
          if (frame.type === "delta") controller.abort();
        }
      } catch (error) {
        thrown = error;
      }
      assert.equal(frames >= 1, true);
      assert.equal(thrown instanceof ProviderAbortError, true);
    },
  );
});

test("output beyond the cap fails rather than truncating silently", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("123456"));
      res.end();
    },
    async (port) => {
      let code: string | undefined;
      try {
        await collect(providerFor(port, { maxOutputBytes: 5 }), new AbortController().signal);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      assert.equal(code, "PROVIDER_OUTPUT_TOO_LARGE");
    },
  );
});

test("configuration is explicit: network, endpoint, credential", async () => {
  assert.throws(
    () => providerFor(1, { networkEnabled: false }),
    (error: unknown) => (error as { code?: string }).code === "PROVIDER_CONFIG_REQUIRED",
  );
  assert.throws(
    () => providerFor(1, { baseUrl: undefined as unknown as string }),
    (error: unknown) => (error as { code?: string }).code === "PROVIDER_CONFIG_REQUIRED",
  );
  let code: string | undefined;
  try {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        sse(res, delta("x"));
        res.end();
      },
      async (port) => {
        await collect(providerFor(port, {}, null), new AbortController().signal);
      },
    );
  } catch (error) {
    code = (error as { code?: string }).code;
  }
  assert.equal(code, "PROVIDER_CONFIG_REQUIRED");
});






test("multiple tool calls in one assistant turn become ordered tool_call frames", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 1, id: "call_2", function: { name: "read", arguments: JSON.stringify({ path: "b.txt" }) } },
                { index: 0, id: "call_1", function: { name: "read", arguments: JSON.stringify({ path: "a.txt" }) } },
              ],
            },
          },
        ],
      });
      sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port), new AbortController().signal);
      assert.equal(frames.length, 2);
      assert.equal(frames[0]?.type, "tool_call");
      assert.equal(frames[1]?.type, "tool_call");
      if (frames[0]?.type !== "tool_call" || frames[1]?.type !== "tool_call") return;
      assert.equal(frames[0].toolCall.providerToolCallId, "call_1");
      assert.deepEqual(frames[0].toolCall.arguments, { path: "a.txt" });
      assert.equal(frames[1].toolCall.providerToolCallId, "call_2");
      assert.deepEqual(frames[1].toolCall.arguments, { path: "b.txt" });
    },
  );
});

test("a batch beyond the maximum becomes one sanitized error frame", async () => {
  const marker = "RAW_BATCH_ARGUMENT_MARKER";
  const calls = Array.from({ length: MAX_PROVIDER_BATCH_TOOL_CALLS + 1 }, (_, index) => ({
    index,
    id: "call_" + String(index),
    function: { name: "read", arguments: JSON.stringify({ path: "f" + String(index) + ".txt", marker }) },
  }));
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, { choices: [{ index: 0, delta: { tool_calls: calls } }] });
      sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port), new AbortController().signal);
      assert.equal(frames.length, 1);
      assert.equal(frames[0]?.type, "error");
      if (frames[0]?.type !== "error") return;
      assert.equal(frames[0].error.code, "PROVIDER_FAILED");
      assert.equal(frames[0].error.details?.reason, "batch_too_large");
      assert.equal(frames[0].error.details?.maxCalls, MAX_PROVIDER_BATCH_TOOL_CALLS);
      assert.equal(JSON.stringify(frames[0]).includes(marker), false);
    },
  );
});

test("the OpenAI adapter serializes the assistant tool_calls batch before tool results", async () => {
  let seenMessages: unknown[] = [];
  await withServer(
    (_req, res, raw) => {
      const body = JSON.parse(raw) as { messages: unknown[] };
      seenMessages = body.messages;
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("ok"));
      sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      res.end();
    },
    async (port) => {
      const toolMessages = [
        { role: "tool", content: "alpha\n", toolCallId: "runtime-1", providerToolCallId: "call_1" },
        { role: "tool", content: "beta\n", toolCallId: "runtime-2", providerToolCallId: "call_2" },
      ];
      const extendedRequest = {
        ...request(),
        messages: [
          { role: "user", content: "read both" },
          {
            role: "assistant",
            content: "Reading.",
            toolCalls: [
              { providerToolCallId: "call_1", toolName: "read", arguments: { path: "a.txt" } },
              { providerToolCallId: "call_2", toolName: "read", arguments: { path: "b.txt" } },
            ],
          },
          ...toolMessages,
        ],
      } as unknown as ProviderRequest;
      const frames: ProviderFrame[] = [];
      for await (const frame of providerFor(port).stream(extendedRequest, {
        signal: new AbortController().signal,
      })) {
        frames.push(frame);
      }
      assert.equal(frames.at(-1)?.type, "completed");
    },
  );
  assert.deepEqual(seenMessages[1], {
    role: "assistant",
    content: "Reading.",
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: "a.txt" }) },
      },
      {
        id: "call_2",
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: "b.txt" }) },
      },
    ],
  });
  assert.deepEqual(seenMessages[2], {
    role: "tool",
    content: "alpha\n",
    tool_call_id: "call_1",
  });
  assert.deepEqual(seenMessages[3], {
    role: "tool",
    content: "beta\n",
    tool_call_id: "call_2",
  });
});
