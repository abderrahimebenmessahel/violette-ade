import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  newUuid,
  type StoredProposal,
  type ToolFinishedPayload,
  type ToolName,
  type ToolStartedPayload,
} from "@violette/contracts";
import {
  ExecutionAudit,
  ExecutionGateway,
  FileBlobStore,
  buildProposalCore,
  computeProposalHash,
  fsyncFile,
  normalizeArguments,
  type ApprovalBinding,
  type ExecutionGatewayOptions,
  type ProtocolBoundary,
  type ProtocolHooks,
  type ToolEventScope,
  type ToolExecutionHost,
  type ToolExecutionOutcome,
} from "../../src/index.ts";

export interface Workspace {
  root: string;
  projectRoot: string;
  outsideRoot: string;
  blobDir: string;
  logPath: string;
  cleanup(): Promise<void>;
}

export async function makeWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), "violette-a4-"));
  const projectRoot = join(root, "project");
  const outsideRoot = join(root, "outside");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(outsideRoot, { recursive: true });
  return {
    root,
    projectRoot,
    outsideRoot,
    blobDir: join(projectRoot, ".violette", "blobs"),
    logPath: join(root, "tool-log.jsonl"),
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function writeProjectFile(
  workspace: Workspace,
  relativePath: string,
  content: string | Uint8Array,
): Promise<void> {
  const target = join(workspace.projectRoot, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

export async function readProjectFile(
  workspace: Workspace,
  relativePath: string,
): Promise<string | null> {
  try {
    return await readFile(join(workspace.projectRoot, relativePath), "utf8");
  } catch {
    return null;
  }
}

export async function readProjectBytes(
  workspace: Workspace,
  relativePath: string,
): Promise<Buffer | null> {
  try {
    return await readFile(join(workspace.projectRoot, relativePath));
  } catch {
    return null;
  }
}

export function makeScope(overrides: Partial<ToolEventScope> = {}): ToolEventScope {
  return {
    commandId: overrides.commandId ?? newUuid(),
    projectId: overrides.projectId ?? "project-a4",
    taskId: overrides.taskId ?? "task-a4",
    runId: overrides.runId ?? "run-a4",
  };
}

export function makeProposal(input: {
  scope: ToolEventScope;
  toolName: ToolName;
  args: unknown;
  toolCallId?: string;
}): StoredProposal {
  const normalized = normalizeArguments(input.toolName, input.args);
  const core = buildProposalCore({
    scope: input.scope,
    toolName: input.toolName,
    normalized,
  });
  const proposalHash = computeProposalHash(core);
  return {
    ...core,
    proposalHash,
    toolCallId: input.toolCallId ?? newUuid(),
    createdAt: "2026-12-14T00:00:00.000Z",
  };
}

export function approvalFor(
  proposal: StoredProposal,
  approvedBy: ApprovalBinding["approvedBy"],
): ApprovalBinding {
  return {
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    approvalId: `approval-${proposal.toolCallId}`,
    approvedBy,
  };
}

/**
 * Test host that appends to a real file and fsyncs it. This models the durable
 * boundary the runtime must supply; the execution package never appends Canon.
 */
export class TestHost implements ToolExecutionHost {
  readonly started: ToolStartedPayload[] = [];
  readonly finished: ToolFinishedPayload[] = [];
  readonly events: { type: "tool.started" | "tool.finished"; payload: ToolStartedPayload | ToolFinishedPayload }[] = [];

  constructor(private readonly logPath: string) {}

  async persistStarted(payload: ToolStartedPayload, scope: ToolEventScope): Promise<void> {
    await this.append({ type: "tool.started", payload, scope });
    this.started.push(payload);
    this.events.push({ type: "tool.started", payload });
  }

  async persistFinished(payload: ToolFinishedPayload, scope: ToolEventScope): Promise<void> {
    await this.append({ type: "tool.finished", payload, scope });
    this.finished.push(payload);
    this.events.push({ type: "tool.finished", payload });
  }

  async readLog(): Promise<
    { type: string; payload: ToolStartedPayload | ToolFinishedPayload; scope: ToolEventScope }[]
  > {
    let text: string;
    try {
      text = await readFile(this.logPath, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type: string; payload: ToolStartedPayload | ToolFinishedPayload; scope: ToolEventScope });
  }

  private async append(record: unknown): Promise<void> {
    await appendFile(this.logPath, `${JSON.stringify(record)}\n`);
    await fsyncFile(this.logPath);
  }
}

export class SimulatedCrash extends Error {
  readonly point: ProtocolBoundary;

  constructor(point: ProtocolBoundary) {
    super(`simulated process death at ${point}`);
    this.name = "SimulatedCrash";
    this.point = point;
  }
}

/** Hook that throws at exactly one boundary, modelling process death. */
export function crashAt(point: ProtocolBoundary): ProtocolHooks {
  return {
    atBoundary: (boundary) => {
      if (boundary === point) throw new SimulatedCrash(boundary);
    },
  };
}

/** Hook that runs an action, then continues (external race injection). */
export function boundaryAction(
  point: ProtocolBoundary,
  action: () => void | Promise<void>,
): ProtocolHooks {
  return {
    atBoundary: async (boundary) => {
      if (boundary === point) await action();
    },
  };
}

export interface Fixture {
  workspace: Workspace;
  scope: ToolEventScope;
  blobs: FileBlobStore;
  audit: ExecutionAudit;
  host: TestHost;
  gateway: ExecutionGateway;
  options: ExecutionGatewayOptions;
}

export async function createFixture(options: {
  workspace?: Workspace;
  hooks?: ProtocolHooks;
  audit?: ExecutionAudit;
  scope?: ToolEventScope;
} = {}): Promise<Fixture> {
  const workspace = options.workspace ?? (await makeWorkspace());
  const blobs = new FileBlobStore({ directory: workspace.blobDir, audit: options.audit });
  await blobs.init();
  const audit = options.audit ?? new ExecutionAudit();
  const host = new TestHost(workspace.logPath);
  const scope = options.scope ?? makeScope();
  const gatewayOptions: ExecutionGatewayOptions = {
    projectRoot: workspace.projectRoot,
    blobs,
    host,
    audit,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
  };
  const gateway = new ExecutionGateway(gatewayOptions);
  return { workspace, scope, blobs, audit, host, gateway, options: gatewayOptions };
}

export async function executeProposal(
  fixture: Fixture,
  proposal: StoredProposal,
  overrides: {
    approvedBy?: ApprovalBinding["approvedBy"];
    commandId?: string;
    scope?: ToolEventScope;
  } = {},
): Promise<ToolExecutionOutcome> {
  const scope = overrides.scope ?? fixture.scope;
  const commandId = overrides.commandId ?? newUuid();
  const approvedBy =
    overrides.approvedBy ?? (proposal.toolName === "read" ? "policy" : "user");
  const executionScope: ToolEventScope = { ...scope, commandId };
  return fixture.gateway.execute({
    scope: executionScope,
    toolCallId: proposal.toolCallId,
    proposalHash: proposal.proposalHash,
    proposal,
    approval: {
      ...approvalFor(proposal, approvedBy),
    },
  });
}

export function blobPath(workspace: Workspace, ref: string): string {
  return join(workspace.blobDir, ref);
}

export function resolveProjectPath(workspace: Workspace, relativePath: string): string {
  return resolve(workspace.projectRoot, relativePath);
}
