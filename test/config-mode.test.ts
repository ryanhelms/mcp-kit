import { describe, expect, it } from "vitest";
import { detectMode, readBootstrapEnv } from "../src/config/index.js";

/*
 * detectMode is the one place that decides local versus
 * deployed. Every local-only feature (developer labels, token credentials,
 * self-provisioned Redis) asks it, so its rules are pinned here.
 */

const K8S = { KUBERNETES_SERVICE_HOST: "10.0.0.1" };
const ENDPOINT = { AZURE_APPCONFIG_ENDPOINT: "https://appcs-example-local.azconfig.io" };

describe("detectMode on a laptop (no KUBERNETES_SERVICE_HOST)", () => {
  it("is local with no setting at all", () => {
    expect(detectMode({})).toEqual({
      mode: "local",
      environment: "local",
      adopted: true,
      storeConfigured: false,
    });
  });

  it("is local with ENVIRONMENT=local, and an empty ENVIRONMENT counts as unset", () => {
    expect(detectMode({ ENVIRONMENT: "local" })).toMatchObject({ mode: "local" });
    expect(detectMode({ ENVIRONMENT: "  " })).toMatchObject({ mode: "local" });
  });

  it("reports the store as configured when an endpoint is set", () => {
    expect(detectMode({ ...ENDPOINT })).toMatchObject({ mode: "local", storeConfigured: true });
  });

  it("treats a whitespace-only KUBERNETES_SERVICE_HOST as a laptop, as inKubernetes does", () => {
    expect(detectMode({ KUBERNETES_SERVICE_HOST: " " })).toMatchObject({ mode: "local" });
  });

  it.each(["dev", "int", "prod", "DEV", "staging"])(
    "With no endpoint, ignores ENVIRONMENT=%s (a laptop shell), with a debug note",
    (value) => {
      const r = detectMode({ ENVIRONMENT: value });
      expect(r).toMatchObject({ mode: "local", environment: "local", storeConfigured: false });
      expect(r.notice?.level).toBe("debug");
      expect(r.notice?.message).toMatch(/ENVIRONMENT/);
    },
  );

  it.each(["dev", "int", "prod", "DEV", "staging"])(
    "with an endpoint set, still refuses ENVIRONMENT=%s",
    (value) => {
      expect(() => detectMode({ ENVIRONMENT: value, ...ENDPOINT })).toThrow(/ENVIRONMENT/);
    },
  );

  it("no note when ENVIRONMENT is unset or local", () => {
    expect(detectMode({}).notice).toBeUndefined();
    expect(detectMode({ ENVIRONMENT: "local" }).notice).toBeUndefined();
  });
});

describe("detectMode in Kubernetes with a store endpoint", () => {
  it.each(["dev", "int", "prod"] as const)("ENVIRONMENT=%s is deployed and adopted", (value) => {
    expect(detectMode({ ...K8S, ...ENDPOINT, ENVIRONMENT: value })).toEqual({
      mode: "deployed",
      environment: value,
      adopted: true,
      storeConfigured: true,
    });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["whitespace", "  "],
    ["local", "local"],
    ["unknown", "staging"],
  ])("refuses to start when ENVIRONMENT is %s", (_label, value) => {
    const env: NodeJS.ProcessEnv = { ...K8S, ...ENDPOINT };
    if (value !== undefined) env.ENVIRONMENT = value;
    expect(() => detectMode(env)).toThrow(/ENVIRONMENT/);
  });
});

describe("detectMode in Kubernetes with no store endpoint (today's dev and int)", () => {
  it("is not adopted and does not throw with no ENVIRONMENT", () => {
    const result = detectMode({ ...K8S });
    expect(result).toMatchObject({
      mode: "deployed",
      adopted: false,
      storeConfigured: false,
      environment: undefined,
    });
    expect(result.notice?.level).toBe("warn");
  });

  it("treats an empty or whitespace endpoint as unset", () => {
    for (const endpoint of ["", "   "]) {
      expect(detectMode({ ...K8S, AZURE_APPCONFIG_ENDPOINT: endpoint })).toMatchObject({
        mode: "deployed",
        adopted: false,
        storeConfigured: false,
      });
    }
  });

  it("is not adopted with ENVIRONMENT=dev, and says so at error level", () => {
    const result = detectMode({ ...K8S, ENVIRONMENT: "dev" });
    expect(result).toMatchObject({ mode: "deployed", adopted: false, environment: "dev" });
    expect(result.notice?.level).toBe("error");
    expect(result.notice?.message).toMatch(/AZURE_APPCONFIG_ENDPOINT/);
  });

  it("never throws without an endpoint, whatever ENVIRONMENT holds", () => {
    for (const value of ["local", "staging", ""]) {
      expect(detectMode({ ...K8S, ENVIRONMENT: value })).toMatchObject({ adopted: false });
    }
  });
});

describe("readBootstrapEnv", () => {
  it("reads the bootstrap variables, trimming and dropping empty values", () => {
    const boot = readBootstrapEnv(
      {
        AZURE_APPCONFIG_ENDPOINT: " https://x.azconfig.io ",
        CONFIG_REDIS_URL: "",
        ENVIRONMENT: "local",
        AZURE_APPCONFIG_ACCESS_TOKEN: "a",
        AZURE_KEYVAULT_ACCESS_TOKEN: "  ",
      },
      "acme-mcp",
    );
    expect(boot).toEqual({
      endpoint: "https://x.azconfig.io",
      redisUrl: undefined,
      service: "acme-mcp",
      environment: "local",
      appConfigAccessToken: "a",
      keyVaultAccessToken: undefined,
    });
  });

  it("lets CONFIG_SERVICE override the server's default name", () => {
    expect(readBootstrapEnv({ CONFIG_SERVICE: "acme-agent" }, "x").service).toBe("acme-agent");
  });

  it("rejects a service name that could escape its key prefix", () => {
    expect(() => readBootstrapEnv({ CONFIG_SERVICE: "a/b" }, "x")).toThrow(/CONFIG_SERVICE/);
    expect(() => readBootstrapEnv({}, "Bad:Name")).toThrow(/service/);
  });
});
