import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { McpKitError } from "../util/errors.js";
import { inKubernetes } from "../util/serverEnv.js";

/*
 * This machine's store for localhost-only secrets, so a
 * server's dev scripts read one without copying the logic. The stores and
 * naming below are the documented contract, so other tools can share them:
 *
 *   macOS    Keychain, generic password, service `mcp-kit-dev`, account = name
 *   Windows  Credential Manager, generic credential `mcp-kit-dev:<name>`
 *   Linux    Secret Service through `secret-tool`, service=mcp-kit-dev account=<name>;
 *            without it, a JSON file at ~/.config/mcp-kit/local-secrets, mode 600
 *
 * MCP_KIT_DEV_SECRET_BACKEND=file (with MCP_KIT_DEV_SECRET_FILE) picks the file on
 * any OS. A value never travels in argv: it goes on stdin. Nothing here logs
 * or prints a value. Every function refuses in Kubernetes: a pod has no
 * machine store, and a local-only path must not run there.
 */

export const MACHINE_SECRET_SERVICE = "mcp-kit-dev";
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The machine-store entry holding a service's local Redis password. */
export function configRedisPasswordName(service: string): string {
  const name = `config-redis-local-${service}-password`;
  checkName(name);
  return name;
}

export type RunCommand = (cmd: string, args: readonly string[], input?: string) => string;

export interface MachineSecretBackend {
  kind: string;
  get(name: string): string | undefined;
  set(name: string, value: string): void;
  delete(name: string): boolean;
}

export interface MachineSecretOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Tests: a backend in place of the one this machine would use. */
  backend?: MachineSecretBackend;
}

function checkName(name: string): void {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new McpKitError(
      `A machine secret name is lower-case letters, digits and hyphens, got ${JSON.stringify(name)}.`,
    );
  }
}

function checkValue(name: string, value: string): void {
  if (typeof value !== "string" || value.length === 0)
    throw new McpKitError(`${name}: empty value.`);
  if (/[\r\n\0]/.test(value))
    throw new McpKitError(`${name}: the value contains a line break or NUL.`);
}

const defaultRun: RunCommand = (cmd, args, input) =>
  execFileSync(cmd, args as string[], {
    encoding: "utf8",
    input: input ?? "",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 15_000,
  });

const notFound = (e: unknown) => {
  const x = e as { status?: unknown; stderr?: unknown };
  return x?.status === 44 || /could not be found|not found/i.test(String(x?.stderr ?? ""));
};

export function keychainBackend(run: RunCommand = defaultRun): MachineSecretBackend {
  const S = MACHINE_SECRET_SERVICE;
  return {
    kind: "macOS Keychain",
    get(name) {
      try {
        return run("security", ["find-generic-password", "-s", S, "-a", name, "-w"]).replace(
          /\n$/,
          "",
        );
      } catch (e) {
        if (notFound(e)) return undefined;
        throw e;
      }
    },
    set(name, value) {
      // `security -i` reads its command from stdin; -X takes the value as hex.
      const hex = Buffer.from(value, "utf8").toString("hex");
      const out = run(
        "security",
        ["-i"],
        `add-generic-password -U -s ${S} -a ${name} -l ${S}:${name} -X ${hex}\n`,
      );
      if (/error|usage/i.test(out))
        throw new McpKitError(`security add-generic-password failed for ${name}.`);
    },
    delete(name) {
      try {
        run("security", ["delete-generic-password", "-s", S, "-a", name]);
        return true;
      } catch (e) {
        if (notFound(e)) return false;
        throw e;
      }
    },
  };
}

/* PowerShell over the Win32 Cred* API: the value goes on stdin. */
const PS_CRED = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class McpKitCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize;
    public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName; }
  [DllImport("advapi32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredReadW(string t, int ty, int f, out IntPtr c);
  [DllImport("advapi32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredWriteW(ref CREDENTIAL c, int f);
  [DllImport("advapi32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredDeleteW(string t, int ty, int f);
  [DllImport("advapi32")] static extern void CredFree(IntPtr p);
  public static string Read(string t) { IntPtr p; if (!CredReadW(t, 1, 0, out p)) return null;
    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    var s = Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2); CredFree(p); return s; }
  public static void Write(string t, string v) { var b = Encoding.Unicode.GetBytes(v); var c = new CREDENTIAL();
    c.Type = 1; c.TargetName = t; c.UserName = "mcp-kit-dev"; c.Persist = 2; c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(b.Length); Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
    try { if (!CredWriteW(ref c, 0)) throw new Exception("CredWrite failed " + Marshal.GetLastWin32Error()); } finally { Marshal.FreeHGlobal(c.CredentialBlob); } }
  public static bool Delete(string t) { return CredDeleteW(t, 1, 0); }
}
'@
`;

export function credentialManagerBackend(run: RunCommand = defaultRun): MachineSecretBackend {
  const args = (body: string) => [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(PS_CRED + body, "utf16le").toString("base64"),
  ];
  const target = (name: string) => `${MACHINE_SECRET_SERVICE}:${name}`;
  return {
    kind: "Windows Credential Manager",
    get(name) {
      try {
        const out = run(
          "powershell.exe",
          args(
            `$v=[McpKitCred]::Read('${target(name)}'); if ($v -eq $null) { exit 3 }; [Console]::Out.Write($v)\n`,
          ),
          "",
        );
        return out === "" ? undefined : out;
      } catch (e) {
        if ((e as { status?: unknown })?.status === 3) return undefined;
        throw e;
      }
    },
    set(name, value) {
      run(
        "powershell.exe",
        args(`$v=[Console]::In.ReadToEnd(); [McpKitCred]::Write('${target(name)}', $v)`),
        value,
      );
    },
    delete(name) {
      return /True/.test(
        run(
          "powershell.exe",
          args(`[Console]::Out.Write([McpKitCred]::Delete('${target(name)}'))\n`),
          "",
        ),
      );
    },
  };
}

export function secretToolBackend(run: RunCommand = defaultRun): MachineSecretBackend {
  const S = MACHINE_SECRET_SERVICE;
  const get = (name: string) => {
    try {
      const v = run("secret-tool", ["lookup", "service", S, "account", name]);
      return v === "" ? undefined : v.replace(/\n$/, "");
    } catch (e) {
      if ((e as { status?: unknown })?.status === 1) return undefined;
      throw e;
    }
  };
  return {
    kind: "Secret Service (secret-tool)",
    get,
    set(name, value) {
      run(
        "secret-tool",
        ["store", "--label", `${S}:${name}`, "service", S, "account", name],
        value,
      );
    },
    delete(name) {
      const had = get(name) !== undefined;
      run("secret-tool", ["clear", "service", S, "account", name]);
      return had;
    },
  };
}

export const DEFAULT_MACHINE_SECRET_FILE = join(homedir(), ".config", "mcp-kit", "local-secrets");

export function fileBackend(path: string = DEFAULT_MACHINE_SECRET_FILE): MachineSecretBackend {
  const read = (): Record<string, string> => {
    if (!existsSync(path)) return {};
    if (process.platform !== "win32" && statSync(path).mode & 0o077) {
      throw new McpKitError(
        "The local secrets file is readable by others; refusing to read it. chmod 600 it (default ~/.config/mcp-kit/local-secrets).",
      );
    }
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  };
  const write = (data: Record<string, string>) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    chmodSync(path, 0o600);
  };
  return {
    kind: "local secrets file",
    get: (name) => {
      const v = read()[name];
      return typeof v === "string" ? v : undefined;
    },
    set(name, value) {
      write({ ...read(), [name]: value });
    },
    delete(name) {
      const d = read();
      if (!(name in d)) return false;
      delete d[name];
      write(d);
      return true;
    },
  };
}

function onPath(bin: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where.exe" : "which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The store this machine uses, or the file when MCP_KIT_DEV_SECRET_BACKEND=file. */
export function machineSecretBackend(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): MachineSecretBackend {
  const forced = (env.MCP_KIT_DEV_SECRET_BACKEND ?? "").trim();
  if (forced === "file")
    return fileBackend(env.MCP_KIT_DEV_SECRET_FILE || DEFAULT_MACHINE_SECRET_FILE);
  if (forced)
    throw new McpKitError(
      'MCP_KIT_DEV_SECRET_BACKEND names no backend; the only override is "file".',
    );
  if (platform === "darwin") return keychainBackend();
  if (platform === "win32") return credentialManagerBackend();
  if (onPath("secret-tool")) return secretToolBackend();
  return fileBackend(env.MCP_KIT_DEV_SECRET_FILE || DEFAULT_MACHINE_SECRET_FILE);
}

function backendFor(
  what: string,
  name: string,
  options: MachineSecretOptions,
): MachineSecretBackend {
  const env = options.env ?? process.env;
  if (inKubernetes(env)) {
    throw new McpKitError(
      `${what} is refused inside Kubernetes (KUBERNETES_SERVICE_HOST is set).`,
      "A machine secret is a localhost-only store; a pod reads its secrets from its own vault.",
    );
  }
  checkName(name);
  return options.backend ?? machineSecretBackend(env, options.platform);
}

/** Reads one machine-local secret, or undefined when there is none. Never logs it. */
export function machineSecret(
  name: string,
  options: MachineSecretOptions = {},
): string | undefined {
  return backendFor("machineSecret", name, options).get(name);
}

/** Writes one machine-local secret. The value goes to the store on stdin, never in argv. */
export function setMachineSecret(
  name: string,
  value: string,
  options: MachineSecretOptions = {},
): void {
  const backend = backendFor("setMachineSecret", name, options);
  checkValue(name, value);
  backend.set(name, value);
}

/** Removes one machine-local secret. True when there was one. */
export function deleteMachineSecret(name: string, options: MachineSecretOptions = {}): boolean {
  return backendFor("deleteMachineSecret", name, options).delete(name);
}
