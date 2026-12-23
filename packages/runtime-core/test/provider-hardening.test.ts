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
  createOpenAICompatibleProvider,
  type FetchInitLike,
  type FetchLike,
  type HttpResponseLike,
} from "../src/index.ts";

const NL = String.fromCharCode(10);
const SEP = NL + NL;
const SECRET = ["sk", "hardening", "secret", "value"].join("-");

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
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  try {
    await run(address.port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function sse(res: ServerResponse, payload: unknown): void {
  res.write("data: " + JSON.stringify(payload) + SEP);
}

function delta(content: string): unknown {
  return { choices: [{ index: 0, delta: { content } }] };
}

function request(): ProviderRequest {
  return {
    requestId: "req-1",
    model: "mock-model",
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
  secret = SECRET,
) {
  return createOpenAICompatibleProvider(
    {
      providerId: "mock",
      model: "mock-model",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      credential: { kind: "secret-ref", handle: "provider-testhandle" },
      networkEnabled: true,
      allowLoopbackHttp: true,
      maxOutputBytes: 1024 * 1024,
      ...overrides,
    },
    {
      secrets: { resolve: async () => secret },
      fetch: fetchImpl,
    },
  );
}

async function collect(provider: ReturnType<typeof providerFor>, signal = new AbortController().signal) {
  const frames: ProviderFrame[] = [];
  for await (const frame of provider.stream(request(), { signal })) frames.push(frame);
  return frames;
}

async function failureOf(run: () => Promise<unknown>): Promise<{ code?: string; details?: Record<string, unknown>; serialized: string }> {
  try {
    await run();
    assert.fail("expected provider failure");
  } catch (error) {
    const record = error as { code?: string; details?: Record<string, unknown> };
    return {
      code: record.code,
      details: record.details,
      serialized: JSON.stringify(error),
    };
  }
}

test("timeout produces a typed failure without hanging and never includes the secret", async () => {
  await withServer(
    async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("first"));
      await new Promise(resolve => setTimeout(resolve, 500));
      sse(res, delta("late"));
      res.end();
    },
    async (port) => {
      const started = Date.now();
      const failure = await failureOf(() =>
        collect(providerFor(port, { timeoutMs: 120 })),
      );
      assert.equal(failure.code, "PROVIDER_FAILED");
      assert.equal(failure.details?.reason, "timeout");
      assert.equal(failure.serialized.includes(SECRET), false);
      assert.ok(Date.now() - started < 5000, "timeout must bound the request lifetime");
    },
  );
});

test("authentication failure and rate limiting become typed visible errors without echoing a body", async () => {
  for (const [status, reason] of [
    [401, "authentication_failed"],
    [403, "authentication_failed"],
    [429, "rate_limited"],
    [500, "provider_unavailable"],
  ] as const) {
    await withServer(
      (_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        // A response body may echo credentials; the provider must never read or
        // surface it.
        res.end(JSON.stringify({ error: `echo ${SECRET}` }));
      },
      async (port) => {
        const failure = await failureOf(() => collect(providerFor(port)));
        assert.equal(failure.code, "PROVIDER_FAILED");
        assert.equal(failure.details?.reason, reason);
        assert.equal(failure.details?.status, status);
        assert.equal(failure.serialized.includes(SECRET), false);
      },
    );
  }
});

test("redirects are never followed and credentials never reach the redirect target", async () => {
  let targetHits = 0;
  await withServer(
    (_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("redirected"));
      res.end();
    },
    async (targetPort) => {
      await withServer(
        (_req, res) => {
          res.writeHead(302, {
            location: `http://127.0.0.1:${targetPort}/v1/chat/completions`,
          });
          res.end();
        },
        async (redirectPort) => {
          const failure = await failureOf(() => collect(providerFor(redirectPort)));
          assert.equal(failure.code, "PROVIDER_FAILED");
          assert.equal(failure.details?.reason, "redirect_blocked");
          assert.equal(failure.details?.status, 302);
          assert.equal(targetHits, 0);
          assert.equal(failure.serialized.includes(SECRET), false);
        },
      );
    },
  );
});

test("a mid-stream disconnect produces a typed stream failure, never a completion", async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, delta("partial"));
      res.flushHeaders();
      setTimeout(() => {
        res.destroy();
        req.socket.destroy();
      }, 25);
    },
    async (port) => {
      const failure = await failureOf(() => collect(providerFor(port)));
      assert.equal(failure.code, "PROVIDER_FAILED");
      assert.equal(failure.details?.reason, "stream_disconnected");
      assert.equal(failure.serialized.includes(SECRET), false);
    },
  );
});

test("network loss produces a typed network_error failure", async () => {
  const closedPort = await new Promise<number>(resolve => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
  const failure = await failureOf(() => collect(providerFor(closedPort, { timeoutMs: 5000 })));
  assert.equal(failure.code, "PROVIDER_FAILED");
  assert.equal(
    failure.details?.reason,
    "network_error",
    `unexpected details: ${JSON.stringify(failure.details)}`,
  );
  assert.equal(failure.serialized.includes(SECRET), false);
});

test("cancellation aborts the actual HTTP request and yields no completion", async () => {
  let closed = false;
  let closeResolve!: () => void;
  const closePromise = new Promise<void>(resolve => {
    closeResolve = resolve;
  });
  await withServer(
    async (req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.on("close", () => {
        closed = true;
        closeResolve();
      });
      req.on("close", () => {
        closed = true;
        closeResolve();
      });
      sse(res, delta("first"));
      await new Promise(resolve => setTimeout(resolve, 200));
      if (!closed) {
        sse(res, delta("late"));
        res.end();
      }
    },
    async (port) => {
      const controller = new AbortController();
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
      await Promise.race([
        closePromise,
        new Promise(resolve => setTimeout(resolve, 2000)),
      ]);
      assert.equal(closed, true, "the HTTP request/response was not aborted");
    },
  );
});

test("invalid tool name is a typed error frame and malformed tool arguments never execute", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_bash",
                  function: { name: "bash", arguments: JSON.stringify({ command: "whoami" }) },
                },
              ],
            },
          },
        ],
      });
      sse(res, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      res.end();
    },
    async (port) => {
      const frames = await collect(providerFor(port));
      assert.equal(frames.length, 1);
      assert.equal(frames[0]?.type, "error");
      if (frames[0]?.type === "error") {
        assert.equal(frames[0].error.code, "TOOL_NOT_ALLOWED");
        assert.equal(JSON.stringify(frames[0].error).includes(SECRET), false);
      }
    },
  );
});
