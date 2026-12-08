/**
 * `@ryanhelms/mcp-kit/server`: the generic server bootstrap.
 *
 * Every server's index.ts and server.ts wired the same pieces by hand: the
 * operator credential built once per process, a tool context per request, a
 * tool table registered onto a fresh McpServer, the sampling hook, readiness,
 * and runHttp or runStdio by mode. `createKitServer` does that from one
 * config object; the server supplies its vendor context and its table.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { isPersistent, tokenSourceForRequest, type TokenSource } from "../auth/tokenSource.js";
import {
  buildGroupedCatalog,
  type CatalogGroup,
  type GroupedCatalogIndex,
} from "../catalog/groups.js";
import type { SiteBinding, SiteContext } from "../catalog/site.js";
import { createListSitesTool } from "../primitives/siteTools.js";
import { samplingHookFor, type SamplingHookOptions } from "../learning/samplingHook.js";
import type { SampleFn } from "../learning/sample.js";
import type { ToolTable } from "../primitives/registry.js";
import type { KitToolContext, RegisteredTool } from "../primitives/types.js";
import {
  runHttp,
  type HttpHandle,
  type HttpTransportOptions,
  type PerRequest,
} from "../transport/http.js";
import type { ReadinessCheck } from "../transport/readiness.js";
import { runStdio } from "../transport/stdio.js";
import { fileAuditWriter, type AuditWriter } from "../util/audit.js";
import { log, setLogLevel } from "../util/logger.js";
import { McpKitError } from "../util/errors.js";
import { inKubernetes, type ServerEnv } from "../util/serverEnv.js";
import type { ConfigResult } from "../config/contract.js";
import { configHealthFields, type ConfigHealthFields } from "../config/health.js";

/** What createKitServer hands the vendor's context builder for one request. */
export interface KitBaseContext<Env extends ServerEnv = ServerEnv> {
  config: Env;
  auth: TokenSource;
  audit: AuditWriter;
  fetchImpl: typeof fetch;
  sample?: SampleFn | undefined;
  /**
   * The site context bound to this request's caller, when the
   * server configured `site`. Pass it on as the execute hooks' `site`.
   */
  site?: SiteBinding | undefined;
  /**
   * The HTTP request this context serves: its frozen headers
   * (credentials removed) and any `bearerClaims` from `http.verifyBearer`.
   * Absent on stdio and for a context built outside a request.
   */
  request?: PerRequest | undefined;
}

/** What createKitServer built from `groups` and `site`, for the table. */
export interface KitCatalogParts<Ctx extends KitToolContext> {
  /** The groups indexed as one closed world; undefined when no groups were given. */
  catalog: GroupedCatalogIndex | undefined;
  site: SiteContext | undefined;
  /** `<prefix>_list_sites` when a site is configured, else empty. Add them to the table's tools. */
  siteTools: RegisteredTool<Ctx>[];
}

export interface KitServerOptions<Ctx extends KitToolContext, Env extends ServerEnv = ServerEnv> {
  /** Server name and version for the MCP handshake. */
  name: string;
  version: string;
  /** The loaded config: loadServerEnv's result plus the server's own fields. */
  env: Env;
  /**
   * The tool list, prepared once (createToolTable, or
   * passthroughToolTable for a hand-written table). Or a builder
   * that receives the catalog built from `groups` and the site tools.
   */
  table: ToolTable<Ctx> | ((parts: KitCatalogParts<Ctx>) => ToolTable<Ctx>);
  /**
   * Several catalog groups (products), indexed as one catalog with
   * op ids unique across them. Each keeps its own base path, paginator and
   * shaper. Omit for a server with one plain catalog.
   */
  groups?: readonly CatalogGroup[];
  /**
   * The site context. Each request's context gets `site` bound to
   * its caller, and the table builder gets a `<prefix>_list_sites` tool.
   */
  site?: SiteContext;
  /** The tool-name prefix for the site tool. Default the env's learning prefix. */
  toolPrefix?: string;
  /**
   * The operator's credential for stdio and local HTTP, built ONCE per
   * process: its refresh lock and scrypt key must not be rebuilt per request.
   * Never called in bearer mode. A file-based store (a PersistentTokenSource)
   * is refused inside Kubernetes.
   */
  operator?: (env: Env) => TokenSource;
  /** The vendor's context for one request, built over the kit's slice. */
  context: (base: KitBaseContext<Env>) => Ctx;
  /** The server's own directory, for the default audit log (`<appDir>/audit.log`). */
  appDir: string;
  /** Override the audit writer (tests, an audit sidecar). */
  audit?: AuditWriter;
  fetchImpl?: typeof fetch;
  /**
   * The sampling hook's labels. When the env turns sampling on, each server
   * built binds `ctx.sample` to its own client's `createMessage`.
   */
  sampling?: SamplingHookOptions;
  /** Readiness checks beside the kit's own (`toolTable`, and `operatorToken` in local mode). */
  readiness?: Readonly<Record<string, ReadinessCheck>>;
  /**
   * The rest of runHttp's options: openMethods, allowedDevOrigins,
   * missingBearerMessage, and verifyBearer, localHttpHost,
   * inContainer and routes.
   */
  http?: Omit<
    HttpTransportOptions,
    "serverName" | "httpAuth" | "httpPort" | "buildServer" | "readiness"
  >;
  /** Server capabilities. Default `{ tools: { listChanged: true } }`. */
  capabilities?: ServerCapabilities;
  /**
   * loadServiceConfig()'s result. Its mode, source, age, service,
   * developer (local only), overridden and held-back names go on `/healthz`
   * as `config_*` fields and are logged once at start. Omitted: neither.
   */
  config?: ConfigResult;
}

export interface KitServer<Ctx extends KitToolContext> {
  table: ToolTable<Ctx>;
  /** The catalog built from `groups`, or undefined. */
  catalog: GroupedCatalogIndex | undefined;
  site: SiteContext | undefined;
  /** The operator credential, in local mode; undefined in bearer mode. */
  operator: TokenSource | undefined;
  /**
   * A context for one request. `auth` defaults to the mode's credential: the
   * operator in local mode, a source that refuses in bearer mode.
   */
  context(auth?: TokenSource): Ctx;
  /** One McpServer with the table registered against `ctx` (default: a fresh context). */
  createServer(ctx?: Ctx): McpServer;
  /** runHttp's per-request factory: the caller's bearer in bearer mode, the operator otherwise. */
  buildServer(perRequest: PerRequest): McpServer;
  readiness: Record<string, ReadinessCheck>;
  /** The `config_*` health fields now, or undefined without `config`. */
  health(): ConfigHealthFields | undefined;
  /** Sets the log level, then serves: runHttp for http, runStdio for stdio. */
  start(): Promise<HttpHandle | undefined>;
}

/**
 * Wires transport, token source, tool table, sampling and readiness from one
 * config object. Mode is configuration, never inferred from whether a bearer
 * arrived: in bearer mode a request without one gets a source that refuses,
 * never the operator's credential.
 */
/**
 * A request carrying this header with the exact value `true` runs
 * read-only, whatever the server's own writes setting: its context has
 * `writesEnabled: false`, so no write tool is registered for it and no
 * description names one. It can only take writes away, never grant them, so
 * it needs no proof of who sent it. A host or connector sends it.
 */
export const READ_ONLY_HEADER = "x-mcp-read-only";

/** True when the request asked to run read-only (see {@link READ_ONLY_HEADER}). */
export function requestIsReadOnly(request: PerRequest | undefined): boolean {
  return request?.headers?.[READ_ONLY_HEADER] === "true";
}

export function createKitServer<Ctx extends KitToolContext, Env extends ServerEnv = ServerEnv>(
  opts: KitServerOptions<Ctx, Env>,
): KitServer<Ctx> {
  const env = opts.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const audit = opts.audit ?? fileAuditWriter(opts.appDir);
  const operator = env.httpAuth === "local" && opts.operator ? opts.operator(env) : undefined;
  // The Kubernetes guard: a token store on disk holds one person's grant.
  if (operator && isPersistent(operator) && (env.inKubernetes || inKubernetes())) {
    throw new McpKitError(
      "A file-based token store is refused inside Kubernetes (KUBERNETES_SERVICE_HOST is set).",
      "Run in bearer mode inside a cluster: each request carries its caller's own token.",
    );
  }

  const catalog = opts.groups ? buildGroupedCatalog(opts.groups) : undefined;
  const site = opts.site;
  const siteTools: RegisteredTool<Ctx>[] = site
    ? [createListSitesTool<Ctx>({ prefix: opts.toolPrefix ?? env.learning.prefix, site })]
    : [];
  const table =
    typeof opts.table === "function" ? opts.table({ catalog, site, siteTools }) : opts.table;

  const contextFor = (auth: TokenSource | undefined, request: PerRequest | undefined): Ctx => {
    const source = auth ?? tokenSourceForRequest(env.httpAuth, undefined, operator);
    const binding = site ? site.bind(source) : undefined;
    const ctx = opts.context({
      config: requestIsReadOnly(request) ? { ...env, writesEnabled: false } : env,
      auth: source,
      audit,
      fetchImpl,
      ...(binding ? { site: binding } : {}),
      ...(request ? { request } : {}),
    });
    // The kit binds the caller's site itself, whatever the builder kept.
    if (binding && ctx.site === undefined) ctx.site = binding;
    return ctx;
  };
  const context = (auth?: TokenSource): Ctx => contextFor(auth, undefined);

  const createServer = (ctx: Ctx = context()): McpServer => {
    const server = new McpServer(
      { name: opts.name, version: opts.version },
      { capabilities: opts.capabilities ?? { tools: { listChanged: true } } },
    );
    if (env.samplingEnabled && opts.sampling && !ctx.sample) {
      ctx.sample = samplingHookFor(server, opts.sampling);
    }
    table.register(server, ctx);
    return server;
  };

  const buildServer = (perRequest: PerRequest): McpServer =>
    createServer(
      contextFor(tokenSourceForRequest(env.httpAuth, perRequest.bearerToken, operator), perRequest),
    );

  const readiness: Record<string, ReadinessCheck> = {
    toolTable: () => (table.stats() ? { ok: true } : { ok: false, detail: "no tool table" }),
  };
  if (env.httpAuth === "local") {
    readiness.operatorToken = () =>
      operator && (!isPersistent(operator) || operator.load())
        ? { ok: true }
        : { ok: false, detail: "local mode without an operator token or a stored sign-in" };
  }
  Object.assign(readiness, opts.readiness);

  const config = opts.config;
  const health = (): ConfigHealthFields | undefined =>
    config ? configHealthFields(config, Date.now()) : undefined;

  return {
    table,
    catalog,
    site,
    operator,
    context,
    createServer,
    buildServer,
    readiness,
    health,
    async start() {
      setLogLevel(env.logLevel);
      if (config) log.info(`${opts.name} configuration`, { event: "config", ...health() });
      if (env.transport === "http") {
        return runHttp({
          ...opts.http,
          serverName: opts.name,
          httpAuth: env.httpAuth,
          httpPort: env.httpPort,
          buildServer,
          readiness,
          ...(config ? { healthFields: () => health() ?? {} } : {}),
        });
      }
      await runStdio(createServer());
      log.info(`${opts.name} listening on stdio`);
      return undefined;
    },
  };
}
