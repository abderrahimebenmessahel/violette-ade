import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020Module from "ajv/dist/2020.js";

interface SchemaValidator {
  (data: unknown): boolean;
  errors?: unknown;
}

interface AjvInstance {
  addSchema(schema: object, key?: string): void;
  getSchema(key: string): SchemaValidator | undefined;
  compile(schema: object): SchemaValidator;
}

const Ajv2020 = Ajv2020Module as unknown as new (
  options?: Record<string, unknown>,
) => AjvInstance;

const schemaNames = ["common", "event", "errors", "command", "ports"] as const;
const schemasRoot = fileURLToPath(new URL("../../contracts/schemas/", import.meta.url));

export const ajv = new Ajv2020({ allErrors: true, strict: true });

for (const set of ["v2", "v2.1"] as const) {
  for (const name of schemaNames) {
    const file = `${schemasRoot}${set}/${name}.schema.json`;
    const schema = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    ajv.addSchema(schema, `${set}/${name}.schema.json`);
  }
}

function validator(key: string): SchemaValidator {
  const validate = ajv.getSchema(key);
  if (validate === undefined) throw new Error(`schema did not compile: ${key}`);
  return validate;
}

export const validate = {
  v2Event: validator("v2/event.schema.json"),
  v2Command: validator("v2/command.schema.json"),
  v2Errors: validator("v2/errors.schema.json"),
  v2Ports: validator("v2/ports.schema.json"),
  v2Common: validator("v2/common.schema.json"),
  v21Event: validator("v2.1/event.schema.json"),
  v21Command: validator("v2.1/command.schema.json"),
  v21Errors: validator("v2.1/errors.schema.json"),
  v21Ports: validator("v2.1/ports.schema.json"),
  v21Common: validator("v2.1/common.schema.json"),
  v2StreamFrame: ajv.compile({ $ref: "v2/common.schema.json#/$defs/streamFrame" }),
  v21StreamFrame: ajv.compile({ $ref: "v2.1/common.schema.json#/$defs/streamFrame" }),
  v2ProposalCore: ajv.compile({ $ref: "v2/ports.schema.json#/$defs/proposalCore" }),
  v21ProposalCore: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/proposalCore" }),
  v21StoredProposal: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/storedProposal" }),
  v21CompileResult: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/compileResult" }),
  v21CanonSnapshot: ajv.compile({ $ref: "v2.1/ports.schema.json#/$defs/canonSnapshot" }),
  v21CanonRow: ajv.compile({ $ref: "v2.1/errors.schema.json#/$defs/canonRow" }),
  v21CommandArgs: ajv.compile({ $ref: "v2.1/common.schema.json#/$defs/commandToolArguments" }),
};

export const FIXTURE = {
  uuid: "10101010-1010-4010-8010-101010101010",
  commandId: "20202020-2020-4020-8020-202020202020",
  eventId: "30303030-3030-4030-8030-303030303030",
  streamId: "40404040-4040-4040-8040-404040404040",
  runId: "run-1",
  hash: "a".repeat(64),
  timestamp: "2026-12-24T00:00:00.000Z",
} as const;

export function eventDoc(
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: "2.1.0",
    eventId: FIXTURE.eventId,
    commandId: FIXTURE.commandId,
    seq: 0,
    projectId: "project-1",
    taskId: "task-1",
    runId: FIXTURE.runId,
    causationId: null,
    correlationId: null,
    timestamp: FIXTURE.timestamp,
    type,
    canonRef: { branchId: "main", rowIndex: 0 },
    payload,
    ...extra,
  };
}

export function commandDoc(
  schemaVersion: string,
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion,
    commandId: FIXTURE.commandId,
    eventId: null,
    seq: null,
    projectId: "project-1",
    taskId: "task-1",
    runId: FIXTURE.runId,
    causationId: null,
    correlationId: null,
    timestamp: FIXTURE.timestamp,
    type,
    canonRef: null,
    payload,
    ...extra,
  };
}

export function streamFrameDoc(
  schemaVersion: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    schemaVersion,
    frameId: FIXTURE.eventId,
    streamId: FIXTURE.streamId,
    frameSeq: 0,
    projectId: "project-1",
    taskId: "task-1",
    runId: FIXTURE.runId,
    timestamp: FIXTURE.timestamp,
    type: "tool.progress",
    durable: false,
    payload,
  };
}
