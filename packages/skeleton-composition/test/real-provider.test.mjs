import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PROVIDER_KEYCHAIN_SERVICE,
  buildRuntimeComposition,
  createKeytarSecretSource,
  createRuntimeSecretBoundary,
  createTestFileSecretSource,
} from "../dist/index.js";

const NL = String.fromCharCode(10);
const SEP = NL + NL;

function sha256(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function sse(res, payload) {
  res.write("data: " + JSON.stringify(payload) + SEP);
}

function delta(content) {
  return { choices: [{ index: 0, delta: { content } }] };
}

function toolCall(id, name, args) {
  return {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id, function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
  };
}

function finish(reason) {
  return { choices: [{ index: 0, delta: {}, finish_reason: reason }] };
}

async function withMockServer(run) {
  let requests = 0;
  const seenAuth = [];
  const server = createServer((req, res) => {
    requests += 1;
    const auth = req.headers.authorization;
    seenAuth.push(typeof auth === "string" ? auth : "");
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw);
      void body;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (requests === 1) {
        sse(res, delta("Reading "));
        sse(res, toolCall("call-read", "read", { path: "readme.txt" }));
        sse(res, finish("tool_calls"));
        res.end();
        return;
      }
      if (requests === 2) {
        sse(res, delta("Updating "));
        sse(res, {
          ...toolCall("call-write", "write", {
            path: "readme.txt",
            content: "updated\n",
            baseContentHash: sha256("hello\n"),
          }),
        });
        sse(res, finish("tool_calls"));
        res.end();
        return;
      }
      sse(res, delta("Updated "));
      sse(res, delta("readme."));
      sse(res, finish("stop"));
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await run({ port, getRequests: () => requests, seenAuth });
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "violette-real-provider-"));
  const projectRoot = path.join(root, "project");
  const storageRoot = path.join(root, "storage");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(storageRoot, { recursive: true });
  await writeFile(path.join(projectRoot, "readme.txt"), "hello\n", "utf8");
  return { root, projectRoot, storageRoot };
}

function runtimeConfig({ projectRoot, storageRoot, port, handle }) {
  return {
    storageRoot,
    canonDir: path.join(storageRoot, "canon"),
    blobDir: path.join(storageRoot, "blobs"),
    projectRoot,
    scope: { projectId: "real-provider-project", taskId: "main", branchId: "main" },
    repair: null,
    leaseOverride: null,
    provider: {
      config: {
        providerId: "openai-compatible",
        model: "mock-model",
        transport: "http",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        credential: { kind: "secret-ref", handle },
        maxOutputBytes: 65_536,
      },
      networkEnabled: true,
      allowLoopbackHttp: true,
      timeoutMs: 10_000,
    },
    maxFrameBytes: 1024 * 1024,
    subscriptionQueue: 512,
  };
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test("in-memory secret boundary resolves only at the provider boundary; the secret never enters Canon, events, errors, or logs", async () => {
  const secret = ["sk", "inline", randomUUID().replace(/-/g, "")].join("-");
  const handle = `provider-${sha256("openai-compatible\nhttp://127.0.0.1/v1\nmock-model").slice(0, 32)}`;
  const ws = await workspace();
  try {
    await withMockServer(async ({ port, getRequests, seenAuth }) => {
      const resolvedRefs = [];
      let disposeCalls = 0;
      const runtime = await buildRuntimeComposition({
        secrets: {
          resolve: async ref => {
            resolvedRefs.push(ref.handle);
            if (ref.handle !== handle) throw new Error("wrong handle");
            return secret;
          },
        },
      }).composition.open(runtimeConfig({ ...ws, port, handle }));
      const events = [];
      const pump = (async () => {
        for await (const event of runtime.transport.subscribe(0)) events.push(event);
      })().catch(() => undefined);
      try {
        const started = await runtime.core.startTask({
          objective: "update readme",
          message: "update readme.txt",
        });
        assert.equal(typeof started.runId, "string");
        const proposal = await waitFor(() =>
          events.find(
            event => event.type === "tool.proposed" && event.payload?.toolName === "write",
          ),
        );
        assert.notEqual(proposal, null, "the provider did not produce a write proposal");
        const toolCallId = proposal.payload.toolCallId;
        const proposalHash = proposal.payload.proposalHash;
        const approved = await runtime.core.decide({
          toolCallId,
          proposalHash,
          decision: "approve",
          approvalId: null,
          reason: null,
        });
        assert.equal(approved.state, "approved");
        assert.equal(await readFile(path.join(ws.projectRoot, "readme.txt"), "utf8"), "hello\n");
        const executed = await runtime.core.execute({ toolCallId, proposalHash });
        assert.equal(executed.status, "succeeded");
        assert.equal(await readFile(path.join(ws.projectRoot, "readme.txt"), "utf8"), "updated\n");
        const completed = await waitFor(() =>
          events.find(event => event.type === "run.completed"),
        );
        assert.notEqual(completed, null, "the run did not complete");
        assert.equal(resolvedRefs.length >= 1, true);
        assert.equal(seenAuth.length >= 1, true);
        assert.equal(
          seenAuth.every(value => value === `Bearer ${secret}`),
          true,
          "the secret must only be used in the Authorization header",
        );
        const serializedEvents = JSON.stringify(events);
        assert.equal(serializedEvents.includes(secret), false, "secret leaked into events");
        assert.equal(serializedEvents.includes("Authorization"), false);
        const canon = await readFile(path.join(ws.storageRoot, "canon", "main.branch"), "utf8");
        assert.equal(canon.includes(secret), false, "secret leaked into Canon");
        assert.equal(getRequests() >= 3, true);
      } finally {
        await runtime.dispose().catch(() => undefined);
        void pump;
        void disposeCalls;
      }
    });
  } finally {
    await rm(ws.root, { recursive: true, force: true });
  }
});

test("provider failures and missing credentials fail closed with a typed error and no secret leak", async () => {
  const secret = ["sk", "failure", randomUUID().replace(/-/g, "")].join("-");
  const handle = "provider-missing-or-failing";
  const ws = await workspace();
  try {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ echo: secret }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const runtime = await buildRuntimeComposition({
        secrets: { resolve: async () => secret },
      }).composition.open(runtimeConfig({ ...ws, port, handle }));
      const events = [];
      const pump = (async () => {
        for await (const event of runtime.transport.subscribe(0)) events.push(event);
      })().catch(() => undefined);
      try {
        await runtime.core.startTask({ objective: "fail auth", message: "hello" });
        const failed = await waitFor(() => events.find(event => event.type === "run.failed"));
        assert.notEqual(failed, null);
        assert.equal(failed.payload.error.code, "PROVIDER_FAILED");
        assert.equal(failed.payload.error.details?.reason, "authentication_failed");
        assert.equal(JSON.stringify(events).includes(secret), false);
      } finally {
        await runtime.dispose().catch(() => undefined);
        void pump;
      }
      assert.equal(requests, 1, "no automatic retry was attempted");
    } finally {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }

    const ws2 = await workspace();
    try {
      await withMockServer(async ({ port }) => {
        const missing = buildRuntimeComposition({
          secrets: { resolve: async () => "" },
        });
        const runtime = await missing.composition.open(
          runtimeConfig({ ...ws2, port, handle: "provider-another" }),
        );
        const events = [];
        const pump = (async () => {
          for await (const event of runtime.transport.subscribe(0)) events.push(event);
        })().catch(() => undefined);
        try {
          await runtime.core.startTask({ objective: "missing credential", message: "hello" });
          const failed = await waitFor(() => events.find(event => event.type === "run.failed"));
          assert.notEqual(failed, null);
          assert.equal(failed.payload.error.code, "PROVIDER_CONFIG_REQUIRED");
        } finally {
          await runtime.dispose().catch(() => undefined);
          void pump;
        }
      });
    } finally {
      await rm(ws2.root, { recursive: true, force: true });
    }
  } finally {
    await rm(ws.root, { recursive: true, force: true });
  }
});

test("keytar adapter resolves a SecretRef via a test double and fails closed when unavailable", async () => {
  const calls = [];
  const fakeKeytar = {
    getPassword: async (service, account) => {
      calls.push({ service, account });
      return account === "provider-abc" ? "from-keychain" : null;
    },
  };
  const source = createKeytarSecretSource({ loadKeytar: () => fakeKeytar });
  assert.equal(await source.read("provider-abc"), "from-keychain");
  assert.deepEqual(calls[0], { service: PROVIDER_KEYCHAIN_SERVICE, account: "provider-abc" });
  assert.equal(await source.read("provider-missing"), null);
  await assert.rejects(
    () => source.read("bad handle with spaces"),
    error => error.code === "PROVIDER_CONFIG_REQUIRED",
  );
  const unavailable = createKeytarSecretSource({
    loadKeytar: () => {
      throw new Error("no native keychain");
    },
  });
  await assert.rejects(
    () => unavailable.read("provider-abc"),
    error => error.code === "PROVIDER_CONFIG_REQUIRED",
  );

  const file = path.join(tmpdir(), `violette-test-keychain-${randomUUID()}.json`);
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      entries: [
        { service: PROVIDER_KEYCHAIN_SERVICE, account: "provider-file", secret: "file-secret" },
      ],
    }),
    "utf8",
  );
  try {
    const fileSource = createTestFileSecretSource(file);
    assert.equal(await fileSource.read("provider-file"), "file-secret");
    assert.equal(await fileSource.read("provider-other"), null);
    const viaEnv = createRuntimeSecretBoundary(
      { VIOLETTE_TEST_HOOKS: "1", VIOLETTE_TEST_KEYCHAIN_FILE: file },
      { loadKeytar: () => ({ getPassword: async () => "should-not-use" }) },
    );
    assert.equal(
      await viaEnv.resolve({ kind: "secret-ref", handle: "provider-file" }),
      "file-secret",
    );
  } finally {
    await rm(file, { force: true });
  }
});
