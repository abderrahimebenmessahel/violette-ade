/**
 * Real child-process crash helper.
 *
 * Performs an actual mutation through the execution package with a real durable
 * host log, then hard-kills its own process at a named boundary. The parent test
 * inspects the filesystem and reconstructs evidence, exactly as restart
 * reconciliation would.
 *
 * Usage: node crash-worker.js '<json arguments>'
 */
import { appendFile } from "node:fs/promises";
import {
  ExecutionGateway,
  FileBlobStore,
  buildProposalCore,
  computeProposalHash,
  fsyncFile,
  normalizeArguments,
  type ProtocolBoundary,
  type ToolEventScope,
  type ToolExecutionHost,
} from "../../src/index.ts";

interface WorkerArguments {
  projectRoot: string;
  blobDir: string;
  logPath: string;
  scope: ToolEventScope;
  proposal: {
    toolCallId: string;
    toolName: "write";
    args: { path: string; content: string; baseContentHash: string };
  };
  crashBoundary: ProtocolBoundary;
}

const raw = process.argv[2];
if (typeof raw !== "string") {
  process.stderr.write("missing worker arguments\n");
  process.exit(2);
}
const input = JSON.parse(raw) as WorkerArguments;

function hardKill(): never {
  try {
    process.kill(process.pid, "SIGKILL");
  } finally {
    process.exit(97);
  }
}

class DurableHost implements ToolExecutionHost {
  constructor(private readonly logPath: string) {}

  async persistStarted(payload: unknown, scope: ToolEventScope): Promise<void> {
    await this.append({ type: "tool.started", payload, scope });
  }

  async persistFinished(payload: unknown, scope: ToolEventScope): Promise<void> {
    await this.append({ type: "tool.finished", payload, scope });
  }

  private async append(record: unknown): Promise<void> {
    await appendFile(this.logPath, `${JSON.stringify(record)}\n`);
    await fsyncFile(this.logPath);
  }
}

const normalized = normalizeArguments(input.proposal.toolName, input.proposal.args);
const core = buildProposalCore({
  scope: input.scope,
  toolName: input.proposal.toolName,
  normalized,
});
const proposal = {
  ...core,
  proposalHash: computeProposalHash(core),
  toolCallId: input.proposal.toolCallId,
  createdAt: "2026-12-14T00:00:00.000Z",
};

const blobs = new FileBlobStore({ directory: input.blobDir });
await blobs.init();

const gateway = new ExecutionGateway({
  projectRoot: input.projectRoot,
  blobs,
  host: new DurableHost(input.logPath),
  hooks: {
    atBoundary: (boundary) => {
      if (boundary === input.crashBoundary) hardKill();
    },
  },
});

await gateway.execute({
  scope: input.scope,
  toolCallId: proposal.toolCallId,
  proposalHash: proposal.proposalHash,
  proposal,
  approval: {
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    approvalId: "approval-child",
    approvedBy: "user",
  },
});
