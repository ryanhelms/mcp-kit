import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildCatalogIndex, op, type ExecuteHooks } from "../src/catalog/index.js";
import type { LearningConfig } from "../src/learning/store.js";
import type { TokenSource } from "../src/auth/tokenSource.js";
import type { KitToolContext, VendorProfile } from "../src/primitives/types.js";

/**
 * A minimal vendor for the transport-level suites: one read endpoint, one
 * write endpoint, and a request hook that records the credential each upstream
 * call ran under. The primitives suite keeps its own richer profile.
 */

export const ACME_INDEX = buildCatalogIndex([
  op({
    id: "issues.list",
    group: "issues",
    title: "List issues",
    method: "GET",
    path: "projects/{project_id}/issues",
  }),
  op({
    id: "issues.create",
    group: "issues",
    title: "Create issue",
    method: "POST",
    path: "projects/{project_id}/issues",
  }),
]);

export interface Upstream {
  url: string;
  method: string;
  token: string;
}

export interface AcmeCtx extends KitToolContext {
  upstream: Upstream[];
}

export function acmeProfile(): VendorProfile<AcmeCtx> {
  return {
    prefix: "acme",
    vendorLabel: "Acme",
    index: ACME_INDEX,
    contextSchema: { project_id: z.string().optional().describe("Project id.") },
    contextKeys: ["project_id"],
    executeHooks: (ctx): ExecuteHooks => ({
      request: async (url, opts) => {
        // What a real vendor client does: ask the TokenSource for the bearer
        // it sends upstream. Recording it is what proves whose identity ran.
        ctx.upstream.push({ url, method: opts.method, token: await ctx.auth.getAccessToken() });
        return { results: [{ id: 1 }], pagination: { limit: 25, offset: 0, totalResults: 1 } };
      },
      naming: { prefix: "acme" },
      scopeKeys: new Set(["project_id"]),
    }),
    extraTools: [],
  };
}

const dirs: string[] = [];
export function cleanupDirs(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

export function learningConfig(enabled: boolean): LearningConfig {
  const d = mkdtempSync(join(tmpdir(), "kit-helpers-"));
  dirs.push(d);
  return {
    prefix: "acme",
    compiledDir: join(d, "compiled"),
    intentLogPath: join(d, "intents.jsonl"),
    compiledCap: 5,
    promoteAfter: 2,
    enabled,
  };
}

export function acmeCtx(
  auth: TokenSource,
  upstream: Upstream[],
  opts: { learning?: LearningConfig; writes?: boolean } = {},
): AcmeCtx {
  return {
    config: {
      writesEnabled: opts.writes ?? false,
      samplingEnabled: false,
      learning: opts.learning ?? learningConfig(false),
      writesEnvVar: "ACME_MCP_ENABLE_WRITES",
    },
    auth,
    audit: () => undefined,
    fetchImpl: fetch,
    upstream,
  };
}

export function bareServer(): McpServer {
  return new McpServer(
    { name: "acme-test", version: "0.0.0" },
    { capabilities: { tools: { listChanged: true } } },
  );
}

export const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

/** Every module specifier a file names: import, export-from, import(), require(). */
export function moduleSpecifiers(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".d.ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      found.push(node.moduleReference.getText(source));
    } else if (ts.isImportTypeNode(node)) {
      found.push(node.argument.getText(source));
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      found.push(node.arguments[0]?.getText(source) ?? "");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
