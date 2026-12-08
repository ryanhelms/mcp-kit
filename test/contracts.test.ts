import { describe, expect, it } from "vitest";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import { itemEnvelope } from "../src/compaction/envelope.js";
import { AuthRequiredError } from "../src/util/errors.js";
import {
  ConnectionExecutionContext,
  ExecutionMetadataSchema,
  SourceMetadataSchema,
  OperationContractSchema,
  ConnectorErrorSchema,
  canonicalParameters,
  type ParameterRules,
  type ParameterRule,
  ParameterRuleSchema,
} from "../src/contracts/index.js";

const metadata = {
  version: 1,
  requestId: "request-1",
  provider: "example",
  environment: "sandbox",
  accessPath: { connectionId: "connection-a", authorizationRevision: "rev-1" },
};
const operation = {
  version: 1,
  operation: "projects.list",
  kind: "read",
  representationVersion: "v1",
  parameters: {},
  cache: {
    mode: "cacheable",
    audiences: ["private", "authorized-shared"],
    resourceScopes: ["company", "project"],
    identityVaryingFields: ["permissions"],
    invalidationTags: ["project"],
  },
};

describe("portable connection contracts", () => {
  it("keeps each authorization separate and serializes no token or token source", async () => {
    const signal = new AbortController().signal;
    const a = new ConnectionExecutionContext(metadata, new RequestTokenSource("secret-a"), signal);
    const b = new ConnectionExecutionContext(
      { ...metadata, accessPath: { ...metadata.accessPath, connectionId: "connection-b" } },
      new RequestTokenSource("secret-b"),
      signal,
    );
    expect(await Promise.all([a.getAccessToken(), b.getAccessToken()])).toEqual([
      "secret-a",
      "secret-b",
    ]);
    expect(JSON.parse(JSON.stringify(a))).toEqual(metadata);
    expect(JSON.stringify([a, b])).not.toMatch(/secret|authorization"|signal/);
    const copy = a.toJSON();
    copy.accessPath.connectionId = "wrong";
    expect(a.toJSON().accessPath.connectionId).toBe("connection-a");
  });

  it("checks cancellation before and after credential acquisition", async () => {
    const controller = new AbortController();
    let calls = 0;
    const context = new ConnectionExecutionContext(
      metadata,
      {
        getAccessToken: async () => {
          calls++;
          controller.abort();
          return "secret";
        },
        describe: () => ({ expiresAt: null, scope: null, origin: "request" }),
      },
      controller.signal,
    );
    await expect(context.getAccessToken()).rejects.toThrow();
    await expect(context.getAccessToken()).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("rejects unknown fields and unsupported versions at metadata boundaries", () => {
    expect(ExecutionMetadataSchema.safeParse({ ...metadata, accessToken: "secret" }).success).toBe(
      false,
    );
    expect(ExecutionMetadataSchema.safeParse({ ...metadata, version: 2 }).success).toBe(false);
    expect(
      ConnectorErrorSchema.safeParse({ code: "reconnect-required", vendorBody: "secret" }).success,
    ).toBe(false);
    expect(ConnectorErrorSchema.parse({ code: "rate-limited", retryAfterMs: 123 })).toEqual({
      code: "rate-limited",
      retryAfterMs: 123,
    });
  });

  it("distinguishes resource identity from its access path and partial coverage", () => {
    const source = {
      version: 1,
      resource: {
        provider: "example",
        environment: "sandbox",
        type: "project",
        id: "1",
        ancestors: [{ type: "company", id: "10" }],
      },
      accessPath: metadata.accessPath,
      representationVersion: "v1",
      completeness: {
        state: "partial",
        returned: 5,
        total: 12,
        reason: "pagination",
        nextCursor: "opaque",
      },
    };
    const a = SourceMetadataSchema.parse(source);
    const b = SourceMetadataSchema.parse({
      ...source,
      accessPath: { ...metadata.accessPath, connectionId: "b" },
    });
    expect(a.resource).toEqual(b.resource);
    expect(a.accessPath).not.toEqual(b.accessPath);
    expect(
      SourceMetadataSchema.safeParse({
        ...source,
        completeness: { state: "complete", returned: 5, nextCursor: "more" },
      }).success,
    ).toBe(false);
    expect(
      SourceMetadataSchema.safeParse({
        ...source,
        completeness: { state: "complete", returned: 5, total: 4 },
      }).success,
    ).toBe(false);
  });

  it("validates cache metadata without claiming an authorization decision", () => {
    expect(OperationContractSchema.parse(operation).cache.mode).toBe("cacheable");
    expect(OperationContractSchema.safeParse({ ...operation, kind: "write" }).success).toBe(false);
    expect(
      OperationContractSchema.parse({ ...operation, kind: "write", cache: { mode: "no-store" } })
        .cache.mode,
    ).toBe("no-store");
    expect(
      OperationContractSchema.safeParse({
        ...operation,
        cache: { mode: "no-store", audiences: ["authorized-shared"] },
      }).success,
    ).toBe(false);
    expect(
      OperationContractSchema.safeParse({
        ...operation,
        cache: { ...operation.cache, permittedUsers: ["any"] },
      }).success,
    ).toBe(false);
  });

  it("retains legacy authorization, envelope and error APIs explicitly", async () => {
    expect(await new RequestTokenSource("legacy").getAccessToken()).toBe("legacy");
    expect(itemEnvelope({ id: 1 })).toEqual({ data: { id: 1 }, truncated: false });
    expect(new AuthRequiredError("expired", "reconnect").toDisplay()).toBe(
      "Not authenticated: expired\nHint: reconnect",
    );
  });
});

describe("canonical typed parameters", () => {
  const rules: ParameterRules = {
    company: { type: "string", required: true, nullable: false },
    page: { type: "number", required: false, nullable: true },
    fields: { type: "array", items: "string", order: "set", required: false, nullable: false },
    sort: { type: "array", items: "string", order: "ordered", required: false, nullable: false },
  };
  it("normalizes key ordering and declared sets only", () => {
    expect(canonicalParameters(rules, { fields: ["b", "a", "a"], company: "10" })).toBe(
      canonicalParameters(rules, { company: "10", fields: ["a", "b"] }),
    );
    expect(canonicalParameters(rules, { company: "10", sort: ["a", "b"] })).not.toBe(
      canonicalParameters(rules, { company: "10", sort: ["b", "a"] }),
    );
    expect(canonicalParameters(rules, { company: "10" })).not.toBe(
      canonicalParameters(rules, { company: "10", page: null }),
    );
  });
  it.each([
    {},
    { company: 10 },
    { company: "10", page: "1" },
    { company: "10", page: NaN },
    { company: "10", page: Infinity },
    { company: "10", page: -0 },
    { company: "10", page: undefined },
    { company: "10", unknown: 1 },
    { company: "10", fields: [null] },
    { company: "10", fields: new Array(2) },
    { company: "10", fields: new Array(1001).fill("a") },
  ])("rejects ambiguous or unmodeled inputs %#", (params) => {
    expect(() => canonicalParameters(rules, params)).toThrow();
  });
  it("does not execute parameter getters", () => {
    let called = false;
    const params = {
      get company() {
        called = true;
        return "secret";
      },
    };
    expect(() => canonicalParameters(rules, params)).toThrow("accessors");
    expect(called).toBe(false);
    const fields = ["x"];
    Object.defineProperty(fields, "0", {
      get() {
        called = true;
        return "secret";
      },
    });
    expect(() => canonicalParameters(rules, { company: "10", fields })).toThrow("array entry");
    expect(called).toBe(false);
  });

  const item: ParameterRule = {
    type: "object",
    required: true,
    nullable: false,
    properties: {
      id: { type: "string", required: true, nullable: false },
      active: { type: "boolean", required: false, nullable: true },
    },
  };
  const nested: ParameterRules = {
    filters: {
      type: "object",
      required: true,
      nullable: false,
      properties: {
        records: { type: "array", items: item, order: "set", required: true, nullable: false },
      },
    },
  };
  it("canonicalizes nested object keys and sets of objects by value", () => {
    const a = {
      filters: { records: [{ id: "b" }, { id: "a", active: true }, { active: true, id: "a" }] },
    };
    const b = { filters: { records: [{ active: true, id: "a" }, { id: "b" }] } };
    expect(canonicalParameters(nested, a)).toBe(canonicalParameters(nested, b));
    expect(canonicalParameters(nested, { filters: { records: [{ id: "a" }] } })).not.toBe(
      canonicalParameters(nested, { filters: { records: [{ id: "a", active: null }] } }),
    );
  });
  it("rejects unknown nested keys, types and required-field omissions", () => {
    for (const records of [[{ id: "a", hidden: true }], [{ id: "a", active: "true" }], [{}]]) {
      expect(() => canonicalParameters(nested, { filters: { records } })).toThrow();
    }
    expect(() => canonicalParameters(nested, { filters: {} })).toThrow("Missing required");
  });
  it("preserves nested ordered arrays and supports nullable elements explicitly", () => {
    const matrix: ParameterRules = {
      rows: {
        type: "array",
        required: true,
        nullable: false,
        order: "ordered",
        items: { type: "array", required: true, nullable: true, order: "ordered", items: "number" },
      },
    };
    expect(canonicalParameters(matrix, { rows: [[1, 2], null] })).toBe('{"rows":[[1,2],null]}');
    expect(canonicalParameters(matrix, { rows: [[2, 1], null] })).not.toBe(
      canonicalParameters(matrix, { rows: [[1, 2], null] }),
    );
  });
  it("rejects deep declarations and unknown properties on arrays", () => {
    let deep: ParameterRule = { type: "string", required: true, nullable: false };
    for (let i = 0; i < 9; i++)
      deep = { type: "object", required: true, nullable: false, properties: { nested: deep } };
    expect(ParameterRuleSchema.safeParse(deep).success).toBe(false);
    const fields = Object.assign(["a"], { secret: "hidden" });
    expect(() => canonicalParameters(rules, { company: "10", fields })).toThrow("array property");
  });
  it("enforces an aggregate work budget for nested arrays", () => {
    const matrix: ParameterRules = {
      rows: {
        type: "array",
        required: true,
        nullable: false,
        order: "ordered",
        items: {
          type: "array",
          required: true,
          nullable: false,
          order: "ordered",
          items: "number",
        },
      },
    };
    expect(() =>
      canonicalParameters(matrix, { rows: Array.from({ length: 11 }, () => Array(1000).fill(1)) }),
    ).toThrow("node budget");
  });
  it("preserves vendor parameter spelling and rejects unsafe schema keys", () => {
    const rule: ParameterRule = { type: "string", required: true, nullable: false };
    expect(
      canonicalParameters({ "filter[createdAt]": rule }, { "filter[createdAt]": "today" }),
    ).toBe('{"filter[createdAt]":"today"}');
    expect(() => canonicalParameters({ "bad\nkey": rule }, {})).toThrow();
    expect(() => canonicalParameters({ constructor: rule }, {})).toThrow();
  });
});
