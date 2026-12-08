import { existsSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import { inKubernetes } from "../util/serverEnv.js";
import { DEFAULT_READINESS_TIMEOUT_MS, readinessProbe, type ReadinessCheck } from "./readiness.js";
import { REQUEST_ID_HEADER, requestIdFrom, withRequestId } from "../util/requestContext.js";

export interface HttpHandle {
  close: () => Promise<void>;
  port: number;
}

export type HttpAuthMode = "local" | "bearer";

/** What runHttp knows about one POST when it asks for its server. */
export interface PerRequest {
  /** The caller's own token, in bearer mode. Absent in local mode and on an open method. */
  bearerToken?: string;
  /**
   * The request id: the caller's `x-request-id` when it is a short plain
   * token, else one minted here. Also echoed on the response, stamped on every
   * log line and audit entry written during the request, and readable anywhere
   * below via currentRequestId().
   */
  requestId: string;
  /**
   * The request's headers, frozen, with the credential headers
   * ({@link CREDENTIAL_HEADERS}) removed (the bearer arrives as {@link bearerToken}, after
   * {@link HttpTransportOptions.verifyBearer} accepted it). A header here is
   * whatever the caller sent: trust one only where the bearer check proves the
   * caller (a server may read `x-user-email` from a host that its shared
   * bearer authenticates). Always set by runHttp; optional so a
   * caller of buildServer outside it need not invent one.
   */
  headers?: Readonly<IncomingHttpHeaders>;
  /**
   * What {@link HttpTransportOptions.verifyBearer} returned as
   * `claims` for this request's bearer. Absent without the hook, without a
   * bearer, or when the hook returned none.
   */
  bearerClaims?: Readonly<Record<string, unknown>>;
}

/** The answer of {@link HttpTransportOptions.verifyBearer}. */
export type BearerVerdict =
  | {
      ok: true;
      /** Claims the check read (subject, tenant …), handed to buildServer as `bearerClaims`. */
      claims?: Readonly<Record<string, unknown>>;
    }
  | {
      ok: false;
      /** The 401 body text. Default: "The bearer token was refused." Never echo the token. */
      message?: string;
      /**
       * The RFC 6750 `error` in WWW-Authenticate. Default `invalid_token`.
       * Only `invalid_token`, `invalid_request` and `insufficient_scope` are
       * sent; anything else becomes `invalid_token`.
       */
      error?: "invalid_token" | "invalid_request" | "insufficient_scope";
    };

/** What verifyBearer sees of the request besides the token. */
export interface BearerRequest {
  /** Frozen, with the credential headers removed, as in {@link PerRequest.headers}. */
  headers: Readonly<IncomingHttpHeaders>;
  requestId: string;
}

/**
 * A handler for a path runHttp does not own. It answers the request
 * and returns true, or returns false (having written nothing) for a 404.
 */
export type HttpRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) => boolean | Promise<boolean>;

export interface HttpTransportOptions {
  /** Server name, used in the WWW-Authenticate realm and the startup log. */
  serverName: string;
  /**
   * `local`: single operator, no request auth, Origin-checked, loopback-bound.
   * `bearer`: every POST must carry Authorization: Bearer; the token is handed
   * to buildServer so the vendor can run the request as that caller.
   */
  httpAuth: HttpAuthMode;
  httpPort: number;
  /** Bind address in bearer mode (default 0.0.0.0). Local mode ignores it: see {@link localHttpHost}. */
  httpHost?: string;
  /**
   * Bind address in local mode. Default 127.0.0.1, unchanged.
   *
   * Local mode has no request auth and drives one operator's stored grant, so
   * a laptop must never listen beyond loopback: any LAN peer could then act as
   * the operator. Inside a container, though, 127.0.0.1 is the container's own
   * loopback, and the local proxy on the compose network gets
   * connection refused. So a non-loopback value is honoured only when
   *
   * - this process is in a container: `/.dockerenv` or `/run/.containerenv`
   *   exists, or {@link inContainer} is true; and
   * - it is not in Kubernetes (KUBERNETES_SERVICE_HOST unset).
   *
   * Anywhere else runHttp refuses to start, so a value copied from compose
   * into a laptop's `.env` fails loudly instead of exposing the grant. A
   * loopback literal (127.0.0.1 or ::1; not `localhost`, which a hosts file can
   * point anywhere) is accepted everywhere. With a
   * compose file that publishes no host ports, `0.0.0.0` inside the
   * container is reachable from the compose network only. The Origin check
   * still applies. Set it from compose (e.g. `<PREFIX>_LOCAL_HTTP_HOST=0.0.0.0`),
   * never as a code default.
   */
  localHttpHost?: string;
  /**
   * Whether this process runs in a container, for
   * {@link localHttpHost}. Default: detected from `/.dockerenv` or
   * `/run/.containerenv`. Set it for a runtime that leaves neither file.
   */
  inContainer?: boolean;
  /**
   * Bearer mode: checks a presented bearer before the body is read
   * and before buildServer runs (audience, issuer, a shared secret compared in
   * constant time …). A refusal, or a throw, answers 401 with
   * `WWW-Authenticate: Bearer realm=…, error=…` and builds no server. It runs
   * whenever a bearer is presented, an open method included, so a wrong token
   * is never quietly treated as none; with the hook set, an Authorization
   * header that is not a usable `Bearer <token>` is refused the same way
   * (`invalid_request`). Default: no check — the token goes to
   * buildServer as before and the vendor's API judges it. Local mode ignores it.
   */
  verifyBearer?: (token: string, request: BearerRequest) => BearerVerdict | Promise<BearerVerdict>;
  /**
   * Bearer mode: the URL of this server's OAuth protected-resource
   * metadata document (RFC 9728), for example
   * `https://connector.example/.well-known/oauth-protected-resource`. When set,
   * every 401 runHttp writes adds `resource_metadata="<url>"` to
   * `WWW-Authenticate`: a missing bearer (before or after the body is read), an
   * Authorization header that is not a usable bearer, and a bearer
   * {@link verifyBearer} refused or threw on. A client such as Claude reads it
   * to find the sign-in. The kit does not serve the document; the server's own
   * {@link routes} does.
   *
   * Absolute `https:` or `http:` URL of printable ASCII, with no quote,
   * backslash or space, because it is written inside a quoted header
   * parameter. `runHttp` refuses anything else at startup, in either auth mode.
   * Default: unset, and every 401 header is exactly what it was before this
   * option existed. Local mode has no 401 and ignores it.
   */
  resourceMetadataUrl?: string;
  /**
   * Extra routes on the HTTP app (an OAuth proxy's `/authorize`,
   * `/token`, `/.well-known/*`). Called for every path except `/mcp`,
   * `/healthz` and `/readyz`, which it can never shadow, so it cannot reach
   * around the bearer check. It runs inside the request id context, before
   * the 404. runHttp applies no auth, Origin check or body cap to it: the
   * handler owns those, and must never hand the request to an MCP transport
   * itself: `/mcp/`, `/MCP` and `//mcp` reach it, and none of them carries the
   * bearer or Origin check. Default: none, every other path is 404.
   */
  routes?: HttpRouteHandler;
  /**
   * Builds the per-request McpServer. The vendor closes over its process-wide
   * pieces (token store with its single-flight refresh lock and scrypt key —
   * rebuilding those per POST fired N refreshes on an expired token and burned
   * ~27 ms of scryptSync per request) and uses `bearerToken` for per-request
   * identity. The kit never sees vendor context shapes.
   */
  buildServer: (perRequest: PerRequest) => McpServer;
  /** 401 body text for a missing bearer token (vendor explains whose token). */
  missingBearerMessage?: string;
  /**
   * Largest request body accepted, in bytes. Default 1 MiB.
   * A declared Content-Length over it is refused before any byte is read; a
   * chunked body is counted as it streams and refused the moment it passes
   * the cap. Either way the answer is 413 with a JSON-RPC error body. The
   * kit parses the body itself and hands it to the SDK, so this cap holds
   * whatever the SDK's own default is (1.30 had none).
   */
  maxBodyBytes?: number;
  /**
   * JSON-RPC methods that may be called without a bearer token in bearer mode,
   * e.g. `["initialize", "notifications/initialized",
   * "tools/list", "ping"]` so a client can discover the server before it has
   * signed in. Default empty: every method needs a bearer. A batch is open
   * only when every message in it is. A request let through here reaches
   * buildServer with no bearerToken, so a tool call can never run on it unless
   * `tools/call` is listed — and it should not be.
   */
  openMethods?: readonly string[];
  /**
   * Named readiness checks behind `GET /readyz`. Each runs on every
   * probe; any failure answers 503 so the pod leaves the Service. The body
   * names each check "ok" or "fail"; the failure detail goes to the log only.
   * `/healthz` stays a constant liveness answer. Default: no checks, so
   * /readyz answers 200 — declare at least the credential and config the
   * server cannot run without, e.g. `{ credential: requireEnv("X_CLIENT_SECRET") }`.
   */
  readiness?: Readonly<Record<string, ReadinessCheck>>;
  /** Per-check deadline for {@link readiness}. Default 2000 ms. */
  readinessTimeoutMs?: number;
  /**
   * Extra fields for the `/healthz` body, beside `status: "ok"`,
   * read on every probe. Names and states only, never a value: the endpoint
   * is unauthenticated. `/healthz` still always answers 200.
   */
  healthFields?: () => Readonly<Record<string, unknown>>;
  /**
   * Local mode only: browser origins allowed
   * through the DNS-rebinding check besides localhost itself. Off by default.
   *
   * A server behind the machine's local proxy is reached from
   * `https://<name>.dev.example.localhost`, which the loopback-only check
   * refuses. Each entry is a host (`mcp-apps.dev.example.localhost`) or a
   * `*.`-prefixed host suffix (`*.dev.example.localhost`, which matches any
   * host at least one label below it). Every entry must sit under `.localhost`,
   * the name browsers resolve only to loopback, so the option cannot reopen
   * the door to a page on the internet; `runHttp` refuses anything else at
   * startup. Bearer mode ignores it: it authenticates every request instead.
   */
  allowedDevOrigins?: readonly string[];
  /**
   * Bearer mode only: let `resources/read` for a `ui://` URI run
   * without a bearer token, so a host can prefetch an MCP App's HTML before a
   * person has signed in. Safe only because a view's HTML carries no data —
   * its data arrives in a tool result, which still needs the token. Every
   * other request, and a batch that mixes such a read with anything else, is
   * still refused. The request reaches buildServer with no bearerToken.
   * Default false.
   */
  openUiResources?: boolean;
}

/** The default {@link HttpTransportOptions.maxBodyBytes}: 1 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

function jsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

type BodyRead = { ok: true; text: string } | { ok: false };

/** Reads the body, stopping as soon as it passes `max` bytes. */
function readBody(req: IncomingMessage, max: number): Promise<BodyRead> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const onData = (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > max) {
        done = true;
        req.off("data", onData);
        chunks.length = 0;
        resolve({ ok: false });
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.once("end", () => {
      if (done) return;
      done = true;
      resolve({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
    });
    req.once("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function tooLarge(req: IncomingMessage, res: ServerResponse, max: number, declared?: number): void {
  const message =
    declared === undefined
      ? `Request body exceeds the ${max}-byte limit.`
      : `Declared Content-Length ${declared} exceeds the ${max}-byte limit.`;
  const answer = () =>
    jsonRpcError(res, 413, -32000, message, {
      Connection: "close",
    });
  // Discard the rest of the upload, then answer — body-parser's approach. A
  // 413 written while the client is still sending is lost to EPIPE on its
  // side (seen in this suite), and nothing past the cap is ever buffered.
  if (req.complete) {
    answer();
    return;
  }
  req.removeAllListeners("data");
  req.once("end", answer);
  req.once("error", () => req.destroy());
  req.resume();
}

/**
 * The headers runHttp never hands onward in PerRequest.headers or to
 * verifyBearer. The bearer itself arrives separately, already parsed.
 */
export const CREDENTIAL_HEADERS: readonly string[] = Object.freeze([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);

/** The headers a buildServer or verifyBearer may see: a frozen copy without credentials. */
function visibleHeaders(headers: IncomingHttpHeaders): Readonly<IncomingHttpHeaders> {
  const copy: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (CREDENTIAL_HEADERS.includes(name)) continue;
    copy[name] = Array.isArray(value) ? (Object.freeze([...value]) as string[]) : value;
  }
  return Object.freeze(copy);
}

const BEARER_ERRORS = new Set(["invalid_token", "invalid_request", "insufficient_scope"]);

/**
 * The `, resource_metadata="<url>"` tail of a WWW-Authenticate
 * header, or "" when the option is unset so the header stays byte-identical.
 * The URL goes inside a quoted parameter, so it is checked once at startup:
 * absolute http(s), printable ASCII only, and none of `"`, `\` or a space,
 * which could close the quote, add a parameter or (as CR/LF) add a header.
 */
function resourceMetadataParam(url: string | undefined): string {
  if (url === undefined) return "";
  const refuse = (why: string): never => {
    throw new Error(
      `resourceMetadataUrl ${why}. It must be an absolute http(s) URL of printable ASCII ` +
        'with no space, `"` or `\\`, e.g. https://connector.example/.well-known/oauth-protected-resource.',
    );
  };
  if (!/^[\x21-\x7e]+$/.test(url) || /["\\]/.test(url)) {
    return refuse("holds a space, a control or non-ASCII character, a quote or a backslash");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return refuse("is not an absolute URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return refuse(`has the scheme ${parsed.protocol}`);
  }
  return `, resource_metadata="${url}"`;
}

// Literals only: `localhost` resolves through the hosts file, which may name a LAN address.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

/** True when `/.dockerenv` or `/run/.containerenv` exists: Docker and Podman both leave one. */
export function runningInContainer(exists: (path: string) => boolean = existsSync): boolean {
  return exists("/.dockerenv") || exists("/run/.containerenv");
}

/** The address runHttp listens on. Throws where a local-mode bind would leave the machine. */
export function resolveBindHost(
  opts: Pick<HttpTransportOptions, "httpAuth" | "httpHost" | "localHttpHost" | "inContainer">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  // bearer mode authenticates every request and is meant to be hosted, so it
  // binds the configured host — a container platform has to be able to reach it.
  if (opts.httpAuth !== "local") return opts.httpHost ?? "0.0.0.0";
  // local mode drives the operator's own stored session and has no
  // authentication, so it leaves loopback only inside a container.
  const requested = opts.localHttpHost?.trim();
  if (!requested) return "127.0.0.1";
  if (LOOPBACK_HOSTS.has(requested.toLowerCase())) return requested;
  if (inKubernetes(env)) {
    throw new McpKitError(
      `localHttpHost "${requested}" is refused inside Kubernetes (KUBERNETES_SERVICE_HOST is set).`,
      "Local mode serves one operator's grant to every caller. Run in bearer mode in a cluster.",
    );
  }
  if (!(opts.inContainer ?? runningInContainer())) {
    throw new McpKitError(
      `localHttpHost "${requested}" is refused outside a container.`,
      "Local mode has no request auth: off loopback, anyone on the network acts as the operator. " +
        "Unset it on a laptop; set it only in the compose file of a containerised server.",
    );
  }
  return requested;
}

const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Validates {@link HttpTransportOptions.allowedDevOrigins} entries and returns
 * them lower-cased. An entry is a host or `*.` + host, every label a plain DNS
 * label, ending in `.localhost`. A scheme, port, path or bare wildcard is
 * refused: the allowlist names hosts, and only loopback-only ones.
 */
function checkDevOrigins(entries: readonly string[]): string[] {
  return entries.map((raw) => {
    const entry = raw.trim().toLowerCase();
    const host = entry.startsWith("*.") ? entry.slice(2) : entry;
    const labels = host.split(".");
    const ok =
      labels.length >= 2 &&
      labels[labels.length - 1] === "localhost" &&
      labels.every((label) => DNS_LABEL.test(label));
    if (!ok) {
      throw new Error(
        `allowedDevOrigins entry "${raw}" is not a host or *.host under .localhost. ` +
          "The allowlist exists for the local proxy's *.dev.example.localhost names; " +
          "a hosted server uses bearer mode, which does not check Origin.",
      );
    }
    return entry;
  });
}

/**
 * Whether an Origin header names an http(s) origin whose host matches one of
 * the allowlist entries: an exact host, or for a `*.suffix` entry a host that
 * ends in `.suffix` (one or more labels below it, never the suffix itself).
 */
export function matchesDevOrigin(origin: string, allowed: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return allowed.some((raw) => {
    const entry = raw.toLowerCase();
    if (entry.startsWith("*.")) return host.endsWith(`.${entry.slice(2)}`);
    return host === entry;
  });
}

/** A `resources/read` for a `ui://` URI: the one request openUiResources lets through. */
function isUiResourceRead(message: unknown): boolean {
  const m = message as { method?: unknown; params?: { uri?: unknown } } | null;
  return (
    m?.method === "resources/read" &&
    typeof m.params?.uri === "string" &&
    m.params.uri.startsWith("ui://")
  );
}

/** Every JSON-RPC method named in a parsed body; undefined if any message lacks one. */
function methodsOf(body: unknown): string[] | undefined {
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length === 0) return undefined;
  const out: string[] = [];
  for (const message of messages) {
    const method = (message as { method?: unknown } | null)?.method;
    if (typeof method !== "string") return undefined;
    out.push(method);
  }
  return out;
}

/**
 * Stateless streamable HTTP: every POST gets a fresh McpServer and transport —
 * no sessions, no shared per-client memory, safe to scale horizontally.
 * GET/DELETE are 405 by design in stateless mode. Hardened:
 * Origin/DNS-rebinding rejection and a loopback bind in local mode.
 */
export async function runHttp(opts: HttpTransportOptions): Promise<HttpHandle> {
  const devOrigins = checkDevOrigins(opts.allowedDevOrigins ?? []);
  const resourceMetadata = resourceMetadataParam(opts.resourceMetadataUrl);
  const ready = readinessProbe(
    opts.readiness ?? {},
    opts.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS,
  );
  const host = resolveBindHost(opts);
  if (opts.httpAuth === "local" && !LOOPBACK_HOSTS.has(host.toLowerCase())) {
    log.warn(`${opts.serverName}: local mode listening on ${host} inside a container`);
  }
  const httpServer: Server = createServer((req, res) => {
    // One id per request, set before anything can answer so every
    // response — a refusal included — echoes it, and everything below runs in
    // its context.
    const requestId = requestIdFrom(req.headers[REQUEST_ID_HEADER]);
    res.setHeader(REQUEST_ID_HEADER, requestId);
    // The .catch is attached inside the context too, so the failure line
    // carries the id of the request that failed.
    void withRequestId(requestId, () =>
      (async () => {
        const url = new URL(req.url ?? "/", `http://localhost`);
        if (url.pathname === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ...opts.healthFields?.(), status: "ok" }));
          return;
        }
        if (url.pathname === "/readyz") {
          const report = await ready();
          res.writeHead(report.ready ? 200 : 503, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ status: report.ready ? "ready" : "not_ready", checks: report.checks }),
          );
          return;
        }
        if (url.pathname !== "/mcp" && opts.routes && (await opts.routes(req, res, url))) {
          return;
        }
        if (url.pathname !== "/mcp") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not found. MCP endpoint is POST /mcp." }));
          return;
        }
        // DNS-rebinding defence (MCP spec guidance): a browser page can reach
        // loopback, so reject any request carrying a cross-origin Origin header.
        // Only meaningful for a loopback server — a hosted bearer-mode server
        // authenticates every request instead, and legitimate callers send their
        // own Origin.
        // allowedDevOrigins widens it to named *.localhost hosts
        // only, for a server reached through the local proxy.
        const origin = req.headers.origin;
        if (
          opts.httpAuth === "local" &&
          typeof origin === "string" &&
          !LOOPBACK_ORIGIN.test(origin) &&
          !matchesDevOrigin(origin, devOrigins)
        ) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32000, message: "Cross-origin requests are not allowed." },
            }),
          );
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32000, message: "Stateless server: only POST /mcp is supported." },
            }),
          );
          return;
        }
        const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
        const declared = Number(req.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBody) {
          tooLarge(req, res, maxBody, declared);
          return;
        }
        const openMethods = new Set(opts.openMethods ?? []);
        const refuseMissingBearer = () =>
          jsonRpcError(
            res,
            401,
            -32001,
            opts.missingBearerMessage ??
              "Missing Authorization: Bearer <access token>. This server runs each " +
                "request under the caller's own identity.",
            { "WWW-Authenticate": `Bearer realm="${opts.serverName}"${resourceMetadata}` },
          );
        const refuseBearer = (refusal: Extract<BearerVerdict, { ok: false }> | undefined) => {
          const error = BEARER_ERRORS.has(refusal?.error ?? "")
            ? (refusal?.error as string)
            : "invalid_token";
          jsonRpcError(res, 401, -32001, refusal?.message ?? "The bearer token was refused.", {
            "WWW-Authenticate": `Bearer realm="${opts.serverName}", error="${error}"${resourceMetadata}`,
            Connection: "close",
          });
        };
        // Per-request identity. In bearer mode the caller MUST supply their own
        // token — there is deliberately no fallback to a stored one, because
        // falling back would silently run every caller as the operator and
        // bypass the vendor's own per-user permissions.
        let bearerToken: string | undefined;
        let bearerClaims: Readonly<Record<string, unknown>> | undefined;
        const headers = visibleHeaders(req.headers);
        if (opts.httpAuth === "bearer") {
          const header = req.headers.authorization;
          bearerToken = /^Bearer (.+)$/i.exec(header ?? "")?.[1]?.trim() || undefined;
          // With nothing open there is nothing to read the body for: refuse
          // before buffering a byte from an unauthenticated caller.
          if (!bearerToken && openMethods.size === 0 && opts.openUiResources !== true) {
            refuseMissingBearer();
            return;
          }
          // With a check configured, an Authorization header that is present
          // but not a usable bearer is a bad credential, not an absent one.
          if (!bearerToken && opts.verifyBearer && header !== undefined) {
            refuseBearer({ ok: false, error: "invalid_request" });
            return;
          }
          if (bearerToken && opts.verifyBearer) {
            let verdict: BearerVerdict;
            try {
              verdict = await opts.verifyBearer(bearerToken, { headers, requestId });
            } catch (err) {
              // Fail closed: a check that could not decide has not accepted.
              log.warn("bearer check threw; refusing", {
                error: err instanceof Error ? err.message : String(err),
              });
              verdict = { ok: false };
            }
            if (verdict?.ok !== true) {
              refuseBearer(verdict as Extract<BearerVerdict, { ok: false }> | undefined);
              return;
            }
            bearerClaims = verdict.claims;
          }
        }
        const body = await readBody(req, maxBody);
        if (!body.ok) {
          tooLarge(req, res, maxBody);
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.text);
        } catch {
          jsonRpcError(res, 400, -32700, "Parse error: Invalid JSON");
          return;
        }
        if (opts.httpAuth === "bearer" && !bearerToken) {
          const methods = methodsOf(parsed);
          const messages = Array.isArray(parsed) ? parsed : [parsed];
          const open =
            methods !== undefined &&
            messages.every(
              (message, i) =>
                openMethods.has(methods[i] ?? "") ||
                (opts.openUiResources === true && isUiResourceRead(message)),
            );
          if (!open) {
            refuseMissingBearer();
            return;
          }
        }
        const mcp = opts.buildServer({
          ...(bearerToken === undefined ? {} : { bearerToken }),
          ...(bearerClaims === undefined ? {} : { bearerClaims }),
          requestId,
          headers,
        });
        const transport = new StreamableHTTPServerTransport({
          // Stateless: no session IDs are issued or required.
          sessionIdGenerator: undefined,
        });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        // The kit already read and parsed the body under its own cap; the SDK
        // must not read it again (1.30 called req.json() with no limit).
        await transport.handleRequest(req, res, parsed);
      })().catch((err: unknown) => {
        log.error("http request failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal server error." },
            }),
          );
        }
      }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(opts.httpPort, host, () => resolve());
  });
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : opts.httpPort;
  log.info(`${opts.serverName} listening on http://localhost:${port}/mcp (stateless)`);
  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
