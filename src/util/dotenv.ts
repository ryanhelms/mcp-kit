import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Options for {@link loadDotenv}. */
export interface LoadDotenvOptions {
  /** The file. Default `<cwd>/.env`. */
  path?: string;
  /**
   * Only these keys are taken from the file; every other key is ignored and
   * reported in `ignored`. Default: every key, as before.
   *
   * An MCP client often starts a stdio server with the open workspace as its
   * cwd, so `.env` there is not necessarily the operator's file. Without an
   * allow-list it can set any variable the server reads (GHSA-9w34-3f56-vwmh). Name the few a `.env` is documented for.
   */
  allow?: readonly string[];
  /** Write into this object instead of process.env (tests). */
  env?: NodeJS.ProcessEnv;
}

/** What {@link loadDotenv} did. Key names only, never values. */
export interface LoadDotenvResult {
  /** Keys set from the file. */
  applied: string[];
  /** Keys in the file refused by `allow`. */
  ignored: string[];
}

/**
 * Minimal .env loader — `KEY=VALUE` lines, `#` comments (whole-line and
 * inline), optional surrounding quotes, optional `export ` prefix. Duplicate
 * keys are last-wins and existing process.env values always win over the file,
 * both dotenv conventions. Avoids a dependency for 30 lines.
 */
export function loadDotenv(pathOrOptions?: string | LoadDotenvOptions): LoadDotenvResult {
  const options: LoadDotenvOptions =
    typeof pathOrOptions === "string" ? { path: pathOrOptions } : (pathOrOptions ?? {});
  const path = options.path ?? resolve(process.cwd(), ".env");
  const env = options.env ?? process.env;
  const allow = options.allow === undefined ? undefined : new Set(options.allow);
  const result: LoadDotenvResult = { applied: [], ignored: [] };
  if (!existsSync(path)) return result;
  // Collect first, assign second. Assigning as we go made the FIRST occurrence
  // of a duplicate key win, because the second one then saw its own key
  // already present in process.env and skipped itself.
  const parsed = new Map<string, string>();
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    // `export KEY=value` is a valid .env line (it lets the file be sourced by
    // a shell); the key is KEY, not "export KEY".
    const key = line
      .slice(0, eq)
      .trim()
      .replace(/^export\s+/, "");
    if (!key) continue;
    parsed.set(key, parseValue(line.slice(eq + 1)));
  }
  for (const [key, value] of parsed) {
    if (allow && !allow.has(key)) {
      result.ignored.push(key);
      continue;
    }
    if (key in env) continue;
    env[key] = value;
    result.applied.push(key);
  }
  return result;
}

/**
 * Unquoted values end at the first whitespace-preceded `#`, so
 * `SOME_MCP_ENABLE_SAMPLING=false # off` is `"false"` and not
 * `"false # off"` — which, compared against `"false"`, would fail open and
 * leave sampling enabled. A `#` with no leading whitespace is data
 * (`SECRET=ab#cd`), and quoted values are taken verbatim.
 */
function parseValue(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    // Unterminated quote: treat the line literally rather than swallowing it.
    if (end > 0) return value.slice(1, end);
  }
  if (value.startsWith("#")) return "";
  const comment = value.search(/\s#/);
  return comment === -1 ? value : value.slice(0, comment).trim();
}
