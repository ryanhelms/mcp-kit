import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { McpKitError } from "../util/errors.js";
import { UNLABELLED } from "./appConfigSource.js";

const KEY_VAULT_REF_CONTENT_TYPE = "application/vnd.microsoft.appconfig.keyvaultref+json";
import {
  azureAppConfigClient,
  azureAppConfigWriter,
  type AppConfigClientLike,
  type AppConfigItem,
  type AppConfigWriterLike,
} from "./azureClients.js";
import { appConfigKey, developerLabel, readBootstrapEnv } from "./contract.js";
import { configCredentials } from "./credentials.js";
import { developerFromToken } from "./developer.js";
import {
  defineSettings,
  isSettingName,
  settingToString,
  validateSettings,
  type SettingSpec,
  type SettingsManifest,
} from "./manifest.js";
import { detectMode } from "./mode.js";
import { withDeadline } from "./readError.js";

/*
 * `mcp-kit-config`.
 *
 *   diff  <manifest module> --service <name>          what differs from the defaults (exit 0)
 *   diff  <manifest module> --service <name> --keys   the key gate (exit 1 on a mismatch)
 *   set   <manifest module> --service <name> NAME VALUE
 *   unset <manifest module> --service <name> NAME
 *
 * `set` and `unset` touch only the caller's own developer label, local mode
 * only, and refuse strict, secret and env-only settings. A secret is shown by
 * name only, never its value or its reference. Exit 2 is a usage or read error.
 */

export const CONFIG_CLI_USAGE = `Usage:
  mcp-kit-config diff  <manifest module> [--service <name>] [--keys] [--export <name>]
  mcp-kit-config set   <manifest module> [--service <name>] [--export <name>] <NAME> <VALUE>
  mcp-kit-config unset <manifest module> [--service <name>] [--export <name>] <NAME>

The manifest module is a built JS file exporting the defineSettings() result
(as default, "settings", or the name given to --export). The service defaults
to CONFIG_SERVICE. The store is AZURE_APPCONFIG_ENDPOINT, read with
AZURE_APPCONFIG_ACCESS_TOKEN locally or the pod's identity when deployed.`;

const READ_DEADLINE_MS = 10_000;

export interface ConfigCliIo {
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Tests: the manifest in place of importing the module. */
  loadManifest?: (path: string, exportName: string | undefined) => Promise<SettingsManifest>;
  /** Tests: fakes in place of the REST clients. */
  client?: AppConfigClientLike;
  writer?: AppConfigWriterLike;
  fetchImpl?: typeof fetch;
}

class UsageError extends Error {}

interface Parsed {
  command: "diff" | "set" | "unset";
  manifestPath: string;
  service: string | undefined;
  exportName: string | undefined;
  keys: boolean;
  rest: string[];
}

function parse(argv: readonly string[]): Parsed {
  const [command, ...args] = argv;
  if (command !== "diff" && command !== "set" && command !== "unset") {
    throw new UsageError(command ? `Unknown command ${JSON.stringify(command)}.` : "No command.");
  }
  let service: string | undefined;
  let exportName: string | undefined;
  let keys = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--service" || a === "--export") {
      const v = args[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value.`);
      if (a === "--service") service = v;
      else exportName = v;
    } else if (a === "--keys") {
      if (command !== "diff") throw new UsageError("--keys is a diff option.");
      keys = true;
    } else if (a.startsWith("--")) {
      throw new UsageError(`Unknown option ${a}.`);
    } else {
      positional.push(a);
    }
  }
  const [manifestPath, ...rest] = positional;
  if (!manifestPath) throw new UsageError("No manifest module.");
  const want = command === "diff" ? 0 : command === "set" ? 2 : 1;
  if (rest.length !== want)
    throw new UsageError(`${command} takes ${want} argument(s) after the manifest.`);
  return { command, manifestPath, service, exportName, keys, rest };
}

function isManifest(value: unknown): value is SettingsManifest {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as SettingsManifest).settings)
  );
}

async function importManifest(
  path: string,
  exportName: string | undefined,
): Promise<SettingsManifest> {
  const mod = (await import(pathToFileURL(resolve(path)).href)) as Record<string, unknown>;
  if (exportName !== undefined) {
    if (!isManifest(mod[exportName])) {
      throw new McpKitError(`${path} has no settings manifest exported as ${exportName}.`);
    }
    return mod[exportName] as SettingsManifest;
  }
  for (const name of ["default", "settings"])
    if (isManifest(mod[name])) return mod[name] as SettingsManifest;
  const found = Object.values(mod).filter(isManifest);
  if (found.length === 1) return found[0]!;
  throw new McpKitError(
    `${path} exports ${found.length === 0 ? "no" : "more than one"} settings manifest; name one with --export.`,
  );
}

const isKeyVaultRef = (item: AppConfigItem): boolean =>
  (item.contentType ?? "").toLowerCase().startsWith(KEY_VAULT_REF_CONTENT_TYPE);

const storeSourced = (s: SettingSpec) => (s.source ?? "store") === "store";

/** Runs the CLI and returns its exit code. Never prints a secret value or a token. */
export async function runConfigCli(argv: readonly string[], io: ConfigCliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((l: string) => process.stdout.write(l + "\n"));
  const err = io.err ?? ((l: string) => process.stderr.write(l + "\n"));
  let parsed: Parsed;
  try {
    parsed = parse(argv);
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    err(CONFIG_CLI_USAGE);
    return 2;
  }
  try {
    return await run(parsed, env, out, io);
  } catch (e) {
    // Messages here are the kit's own (McpKitError, ConfigReadError), which
    // never carry a value, a token or a URL with credentials.
    err(
      e instanceof McpKitError
        ? e.message
        : `mcp-kit-config failed: ${(e as Error)?.name ?? "error"}`,
    );
    return 2;
  }
}

async function run(
  p: Parsed,
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  io: ConfigCliIo,
): Promise<number> {
  const service = p.service ?? env.CONFIG_SERVICE?.trim();
  if (!service) throw new McpKitError("No service: pass --service or set CONFIG_SERVICE.");
  const detected = detectMode(env);
  if (p.command !== "diff" && detected.mode !== "local") {
    throw new McpKitError(
      `${p.command} is refused when deployed: a deployed store has no developer labels, and its values are Terraform's.`,
    );
  }
  const bootstrap = readBootstrapEnv({ ...env, CONFIG_SERVICE: service }, service);
  if (bootstrap.endpoint === undefined)
    throw new McpKitError("AZURE_APPCONFIG_ENDPOINT is not set.");
  // defineSettings() again: a hand-written manifest gets the same checks.
  const manifest = defineSettings(
    (await (io.loadManifest ?? importManifest)(p.manifestPath, p.exportName)).settings,
  );
  const specs = new Map(manifest.settings.map((s) => [s.name, s]));
  const developer =
    detected.mode === "local" && bootstrap.appConfigAccessToken !== undefined
      ? developerFromToken(bootstrap.appConfigAccessToken, "local")
      : undefined;
  const credential = () => {
    const c = configCredentials(bootstrap, detected.mode, { env }).appConfiguration;
    if (!c)
      throw new McpKitError(
        "No App Configuration credential: AZURE_APPCONFIG_ACCESS_TOKEN is not set.",
      );
    return c;
  };

  if (p.command === "set" || p.command === "unset") {
    const name = p.rest[0]!;
    const spec = specs.get(name);
    if (!spec) throw new McpKitError(`${name} is not a setting in the manifest.`);
    if (spec.strict)
      throw new McpKitError(`${name} is strict: its value is Terraform's, and a label is ignored.`);
    if (spec.secret) throw new McpKitError(`${name} is a secret: a label is ignored for it.`);
    if (!storeSourced(spec)) throw new McpKitError(`${name} is env-only and has no store key.`);
    if (developer === undefined) {
      throw new McpKitError(
        "No developer: AZURE_APPCONFIG_ACCESS_TOKEN is missing or has no oid claim.",
      );
    }
    if (p.command === "set") {
      const check = validateSettings({ settings: [spec] }, { [name]: p.rest[1] }, { from: "env" });
      if (!check.ok) throw new McpKitError(check.problems.map((x) => x.message).join("; "));
    }
    const writer =
      io.writer ??
      azureAppConfigWriter(
        bootstrap.endpoint,
        credential(),
        io.fetchImpl ? { fetchImpl: io.fetchImpl } : {},
      );
    const key = appConfigKey(service, name);
    const label = developerLabel(developer);
    await withDeadline(READ_DEADLINE_MS, undefined, (signal) =>
      p.command === "set"
        ? writer.setSetting({ key, label, value: p.rest[1]!, signal })
        : writer.deleteSetting({ key, label, signal }),
    );
    out(`${p.command === "set" ? "Set" : "Removed"} ${name} at label ${label}.`);
    return 0;
  }

  // diff
  const client =
    io.client ??
    azureAppConfigClient(
      bootstrap.endpoint,
      credential(),
      io.fetchImpl ? { fetchImpl: io.fetchImpl } : {},
    );
  const prefix = `${service}/`;
  const list = (labelFilter: string) =>
    withDeadline(READ_DEADLINE_MS, undefined, async (signal) => {
      const items: AppConfigItem[] = [];
      for await (const item of client.listSettings({
        keyFilter: `${prefix}*`,
        labelFilter,
        signal,
      })) {
        if (item.key.startsWith(prefix)) items.push(item);
      }
      return items;
    });
  const shared = (await list(UNLABELLED)).filter((i) => !i.label);
  const sharedByName = new Map(shared.map((i) => [i.key.slice(prefix.length), i]));

  if (p.keys) {
    const missing = manifest.settings
      .filter((s) => storeSourced(s) && !sharedByName.has(s.name))
      .map((s) => s.name);
    const extra = [...sharedByName.keys()].filter((n) => {
      const spec = specs.get(n);
      return !spec || !storeSourced(spec);
    });
    for (const n of missing) out(`missing: ${prefix}${n} (a store setting with no shared key)`);
    for (const n of extra) out(`extra: ${prefix}${n} (a shared key no store setting names)`);
    if (missing.length || extra.length) return 1;
    out(`keys: ${shared.length} shared keys under ${prefix} match the manifest.`);
    return 0;
  }

  const show = (spec: SettingSpec, item: AppConfigItem): string => {
    // A reference's target is never printed, whatever the setting's declared type.
    if (isKeyVaultRef(item)) return "<key vault reference>";
    if (spec.secret) return "(secret, not shown)";
    const raw = item.value ?? "";
    const v = validateSettings({ settings: [spec] }, { [spec.name]: raw }, { from: "store" });
    if (!v.ok) return `invalid: ${v.problems.map((x) => x.message).join("; ")}`;
    const value = v.values[spec.name];
    return value === undefined ? "(unset)" : JSON.stringify(settingToString(spec, value));
  };
  const defaultOf = (spec: SettingSpec) =>
    spec.default === undefined
      ? "no default"
      : `default ${JSON.stringify(settingToString(spec, spec.default))}`;

  out(`Store values for ${service} that differ from the manifest defaults:`);
  let changed = 0;
  for (const spec of manifest.settings) {
    if (!storeSourced(spec)) continue;
    const item = sharedByName.get(spec.name);
    if (!item) continue;
    if (spec.secret) {
      out(`  ${spec.name}  set (secret, not shown)`);
      changed++;
      continue;
    }
    const v = validateSettings(
      { settings: [spec] },
      { [spec.name]: item.value ?? "" },
      { from: "store" },
    );
    const value = v.values[spec.name];
    // A blank value is the default (or unset): nothing differs.
    const same =
      value === undefined ||
      (spec.default !== undefined &&
        settingToString(spec, value) === settingToString(spec, spec.default));
    if (v.ok && same) continue;
    out(`  ${spec.name}  ${show(spec, item)}  (${defaultOf(spec)})`);
    changed++;
  }
  if (changed === 0) out("  none");

  if (detected.mode === "local") {
    if (developer === undefined) {
      out("No developer (no token with an oid): developer overrides not read.");
    } else {
      const label = developerLabel(developer);
      const mine = (await list(label)).filter((i) => i.label === label);
      out(`Your overrides at label ${label}:`);
      for (const item of mine) {
        const name = item.key.slice(prefix.length);
        const spec = isSettingName(name) ? specs.get(name) : undefined;
        if (!spec) out(`  ${name}  (not a setting in the manifest)`);
        else if (spec.strict || spec.secret)
          out(`  ${name}  (ignored: ${spec.strict ? "strict" : "secret"})`);
        else {
          const sharedItem = sharedByName.get(name);
          out(
            `  ${name}  ${show(spec, item)}  (shared ${sharedItem ? show(spec, sharedItem) : "missing"})`,
          );
        }
      }
      if (mine.length === 0) out("  none");
    }
  }
  return 0;
}
