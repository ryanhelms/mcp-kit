/* The schema boundary.
 *
 * A view's input and output schemas may be zod 4 (a schema or a raw shape) or
 * plain JSON Schema. JSON Schema is what lets a server still on zod 3 adopt
 * views without moving zod: it converts its own schemas to JSON Schema and
 * hands those over, and the kit never sees a zod 3 object.
 *
 * Everything is imported from "zod/v4", which zod 4 and zod 3.25+ both
 * provide, so the kit runs against whichever of the two the server installed.
 *
 * The MCP SDK registers tools from zod only. A JSON Schema reaches it as a
 * permissive zod object carrying the JSON Schema as metadata: zod's
 * toJSONSchema copies metadata onto its output, so tools/list shows exactly
 * the schema the server declared, and the kit validates the real schema
 * itself with the SDK's own JSON Schema validator (ajv).
 */
import * as z from "zod/v4";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

/** A JSON Schema object. Tool schemas must have `type: "object"` at the top. */
export type JsonSchemaObject = { [key: string]: unknown };

/** What a view or app tool may declare as a schema. */
export type ViewSchema = JsonSchemaObject | z.ZodType | z.ZodRawShape;

export type SchemaCheck = { ok: true; value: unknown } | { ok: false; message: string };

export interface NormalisedSchema {
  kind: "zod" | "json";
  /** Draft-07 JSON Schema, without `$schema`: what tools/list shows and lint reads. */
  json: JsonSchemaObject;
  /** What the kit hands the SDK's registerTool. */
  sdk: z.ZodType | z.ZodRawShape;
  /** Validates (and for zod, parses) a value. */
  validate(value: unknown): SchemaCheck;
}

const ajv = new AjvJsonSchemaValidator();

function isZod4(value: unknown): value is z.ZodType {
  return typeof value === "object" && value !== null && "_zod" in value;
}

function isZod3(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "_def" in value &&
    !("_zod" in value) &&
    typeof (value as { parse?: unknown }).parse === "function"
  );
}

function isRawShape(value: object): value is z.ZodRawShape {
  const values = Object.values(value);
  return values.length > 0 && values.every(isZod4);
}

function zod3Refusal(label: string): Error {
  return new Error(
    `${label}: a zod 3 schema was passed. The kit takes zod 4 (or zod 3.25's "zod/v4") or ` +
      "plain JSON Schema; on zod 3, convert with zod-to-json-schema and pass the JSON Schema.",
  );
}

function withoutDialect(json: JsonSchemaObject): JsonSchemaObject {
  const { $schema: _dialect, ...rest } = json;
  return rest;
}

function zodToJson(schema: z.ZodType, io: "input" | "output"): JsonSchemaObject {
  return withoutDialect(z.toJSONSchema(schema, { target: "draft-7", io }) as JsonSchemaObject);
}

function zodCheck(schema: z.ZodType): (value: unknown) => SchemaCheck {
  return (value) => {
    const parsed = schema.safeParse(value);
    if (parsed.success) return { ok: true, value: parsed.data };
    const first = parsed.error.issues[0];
    const where = first?.path.length ? first.path.join(".") : "(root)";
    return { ok: false, message: `${where}: ${first?.message ?? "invalid"}` };
  };
}

function jsonCheck(json: JsonSchemaObject, label: string): (value: unknown) => SchemaCheck {
  let check: ReturnType<AjvJsonSchemaValidator["getValidator"]>;
  try {
    check = ajv.getValidator(json);
  } catch (err) {
    throw new Error(
      `${label}: the JSON Schema does not compile (${err instanceof Error ? err.message : String(err)}).`,
      { cause: err },
    );
  }
  return (value) => {
    const result = check(value);
    return result.valid
      ? { ok: true, value }
      : { ok: false, message: result.errorMessage ?? "does not match the schema" };
  };
}

/**
 * The permissive zod object the SDK registers for a JSON Schema. It accepts
 * anything (the kit validates against the JSON Schema itself) and lists as the
 * JSON Schema, because zod copies `.meta()` onto toJSONSchema's output.
 */
function shim(json: JsonSchemaObject): z.ZodType {
  return z.looseObject({}).meta({ ...json });
}

function classify(
  schema: ViewSchema,
  label: string,
): { zod: z.ZodType; raw?: z.ZodRawShape } | { json: JsonSchemaObject } {
  if (isZod3(schema)) throw zod3Refusal(label);
  if (isZod4(schema)) return { zod: schema };
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw new Error(`${label}: a schema must be a zod 4 schema, a zod raw shape or a JSON Schema.`);
  }
  if (isRawShape(schema)) return { zod: z.object(schema), raw: schema };
  if (Object.values(schema).some(isZod3)) throw zod3Refusal(label);
  return { json: withoutDialect(schema as JsonSchemaObject) };
}

/** An input schema. Omitted means no parameters. zod stays zod, so the SDK applies defaults. */
export function normaliseInput(schema: ViewSchema | undefined, label: string): NormalisedSchema {
  if (schema === undefined || (typeof schema === "object" && Object.keys(schema).length === 0)) {
    const empty = z.object({});
    return { kind: "zod", json: zodToJson(empty, "input"), sdk: {}, validate: zodCheck(empty) };
  }
  const c = classify(schema, label);
  if ("zod" in c) {
    return {
      kind: "zod",
      json: zodToJson(c.zod, "input"),
      sdk: c.raw ?? c.zod,
      validate: zodCheck(c.zod),
    };
  }
  return { kind: "json", json: c.json, sdk: shim(c.json), validate: jsonCheck(c.json, label) };
}

/**
 * An output schema. The SDK always receives the permissive shim, so the kit
 * alone decides what a mismatch does (fail in tests and development, warn in
 * production) and the model's summary is never lost to the SDK's own check.
 */
export function normaliseOutput(schema: ViewSchema, label: string): NormalisedSchema {
  const c = classify(schema, label);
  if ("zod" in c) {
    const json = zodToJson(c.zod, "output");
    return { kind: "zod", json, sdk: shim(json), validate: zodCheck(c.zod) };
  }
  return { kind: "json", json: c.json, sdk: shim(c.json), validate: jsonCheck(c.json, label) };
}

/** Validates a value against a JSON Schema (for listings, where only JSON exists). */
export function validateJson(json: JsonSchemaObject, value: unknown): SchemaCheck {
  return jsonCheck(withoutDialect(json), "outputSchema")(value);
}
