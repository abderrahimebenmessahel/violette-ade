import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newUuid, type StoredProposal, type ToolFinishedPayload, type ToolStartedPayload } from "@violette/contracts";
import {
  ExecutionGateway,
  FileBlobStore,
  buildProposalCore,
  computeProposalHash,
  normalizeArguments,
  type ToolEventScope,
  type ToolExecutionHost,
} from "@violette/execution";

export interface ReviewWorkspace {
  root: string;
  projectRoot: string;
  blobDir: string;
  cleanup(): Promise<void>;
}

export async function makeWorkspace(): Promise<ReviewWorkspace> {
  const root = await mkdtemp(join(tmpdir(), "violette-a4-review-"));
  const projectRoot = join(root, "project");
  await mkdir(projectRoot, { recursive: true });
  return {
    root,
    projectRoot,
    blobDir: join(projectRoot, ".violette", "blobs"),
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

export class MemoryHost implements ToolExecutionHost {
  readonly started: ToolStartedPayload[] = [];
  readonly finished: ToolFinishedPayload[] = [];

  async persistStarted(payload: ToolStartedPayload): Promise<void> {
    this.started.push(payload);
  }

  async persistFinished(payload: ToolFinishedPayload): Promise<void> {
    this.finished.push(payload);
  }
}

export interface MutationFixture {
  workspace: ReviewWorkspace;
  blobs: FileBlobStore;
  host: MemoryHost;
  gateway: ExecutionGateway;
  scope: ToolEventScope;
  cleanup(): Promise<void>;
}

export async function createMutationFixture(): Promise<MutationFixture> {
  const workspace = await makeWorkspace();
  const blobs = new FileBlobStore({ directory: workspace.blobDir });
  await blobs.init();
  const host = new MemoryHost();
  const scope: ToolEventScope = {
    commandId: newUuid(),
    projectId: "project-review",
    taskId: "task-review",
    runId: "run-review",
  };
  const gateway = new ExecutionGateway({
    projectRoot: workspace.projectRoot,
    blobs,
    host,
  });
  return {
    workspace,
    blobs,
    host,
    gateway,
    scope,
    cleanup: async () => workspace.cleanup(),
  };
}

export function makeProposal(input: {
  scope: ToolEventScope;
  toolName: "read" | "write" | "edit";
  args: unknown;
}): StoredProposal {
  const normalized = normalizeArguments(input.toolName, input.args);
  const core = buildProposalCore({ scope: input.scope, toolName: input.toolName, normalized });
  return {
    ...core,
    proposalHash: computeProposalHash(core),
    toolCallId: newUuid(),
    createdAt: "2026-12-14T00:00:00.000Z",
  };
}

export async function executeProposal(
  fixture: MutationFixture,
  proposal: StoredProposal,
  commandId = newUuid(),
): Promise<Awaited<ReturnType<ExecutionGateway["execute"]>>> {
  return fixture.gateway.execute({
    scope: { ...fixture.scope, commandId },
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: {
      toolCallId: proposal.toolCallId,
      proposalHash: proposal.proposalHash,
      approvalId: "review-approval",
      approvedBy: proposal.toolName === "read" ? "policy" : "user",
    },
  });
}

export async function writeProjectBytes(
  workspace: ReviewWorkspace,
  relativePath: string,
  bytes: Uint8Array,
): Promise<void> {
  await writeFile(join(workspace.projectRoot, relativePath), bytes);
}
