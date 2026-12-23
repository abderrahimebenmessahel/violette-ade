import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { EMPTY_CONTENT_HASH, RACE_DOCTRINE, sha256Hex } from "@violette/contracts";
import {
  BlobIntegrityError,
  ExecutionAudit,
  ExecutionGateway,
  FileBlobStore,
  tempNameFor,
} from "../src/index.ts";
import {
  TestHost,
  approvalFor,
  blobPath,
  createFixture,
  executeProposal,
  makeProposal,
  makeScope,
  makeWorkspace,
  readProjectBytes,
  readProjectFile,
  writeProjectFile,
} from "./helpers/fixture.ts";

test("mutation durability order: pre-image, started, temp fsync, revalidate, rename, dir sync, post verify, finished", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "old line\n");
  const baseHash = sha256Hex(Buffer.from("old line\n", "utf8"));

  const audit = new ExecutionAudit();
  const fixture = await createFixture({ workspace, audit });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "new line\n", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  assert.equal(await readProjectFile(workspace, "doc.txt"), "new line\n");

  const index = (op: string, occurrence = 0): number => {
    let seen = 0;
    for (let i = 0; i < audit.entries.length; i += 1) {
      if (audit.entries[i]?.op === op) {
        if (seen === occurrence) return i;
        seen += 1;
      }
    }
    return -1;
  };

  const preImageTempWrite = index("blob.write_temp", 0);
  const preImageFsync = index("blob.fsync_temp", 0);
  const preImageDirSync = index("blob.fsync_dir", 0);
  const startedRequested = index("tool.started.requested");
  const startedPersisted = index("tool.started.persisted");
  const tempWrite = index("temp.write");
  const tempFsync = index("temp.fsync");
  const revalidate = index("target.revalidate");
  const rename = index("target.rename");
  const dirSync = index("target.fsync_dir");
  const readBack = index("target.read_back");
  const finishedRequested = index("tool.finished.requested");
  const finishedPersisted = index("tool.finished.persisted");

  for (const [name, position] of Object.entries({
    preImageTempWrite,
    preImageFsync,
    preImageDirSync,
    startedRequested,
    startedPersisted,
    tempWrite,
    tempFsync,
    revalidate,
    rename,
    dirSync,
    readBack,
    finishedRequested,
    finishedPersisted,
  })) {
    assert.ok(position >= 0, `${name} must be recorded`);
  }

  assert.ok(preImageTempWrite < preImageFsync);
  assert.ok(preImageFsync < preImageDirSync);
  assert.ok(preImageDirSync < startedRequested, "pre-image is durable before tool.started");
  assert.ok(startedRequested < startedPersisted);
  assert.ok(startedPersisted < tempWrite, "tool.started is durable before any mutation attempt");
  assert.ok(tempWrite < tempFsync);
  assert.ok(tempFsync < revalidate, "revalidation happens after the temp file is fsynced");
  assert.ok(revalidate < rename, "rename happens after revalidation");
  assert.ok(rename < dirSync, "directory durability follows the rename");
  assert.ok(dirSync < readBack, "post-content verification follows directory durability");
  assert.ok(readBack < finishedRequested, "tool.finished follows verification");
  assert.ok(finishedRequested < finishedPersisted);

  const tempEntry = audit.entries[tempWrite];
  const renameEntry = audit.entries[rename];
  assert.ok(tempEntry !== undefined && renameEntry !== undefined);
  assert.equal(
    dirname(tempEntry.path),
    dirname(renameEntry.path),
    "temp file is in the target's own directory",
  );

  const started = fixture.host.started[0];
  assert.ok(started !== undefined);
  assert.equal(started.raceDoctrine, RACE_DOCTRINE);
  assert.equal(started.baseContentHash, baseHash);
  assert.equal(started.plannedPostContentHash, sha256Hex(Buffer.from("new line\n", "utf8")));
  assert.equal(started.preImageRef !== null, true);
  assert.equal(started.tempFileName, tempNameFor(proposal.toolCallId));

  const preImage = await readFile(blobPath(workspace, started.preImageRef as string));
  assert.equal(preImage.toString("utf8"), "old line\n");
  assert.equal(sha256Hex(preImage), baseHash);

  const finished = fixture.host.finished[0];
  assert.ok(finished !== undefined);
  assert.equal(finished.postContentHash, outcome.postContentHash);
  assert.equal(finished.verification, "content_hash");
  const dirSyncEntry = audit.entries[dirSync];
  assert.equal(finished.directorySync, dirSyncEntry?.detail);
  assert.equal(
    finished.directorySync,
    process.platform === "win32" ? "unsupported_platform" : "fsynced",
  );

  assert.ok(finished.patch !== null);
  const patchText = (await readFile(blobPath(workspace, finished.patch.hash))).toString("utf8");
  assert.match(patchText, /^-old line$/m);
  assert.match(patchText, /^\+new line$/m);
  assert.equal(finished.patch.addedLines, 1);
  assert.equal(finished.patch.removedLines, 1);

  // Temp is gone after a successful rename.
  const leftover = await readProjectBytes(
    workspace,
    join(dirname("doc.txt"), tempNameFor(proposal.toolCallId)),
  );
  assert.equal(leftover, null);

  // Canon-bound metadata carries no file content.
  const log = await fixture.host.readLog();
  const logText = JSON.stringify(log);
  assert.equal(logText.includes("old line"), false);
  assert.equal(logText.includes("new line"), false);
});

test("writing a new file uses the empty-content base and removes its temp", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "created.txt", content: "hello\n", baseContentHash: EMPTY_CONTENT_HASH },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  assert.equal(await readProjectFile(workspace, "created.txt"), "hello\n");
  assert.equal(outcome.postContentHash, sha256Hex(Buffer.from("hello\n", "utf8")));
  const started = fixture.host.started[0];
  assert.ok(started !== undefined && started.preImageRef !== null);
  const preImage = await readFile(blobPath(workspace, started.preImageRef));
  assert.equal(preImage.length, 0);
});

test("writing an empty file stores the empty post hash", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "empty.txt", "");
  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "empty.txt", content: "", baseContentHash: EMPTY_CONTENT_HASH },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.postContentHash, EMPTY_CONTENT_HASH);
  assert.equal(await readProjectFile(workspace, "empty.txt"), "");
});

test("edit replaces exactly one occurrence and preserves CRLF byte-for-byte", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const original = "a\r\nb\r\n";
  await writeProjectFile(workspace, "crlf.txt", original);
  const baseHash = sha256Hex(Buffer.from(original, "utf8"));
  const fixture = await createFixture({ workspace });

  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "edit",
    args: { path: "crlf.txt", oldText: "b", newText: "c", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "succeeded");
  const bytes = await readProjectBytes(workspace, "crlf.txt");
  assert.deepEqual(bytes, Buffer.from("a\r\nc\r\n", "utf8"));
});

test("edit refuses zero or multiple occurrences without touching the file", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "twice.txt", "x x\n");
  const baseHash = sha256Hex(Buffer.from("x x\n", "utf8"));
  const fixture = await createFixture({ workspace });

  const zero = makeProposal({
    scope: fixture.scope,
    toolName: "edit",
    args: { path: "twice.txt", oldText: "absent", newText: "y", baseContentHash: baseHash },
  });
  const zeroOutcome = await executeProposal(fixture, zero);
  assert.equal(zeroOutcome.status, "failed");
  assert.equal(zeroOutcome.error?.code, "INVALID_PARAMS");
  assert.equal(fixture.host.started.length, 0);

  const twice = makeProposal({
    scope: fixture.scope,
    toolName: "edit",
    args: { path: "twice.txt", oldText: "x", newText: "y", baseContentHash: baseHash },
  });
  const twiceOutcome = await executeProposal(fixture, twice);
  assert.equal(twiceOutcome.status, "failed");
  assert.equal(twiceOutcome.error?.code, "INVALID_PARAMS");
  assert.equal(await readProjectFile(workspace, "twice.txt"), "x x\n");
});

test("edit refuses non-UTF-8 bytes rather than re-encoding them", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x61]);
  await writeProjectFile(workspace, "binary.dat", binary);
  const baseHash = sha256Hex(binary);
  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "edit",
    args: { path: "binary.dat", oldText: "a", newText: "b", baseContentHash: baseHash },
  });
  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "INVALID_PARAMS");
  assert.deepEqual(await readProjectBytes(workspace, "binary.dat"), binary);
});

test("a patch-blob failure does not turn a verified mutation into outcome_unknown", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const audit = new ExecutionAudit();
  const realStore = new FileBlobStore({ directory: workspace.blobDir });
  await realStore.init();
  let puts = 0;
  const flakyStore = {
    put: async (bytes: Uint8Array) => {
      puts += 1;
      if (puts === 2) throw new Error("patch store unavailable");
      return realStore.put(bytes);
    },
    get: (ref: string) => realStore.get(ref),
    has: (ref: string) => realStore.has(ref),
  };
  const host = new TestHost(workspace.logPath);
  const gateway = new ExecutionGateway({
    projectRoot: workspace.projectRoot,
    blobs: flakyStore,
    host,
    audit,
  });
  const scope = makeScope();
  const proposal = makeProposal({
    scope,
    toolName: "write",
    args: { path: "doc.txt", content: "next\n", baseContentHash: baseHash },
  });
  const outcome = await gateway.execute({
    scope: { ...scope, commandId: "cmd-patch-fail" },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: approvalFor(proposal, "user"),
  });

  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.patch, null);
  assert.equal(outcome.sideEffectPossible, false);
  assert.equal(await readProjectFile(workspace, "doc.txt"), "next\n");
  const finished = host.finished[0];
  assert.ok(finished !== undefined);
  assert.equal(finished.patch, null);
  assert.ok(audit.indexOf("patch.persist_failed") >= 0);
});

test("a pre-existing temp path is not followed or overwritten", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  await writeProjectFile(workspace, "doc.txt", "base\n");
  const baseHash = sha256Hex(Buffer.from("base\n", "utf8"));

  const fixture = await createFixture({ workspace });
  const proposal = makeProposal({
    scope: fixture.scope,
    toolName: "write",
    args: { path: "doc.txt", content: "next\n", baseContentHash: baseHash },
  });
  const tempPath = join(workspace.projectRoot, tempNameFor(proposal.toolCallId));
  await writeFile(tempPath, "sentinel");

  const outcome = await executeProposal(fixture, proposal);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "INTERNAL_ERROR");
  assert.equal(outcome.sideEffectPossible, false);
  assert.equal(await readProjectFile(workspace, "doc.txt"), "base\n");
  assert.equal(await readFile(tempPath, "utf8"), "sentinel");
});

test("blob store returns exact bytes and refuses a corrupted blob", async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => workspace.cleanup());
  const store = new FileBlobStore({ directory: workspace.blobDir });
  await store.init();
  const put = await store.put(Buffer.from("exact bytes\n", "utf8"));
  assert.equal(put.ref, sha256Hex(Buffer.from("exact bytes\n", "utf8")));
  assert.ok(await store.has(put.ref));
  assert.equal((await store.get(put.ref)).toString("utf8"), "exact bytes\n");

  await writeFile(blobPath(workspace, put.ref), "tampered");
  await assert.rejects(
    store.get(put.ref),
    (error: unknown) => error instanceof BlobIntegrityError,
  );
  assert.equal(await store.has(put.ref), false);
});
