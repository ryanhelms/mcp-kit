/** Portable contracts. Declarations describe data, never grant permission. */
import { z } from "zod";
import { abortable } from "../util/cancellation.js";
import type { TokenSource } from "../auth/tokenSource.js";

const name = z.string().regex(/^[a-z][a-z0-9._-]{0,95}$/);
const opaqueId = z.string().min(1).max(512);
const names = z
  .array(name)
  .max(64)
  .refine((xs) => new Set(xs).size === xs.length);

export const ResourceIdentitySchema = z.strictObject({
  provider: name,
  environment: name,
  type: name,
  id: opaqueId,
  // Ordered ancestry preserves company/project namespaces without vendor knowledge.
  ancestors: z.array(z.strictObject({ type: name, id: opaqueId })).max(16),
});
export const AccessPathSchema = z.strictObject({
  connectionId: opaqueId,
  authorizationRevision: opaqueId,
});
export const ExecutionMetadataSchema = z.strictObject({
  version: z.literal(1),
  requestId: opaqueId,
  provider: name,
  environment: name,
  accessPath: AccessPathSchema,
});
export type ResourceIdentity = z.infer<typeof ResourceIdentitySchema>;
export type AccessPath = z.infer<typeof AccessPathSchema>;
export type ExecutionMetadata = z.infer<typeof ExecutionMetadataSchema>;

/** A single request owns one authorization. Secret material is held in private
 * slots and explicit JSON serialization returns validated metadata only. This
 * does not validate platform ownership or replace the transport's auth check. */
export class ConnectionExecutionContext {
  readonly #authorization: TokenSource;
  readonly #metadata: ExecutionMetadata;
  readonly signal: AbortSignal;

  constructor(metadata: unknown, authorization: TokenSource, signal: AbortSignal) {
    this.#metadata = ExecutionMetadataSchema.parse(metadata);
    this.#authorization = authorization;
    this.signal = signal;
    Object.freeze(this);
  }

  async getAccessToken(): Promise<string> {
    this.signal.throwIfAborted();
    const token = await abortable(this.#authorization.getAccessToken(), this.signal);
    this.signal.throwIfAborted();
    return token;
  }

  toJSON(): ExecutionMetadata {
    return ExecutionMetadataSchema.parse(this.#metadata);
  }
}

export const ConnectorErrorCodeSchema = z.enum([
  "not-connected",
  "reconnect-required",
  "forbidden",
  "not-found",
  "rate-limited",
  "budget-exhausted",
  "unavailable",
  "timeout",
  "cancelled",
  "invalid-request",
]);
export const ConnectorErrorSchema = z.strictObject({
  code: ConnectorErrorCodeSchema,
  // No vendor body, token or caller-supplied message belongs in this wire contract.
  retryAfterMs: z.number().int().nonnegative().max(86_400_000).optional(),
});
export type ConnectorError = z.infer<typeof ConnectorErrorSchema>;

const counts = {
  returned: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().optional(),
};
export const CompletenessSchema = z
  .discriminatedUnion("state", [
    z.strictObject({ state: z.literal("complete"), ...counts }),
    z.strictObject({
      state: z.enum(["partial", "truncated"]),
      ...counts,
      reason: z.enum([
        "pagination",
        "budget",
        "timeout",
        "unavailable",
        "forbidden",
        "cancelled",
        "upstream-truncation",
      ]),
      nextCursor: opaqueId.optional(),
    }),
  ])
  .refine((value) => value.total === undefined || value.total >= value.returned);
export const SourceMetadataSchema = z.strictObject({
  version: z.literal(1),
  resource: ResourceIdentitySchema,
  accessPath: AccessPathSchema,
  representationVersion: name,
  completeness: CompletenessSchema,
});
export type SourceMetadata = z.infer<typeof SourceMetadataSchema>;

const scalarType = z.enum(["string", "number", "boolean"]);
// Vendor parameter names can be camelCase or bracket notation. Do not reuse
// the kit's lower-case identifier convention for vendor-owned query schemas.
const parameterName = z
  .string()
  .min(1)
  .max(128)
  .refine((key) => [...key].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127))
  .refine((key) => !["__proto__", "constructor", "prototype"].includes(key));
type ScalarType = z.infer<typeof scalarType>;
export type ParameterRule = { required: boolean; nullable: boolean } & (
  | { type: ScalarType }
  | { type: "array"; items: ScalarType | ParameterRule; order: "ordered" | "set" }
  | { type: "object"; properties: ParameterRules }
);
export type ParameterRules = Record<string, ParameterRule>;

// Build a finite schema rather than unbounded lazy recursion. One child schema
// is reused at each level; the declaration permits eight nested containers.
function parameterRule(depth: number): z.ZodType<ParameterRule> {
  const base = { required: z.boolean(), nullable: z.boolean() };
  const scalar = z.strictObject({ type: scalarType, ...base });
  if (depth === 0) return scalar;
  const child = parameterRule(depth - 1);
  return z.union([
    scalar,
    z.strictObject({
      type: z.literal("array"),
      items: z.union([scalarType, child]),
      order: z.enum(["ordered", "set"]),
      ...base,
    }),
    z.strictObject({
      type: z.literal("object"),
      properties: z.record(parameterName, child).refine((rules) => Object.keys(rules).length <= 64),
      ...base,
    }),
  ]);
}
export const ParameterRuleSchema = parameterRule(8);
export const ParameterSchema = z
  .record(parameterName, ParameterRuleSchema)
  .refine((rules) => Object.keys(rules).length <= 64);
export const CacheabilitySchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("no-store") }),
  z.strictObject({
    mode: z.literal("cacheable"),
    audiences: z
      .array(z.enum(["private", "authorized-shared"]))
      .min(1)
      .max(2)
      .refine((xs) => new Set(xs).size === xs.length),
    resourceScopes: names,
    // The host must resolve these dimensions and prove equivalence before reuse.
    identityVaryingFields: names,
    invalidationTags: names,
  }),
]);
export const OperationContractSchema = z
  .strictObject({
    version: z.literal(1),
    operation: name,
    kind: z.enum(["read", "write"]),
    representationVersion: name,
    parameters: ParameterSchema,
    cache: CacheabilitySchema,
  })
  .refine((value) => value.kind !== "write" || value.cache.mode === "no-store", {
    message: "Writes must declare no-store",
  });
export type OperationContract = z.infer<typeof OperationContractSchema>;

/** Canonicalize declared nested parameters without erasing meaning. The host
 * still partitions/hashes the result; this string can contain sensitive filters. */
export function canonicalParameters(rulesInput: ParameterRules, input: unknown): string {
  const rules = ParameterSchema.parse(rulesInput);
  let nodes = 0;
  let textSize = 0;
  type Json = null | string | number | boolean | Json[] | { [key: string]: Json };
  const consume = () => {
    if (++nodes > 10_000) throw new Error("Parameter node budget exceeded");
  };
  const read = (value: unknown, rule: ParameterRule): Json => {
    consume();
    if (value === null && rule.nullable) return null;
    if (rule.type === "object") return object(value, rule.properties);
    if (rule.type === "array") {
      if (!Array.isArray(value) || value.length > 1000) throw new Error("Invalid array parameter");
      if (
        Reflect.ownKeys(value).some(
          (key) =>
            key !== "length" &&
            (typeof key !== "string" ||
              !/^(0|[1-9][0-9]*)$/.test(key) ||
              Number(key) >= value.length),
        )
      ) {
        throw new Error("Unknown array property");
      }
      const item: ParameterRule =
        typeof rule.items === "string"
          ? { type: rule.items, required: true, nullable: false }
          : rule.items;
      const values = Array.from({ length: value.length }, (_, index) => {
        const entry = Object.getOwnPropertyDescriptor(value, String(index));
        if (!entry || !Object.hasOwn(entry, "value")) throw new Error("Invalid array entry");
        return read(entry.value, item);
      });
      // Compare canonical JSON, not object reference or locale collation.
      return rule.order === "set"
        ? [...new Set(values.map((entry) => JSON.stringify(entry)))]
            .sort()
            .map((entry) => JSON.parse(entry) as Json)
        : values;
    }
    if (
      typeof value !== rule.type ||
      (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) ||
      (typeof value === "string" && value.length > 16_384)
    )
      throw new Error("Invalid parameter value");
    if (typeof value === "string") {
      textSize += value.length;
      if (textSize > 1_000_000) throw new Error("Parameter text budget exceeded");
    }
    return value as string | number | boolean;
  };
  const object = (value: unknown, properties: ParameterRules): { [key: string]: Json } => {
    consume();
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    )
      throw new Error("Parameters must be a plain object");
    if (
      Reflect.ownKeys(value).some(
        (key) => typeof key !== "string" || !Object.hasOwn(properties, key),
      )
    )
      throw new Error("Unknown parameter");
    const result: { [key: string]: Json } = Object.create(null);
    for (const key of Object.keys(properties).sort()) {
      const rule = properties[key]!;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) {
        if (rule.required) throw new Error("Missing required parameter");
        continue;
      }
      if (!Object.hasOwn(descriptor, "value"))
        throw new Error("Parameter accessors are unsupported");
      result[key] = read(descriptor.value, rule);
    }
    return result;
  };
  return JSON.stringify(object(input, rules));
}
