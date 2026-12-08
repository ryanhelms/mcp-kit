import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MACHINE_SECRET_SERVICE,
  configRedisPasswordName,
  credentialManagerBackend,
  deleteMachineSecret,
  fileBackend,
  keychainBackend,
  machineSecret,
  secretToolBackend,
  setMachineSecret,
  type RunCommand,
} from "../src/dev/index.js";

/*
 * The machine-local secret store. The round trip uses this
 * OS's real store with a throwaway entry, removed in a `finally`. The value
 * is random and never printed.
 */

const K8S = { KUBERNETES_SERVICE_HOST: "10.0.0.1" };

describe("machineSecret on this machine's store", () => {
  it("reads what setMachineSecret wrote, then the entry is removed", () => {
    const name = `mcp-kit-test-${randomBytes(6).toString("hex")}`;
    const value = randomBytes(18).toString("base64url");
    // CI forces nothing: the round trip runs on whatever this OS selects.
    const env = { ...process.env };
    delete env.KUBERNETES_SERVICE_HOST;
    try {
      expect(machineSecret(name, { env })).toBeUndefined();
      setMachineSecret(name, value, { env });
      expect(machineSecret(name, { env }) === value).toBe(true);
    } finally {
      deleteMachineSecret(name, { env });
    }
    expect(machineSecret(name, { env })).toBeUndefined();
  });

  it("all three refuse in Kubernetes", () => {
    expect(() => machineSecret("x", { env: K8S })).toThrow(/refused inside Kubernetes/);
    expect(() => setMachineSecret("x", "v", { env: K8S })).toThrow(/refused inside Kubernetes/);
    expect(() => deleteMachineSecret("x", { env: K8S })).toThrow(/refused inside Kubernetes/);
  });

  it("refuses a name outside the documented form and a value with a line break", () => {
    const env = {};
    expect(() => machineSecret("Bad Name", { env })).toThrow(/lower-case/);
    const file = fileBackend(join(mkdtempSync(join(tmpdir(), "ms-")), "s"));
    expect(() => setMachineSecret("ok-name", "a\nb", { env, backend: file })).toThrow(/line break/);
  });
});

describe("the documented contract (service mcp-kit-dev), shared with other tools", () => {
  it("names the Redis password entry config-redis-local-<service>-password", () => {
    expect(configRedisPasswordName("acme-mcp")).toBe("config-redis-local-acme-mcp-password");
    expect(MACHINE_SECRET_SERVICE).toBe("mcp-kit-dev");
  });

  /** Records each call; answers as a store holding `held`. */
  const recorder = (answer: (cmd: string, args: readonly string[]) => string) => {
    const calls: { cmd: string; args: readonly string[]; input?: string }[] = [];
    const run: RunCommand = (cmd, args, input) => {
      calls.push({ cmd, args, ...(input === undefined ? {} : { input }) });
      return answer(cmd, args);
    };
    return { run, calls };
  };
  const VALUE = "the-VALUE-under-test";

  it("macOS: service mcp-kit-dev, account = name, the value on stdin as hex, never in argv", () => {
    const r = recorder(() => "");
    const b = keychainBackend(r.run);
    b.set("my-entry", VALUE);
    b.get("my-entry");
    expect(r.calls[0]!.args).toEqual(["-i"]);
    expect(r.calls[0]!.input).toContain(
      `-s mcp-kit-dev -a my-entry -l mcp-kit-dev:my-entry -X ${Buffer.from(VALUE).toString("hex")}`,
    );
    expect(r.calls[1]!.args).toEqual([
      "find-generic-password",
      "-s",
      "mcp-kit-dev",
      "-a",
      "my-entry",
      "-w",
    ]);
    for (const c of r.calls) expect(c.args.join(" ")).not.toContain(VALUE);
  });

  it("Windows: target mcp-kit-dev:<name>, the value on stdin", () => {
    const r = recorder(() => "");
    credentialManagerBackend(r.run).set("my-entry", VALUE);
    const script = Buffer.from(r.calls[0]!.args.at(-1)!, "base64").toString("utf16le");
    expect(script).toContain("[McpKitCred]::Write('mcp-kit-dev:my-entry', $v)");
    expect(r.calls[0]!.input).toBe(VALUE);
    expect(script).not.toContain(VALUE);
  });

  it("Linux: secret-tool with service=mcp-kit-dev account=<name>, the value on stdin", () => {
    const r = recorder(() => "");
    secretToolBackend(r.run).set("my-entry", VALUE);
    expect(r.calls[0]!.args).toEqual([
      "store",
      "--label",
      "mcp-kit-dev:my-entry",
      "service",
      "mcp-kit-dev",
      "account",
      "my-entry",
    ]);
    expect(r.calls[0]!.input).toBe(VALUE);
  });

  it("file fallback: mode 600, and refused when readable by others", () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-"));
    try {
      const path = join(dir, "local-secrets");
      const b = fileBackend(path);
      b.set("my-entry", VALUE);
      expect(b.get("my-entry")).toBe(VALUE);
      if (process.platform !== "win32") {
        expect(statSync(path).mode & 0o777).toBe(0o600);
        writeFileSync(path, "{}");
        chmodSync(path, 0o644);
        expect(() => b.get("my-entry")).toThrow(/readable by others/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("MCP_KIT_DEV_SECRET_BACKEND=file selects the file on any OS", () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-"));
    try {
      const env = { MCP_KIT_DEV_SECRET_BACKEND: "file", MCP_KIT_DEV_SECRET_FILE: join(dir, "s") };
      setMachineSecret("my-entry", VALUE, { env });
      expect(machineSecret("my-entry", { env })).toBe(VALUE);
      expect(
        machineSecret("my-entry", { env: { ...env, MCP_KIT_DEV_SECRET_FILE: join(dir, "t") } }),
      ).toBe(undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
