/**
 * Tool input validation for the MCP adapter.
 *
 * The adapter defines explicit JSON Schemas for every tool (returned verbatim
 * by `tools/list`) and validates arguments against the same schema subset here.
 * Validation errors name only schema parameters, never caller-supplied values,
 * so no tool argument can be echoed into an error output or log.
 */

export type JsonSchema = Record<string, unknown>;

export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolValidationError";
  }
}

const MAX_KEY_LENGTH = 64;

function schemaTypes(schema: JsonSchema): string[] {
  const type = schema["type"];
  if (typeof type === "string") return [type];
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === "string");
  return [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateValue(path: string, schema: JsonSchema, value: unknown): unknown {
  const types = schemaTypes(schema);
  if (value === null) {
    if (types.includes("null") || schema["nullable"] === true) return null;
    throw new ToolValidationError(`Parameter '${path}' must be a valid value.`);
  }
  const nullable = schema["nullable"] === true;
  const effectiveTypes = nullable ? [...types, "null"] : types;
  if (effectiveTypes.length === 0) {
    throw new ToolValidationError(`Parameter '${path}' has an unsupported schema.`);
  }
  if (effectiveTypes.includes("string")) {
    if (typeof value !== "string") {
      throw new ToolValidationError(`Parameter '${path}' must be a string.`);
    }
    const minLength = schema["minLength"];
    const maxLength = schema["maxLength"];
    if (typeof minLength === "number" && value.length < minLength) {
      throw new ToolValidationError(`Parameter '${path}' must be a non-empty string.`);
    }
    if (typeof maxLength === "number" && value.length > maxLength) {
      throw new ToolValidationError(
        `Parameter '${path}' must be at most ${maxLength} characters.`,
      );
    }
    const enumValues = schema["enum"];
    if (Array.isArray(enumValues) && !enumValues.includes(value)) {
      const allowed = enumValues
        .filter((item): item is string => typeof item === "string")
        .join(", ");
      throw new ToolValidationError(`Parameter '${path}' must be one of: ${allowed}.`);
    }
    return value;
  }
  if (effectiveTypes.includes("integer")) {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new ToolValidationError(`Parameter '${path}' must be an integer.`);
    }
    const minimum = schema["minimum"];
    const maximum = schema["maximum"];
    if (typeof minimum === "number" && value < minimum) {
      throw new ToolValidationError(`Parameter '${path}' must be at least ${minimum}.`);
    }
    if (typeof maximum === "number" && value > maximum) {
      throw new ToolValidationError(`Parameter '${path}' must be at most ${maximum}.`);
    }
    return value;
  }
  if (effectiveTypes.includes("boolean")) {
    if (typeof value !== "boolean") {
      throw new ToolValidationError(`Parameter '${path}' must be a boolean.`);
    }
    return value;
  }
  if (effectiveTypes.includes("array")) {
    if (!Array.isArray(value)) {
      throw new ToolValidationError(`Parameter '${path}' must be an array.`);
    }
    const maxItems = schema["maxItems"];
    if (typeof maxItems === "number" && value.length > maxItems) {
      throw new ToolValidationError(
        `Parameter '${path}' must contain at most ${maxItems} items.`,
      );
    }
    const itemsSchema = isPlainObject(schema["items"]) ? schema["items"] : null;
    if (itemsSchema === null) {
      throw new ToolValidationError(`Parameter '${path}' has an unsupported items schema.`);
    }
    return value.map((item, index) =>
      validateValue(`${path}[${index}]`, itemsSchema, item),
    );
  }
  if (effectiveTypes.includes("object")) {
    return validateObject(path, schema, value);
  }
  throw new ToolValidationError(`Parameter '${path}' has an unsupported schema.`);
}

function validateObject(
  path: string,
  schema: JsonSchema,
  value: unknown,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ToolValidationError(
      path.length === 0
        ? "Tool arguments must be a JSON object."
        : `Parameter '${path}' must be an object.`,
    );
  }
  const propertiesRaw = schema["properties"];
  const properties = isPlainObject(propertiesRaw) ? propertiesRaw : {};
  const requiredRaw = schema["required"];
  const required = Array.isArray(requiredRaw)
    ? requiredRaw.filter((item): item is string => typeof item === "string")
    : [];
  const additionalProperties = schema["additionalProperties"];
  const result: Record<string, unknown> = {};
  if (additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(properties, key)) {
        throw new ToolValidationError(
          "Unknown argument: only documented parameters are accepted.",
        );
      }
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) {
      const label = path.length === 0 ? key : `${path}.${key}`;
      throw new ToolValidationError(`Parameter '${label}' is required.`);
    }
  }
  for (const [key, rawPropertySchema] of Object.entries(properties)) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
    if (!isPlainObject(rawPropertySchema)) continue;
    const label = path.length === 0 ? key : `${path}.${key}`;
    result[key] = validateValue(label, rawPropertySchema, value[key]);
  }
  return result;
}

/**
 * Validate tool arguments against the tool's object JSON Schema. Returns a
 * normalized shallow copy containing only declared, defined properties.
 */
export function validateToolArguments(
  schema: JsonSchema,
  args: unknown,
): Record<string, unknown> {
  const input = args === undefined || args === null ? {} : args;
  if (!isPlainObject(input)) {
    throw new ToolValidationError("Tool arguments must be a JSON object.");
  }
  for (const key of Object.keys(input)) {
    if (key.length > MAX_KEY_LENGTH) {
      throw new ToolValidationError("Unknown argument: parameter name is too long.");
    }
  }
  return validateObject("", schema, input);
}
