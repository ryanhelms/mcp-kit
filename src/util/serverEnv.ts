import { homedir } from "node:os";
import { join } from "node:path";
import type { LearningConfig } from "../learning/store.js";
import { McpKitError } from "./errors.js";
import { intValue, MAX_PORT, optOutFlag } from "./env.js";
import { LOG_LEVELS, type LogLevel } from "./logger.js";

/*
 * The prefix-driven env loader. Every server reads the same dozen variables under its own
 * prefix; the loader reads them once, the same way, and the server adds only
 * what is vendor-shaped (client ids, callback ports, regions).
 *
 *   <PREFIX>_TRANSPORT       stdio | http                     (default stdio)
 *   <PREFIX>_HTTP_AUTH       local | bearer                   (default bearer; stdio is always local)
 *   <PREFIX>_HTTP_PORT       port                             (default 3000)
 *   <PREFIX>_LOG_LEVEL       error | warn | info | debug      (default info)
 *   <PREFIX>_ENABLE_WRITES   exactly "true" turns writes on   (default off)
 *   <PREFIX>_ENABLE_SAMPLING exactly "false" turns it off     (default per server)
 *   <PREFIX>_COMPILED_DIR, <PREFIX>_INTENT_LOG, <PREFIX>_COMPILED_CAP, <PREFIX>_PROMOTE_AFTER
 *
 * The prefix is the env prefix ("NOTION_MCP"); `toolPrefix` is the tool-name
 * prefix ("notion"), which also names the learning state.
 */

export type ServerTransport = "stdio" | "http";
export type ServerHttpAuth = "local" | "bearer";

/** What the env loader returns: the kit's KitServerConfig slice plus the run mode. */
export interface ServerEnv {
  transport: ServerTransport;
  httpAuth: ServerHttpAuth;
  httpPort: number;
  logLevel: LogLevel;
  writesEnabled: boolean;
  /** The variable named in a writes-disabled refusal, e.g. NOTION_MCP_ENABLE_WRITES. */
  writesEnvVar: string;
  samplingEnabled: boolean;
  learning: LearningConfig;
  /** KUBERNETES_SERVICE_HOST is set: this process runs in a cluster. */
  inKubernetes: boolean;
}

export interface ServerEnvOptions {
  /** Env prefix, upper case, no trailing underscore: "NOTION_MCP". */
  prefix: string;
  /** Tool-name prefix: "notion". Names the learning state. */
  toolPrefix: string;
  /** The server's own directory name under the home directory: ".acme-mcp". */
  appDirName: string;
  /** Whether sampling is on when the variable is unset. Default false. */
  samplingDefault?: boolean;
  /** Default HTTP port. Default 3000. */
  defaultHttpPort?: number;
  /** Read from this object instead of process.env (tests). */
  env?: NodeJS.ProcessEnv;
}

/**
 * The suffixes loadServerEnv reads under its prefix. Kept beside the loader,
 * and test/config-manifest.test.ts records what the loader actually reads,
 * so a variable added to one and not the other fails the build.
 */
const SERVER_ENV_SUFFIXES = [
  "TRANSPORT",
  "HTTP_AUTH",
  "HTTP_PORT",
  "LOG_LEVEL",
  "ENABLE_WRITES",
  "ENABLE_SAMPLING",
  "COMPILED_DIR",
  "INTENT_LOG",
  "COMPILED_CAP",
  "PROMOTE_AFTER",
] as const;

/**
 * The variable names loadServerEnv reads for `prefix`
 * ("ACME_MCP" gives "ACME_MCP_TRANSPORT", …), so a server can test
 * its settings manifest against them.
 */
export function serverEnvNames(prefix: string): readonly string[] {
  return SERVER_ENV_SUFFIXES.map((suffix) => `${prefix}_${suffix}`);
}

/** True when this process runs in a Kubernetes pod: every pod has KUBERNETES_SERVICE_HOST. */
export function inKubernetes(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.KUBERNETES_SERVICE_HOST?.trim());
}

/**
 * The Kubernetes guard. A file-based token store (and the local-mode HTTP
 * that serves it) holds ONE person's grant and hands it to every caller. A
 * shell and compose never set KUBERNETES_SERVICE_HOST; every pod does. So a
 * store on disk inside a cluster is refused, whatever else is configured.
 * `what` names the thing refused, for the message.
 */
export function assertNotInKubernetes(
  what: string,
  hint = "A cluster workload runs each request under the caller's own bearer token and holds no grant of its own.",
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (inKubernetes(env)) {
    throw new McpKitError(
      `${what} is refused inside Kubernetes (KUBERNETES_SERVICE_HOST is set).`,
      hint,
    );
  }
}

function intFrom(env: NodeJS.ProcessEnv, name: string, fallback: number, max?: number): number {
  return intValue(name, env[name], fallback, max);
}

/** Reads the shared server variables under `prefix`. Throws on a bad value. */
export function loadServerEnv(opts: ServerEnvOptions): ServerEnv {
  const env = opts.env ?? process.env;
  const p = opts.prefix;
  const transport = env[`${p}_TRANSPORT`]?.trim() || "stdio";
  if (transport !== "stdio" && transport !== "http") {
    throw new McpKitError(`${p}_TRANSPORT must be "stdio" or "http", got "${transport}"`);
  }
  const logLevel = (env[`${p}_LOG_LEVEL`]?.trim() || "info") as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new McpKitError(`${p}_LOG_LEVEL must be one of ${LOG_LEVELS.join("|")}`);
  }
  // Bearer is the HTTP default: a hosted server must never share one token.
  // stdio is one operator by definition, so it runs "local" whatever is set.
  const requested = env[`${p}_HTTP_AUTH`]?.trim() || "bearer";
  if (requested !== "local" && requested !== "bearer") {
    throw new McpKitError(`${p}_HTTP_AUTH must be "local" or "bearer", got "${requested}"`);
  }
  const httpAuth: ServerHttpAuth = transport === "stdio" ? "local" : requested;
  // Local HTTP serves one operator's token to every caller: never in a cluster.
  if (transport === "http" && httpAuth === "local" && inKubernetes(env)) {
    throw new McpKitError(
      `${p}_HTTP_AUTH is "local" inside a cluster (KUBERNETES_SERVICE_HOST is set). ` +
        `Local mode serves one operator's token to every caller. Set ${p}_HTTP_AUTH=bearer.`,
    );
  }
  const home = join(homedir(), opts.appDirName);
  // Learning state is process-wide, so it runs only where one operator owns
  // the process: never in bearer mode.
  const learning: LearningConfig = {
    prefix: opts.toolPrefix,
    compiledDir: env[`${p}_COMPILED_DIR`] || join(home, "compiled"),
    intentLogPath: env[`${p}_INTENT_LOG`] || join(home, "intents.jsonl"),
    compiledCap: intFrom(env, `${p}_COMPILED_CAP`, 30),
    promoteAfter: intFrom(env, `${p}_PROMOTE_AFTER`, 3),
    enabled: httpAuth !== "bearer",
  };
  const sampling = env[`${p}_ENABLE_SAMPLING`];
  return {
    transport,
    httpAuth,
    httpPort: intFrom(env, `${p}_HTTP_PORT`, opts.defaultHttpPort ?? 3000, MAX_PORT),
    logLevel,
    // Writes are OFF unless the value is exactly "true": not trimmed, not
    // TRUE, not 1. An omission or a typo leaves them off.
    writesEnabled: env[`${p}_ENABLE_WRITES`] === "true",
    writesEnvVar: `${p}_ENABLE_WRITES`,
    samplingEnabled:
      sampling === undefined || sampling.trim() === ""
        ? (opts.samplingDefault ?? false)
        : optOutFlag(sampling),
    learning,
    inKubernetes: inKubernetes(env),
  };
}
