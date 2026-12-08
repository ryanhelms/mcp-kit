import { McpKitError } from "../util/errors.js";
import { inKubernetes } from "../util/serverEnv.js";

/*
 * The one place that decides local versus deployed. Every
 * local-only feature of the configuration loader (developer labels, token
 * credentials, self-provisioned Redis) asks this function and nothing else,
 * and nothing in src/config reads KUBERNETES_SERVICE_HOST directly.
 *
 * The signal is the one the kit already trusts: every pod has
 * KUBERNETES_SERVICE_HOST, a shell and compose never set it.
 */

/** The environments a deployed service may name with ENVIRONMENT. */
export const DEPLOYED_ENVIRONMENTS = ["dev", "int", "prod"] as const;
export type DeployedEnvironment = (typeof DEPLOYED_ENVIRONMENTS)[number];
/** Every environment a configuration record can belong to. */
export type ConfigEnvironment = "local" | DeployedEnvironment;
export const CONFIG_ENVIRONMENTS: readonly ConfigEnvironment[] = [
  "local",
  ...DEPLOYED_ENVIRONMENTS,
];

export type ConfigMode = "local" | "deployed";

/** Something the caller should log once at start; detectMode itself writes nothing. */
export interface ModeNotice {
  /** debug: ENVIRONMENT ignored on a laptop with no store. */
  level: "debug" | "warn" | "error";
  message: string;
}

export type DetectedMode =
  | {
      /** No KUBERNETES_SERVICE_HOST: a laptop, compose, or the stdio plugin. */
      mode: "local";
      environment: "local";
      /** Always true locally: the loader runs its chain, which may end at env. */
      adopted: true;
      /** AZURE_APPCONFIG_ENDPOINT is set (and not blank). */
      storeConfigured: boolean;
      /** Debug only: ENVIRONMENT was set to something else and ignored, with no store. */
      notice?: ModeNotice;
    }
  | {
      /** In a cluster, with a store endpoint and a valid ENVIRONMENT. */
      mode: "deployed";
      environment: DeployedEnvironment;
      adopted: true;
      storeConfigured: true;
      notice?: undefined;
    }
  | {
      /**
       * In a cluster with no store endpoint: today's dev and int. The loader
       * skips the store and Redis and reads environment variables exactly as
       * the service does without it.
       */
      mode: "deployed";
      /** ENVIRONMENT when it names a deployed environment, else undefined. */
      environment: DeployedEnvironment | undefined;
      adopted: false;
      storeConfigured: false;
      /** warn normally; error when ENVIRONMENT is set, a half-configured deployment. */
      notice: ModeNotice;
    };

function trimmed(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

function isDeployedEnvironment(value: string | undefined): value is DeployedEnvironment {
  return (DEPLOYED_ENVIRONMENTS as readonly string[]).includes(value ?? "");
}

/**
 * Works out whether this process is local or deployed, and whether the
 * configuration store is switched on for it. Pure: it reads only `env` and
 * throws on a configuration that must not start.
 *
 * - No KUBERNETES_SERVICE_HOST: local. ENVIRONMENT is not needed; if set to
 *   anything but "local" it is refused when a store endpoint is set, so a
 *   laptop can never pass for dev; with no endpoint it is ignored with a
 *   debug note, because it decides nothing there.
 * - In a cluster with AZURE_APPCONFIG_ENDPOINT set: ENVIRONMENT must be dev,
 *   int or prod. Missing, empty, "local" or anything else is refused.
 * - In a cluster with no endpoint (a blank one counts as unset): not adopted,
 *   never refused, whatever ENVIRONMENT holds. The caller logs `notice`.
 */
export function detectMode(env: NodeJS.ProcessEnv = process.env): DetectedMode {
  const endpoint = trimmed(env.AZURE_APPCONFIG_ENDPOINT);
  const environment = trimmed(env.ENVIRONMENT);

  if (!inKubernetes(env)) {
    // With no store, ENVIRONMENT exported in a laptop shell
    // (a plugin user with ENVIRONMENT=dev) means nothing here: ignore it.
    if (environment !== undefined && environment !== "local" && endpoint === undefined) {
      return {
        mode: "local",
        environment: "local",
        adopted: true,
        storeConfigured: false,
        notice: {
          level: "debug",
          message: `ENVIRONMENT is "${environment}" outside Kubernetes with no configuration store; ignored, this is the local environment.`,
        },
      };
    }
    if (environment !== undefined && environment !== "local") {
      throw new McpKitError(
        `ENVIRONMENT is "${environment}" outside Kubernetes (KUBERNETES_SERVICE_HOST is not set).`,
        'A laptop, compose or the stdio plugin is always the "local" environment. Unset ENVIRONMENT or set it to "local".',
      );
    }
    return {
      mode: "local",
      environment: "local",
      adopted: true,
      storeConfigured: endpoint !== undefined,
    };
  }

  if (endpoint === undefined) {
    const halfConfigured = environment !== undefined;
    return {
      mode: "deployed",
      environment: isDeployedEnvironment(environment) ? environment : undefined,
      adopted: false,
      storeConfigured: false,
      notice: halfConfigured
        ? {
            level: "error",
            message:
              "ENVIRONMENT is set but AZURE_APPCONFIG_ENDPOINT is not: a half-configured deployment. " +
              "Configuration is read from environment variables only.",
          }
        : {
            level: "warn",
            message:
              "No AZURE_APPCONFIG_ENDPOINT in this cluster: the configuration store is not switched on " +
              "here. Configuration is read from environment variables only.",
          },
    };
  }

  if (!isDeployedEnvironment(environment)) {
    throw new McpKitError(
      environment === undefined
        ? "ENVIRONMENT is not set in Kubernetes, and AZURE_APPCONFIG_ENDPOINT is."
        : `ENVIRONMENT is "${environment}" in Kubernetes, and AZURE_APPCONFIG_ENDPOINT is set.`,
      `With the configuration store switched on, the chart must set ENVIRONMENT to one of ${DEPLOYED_ENVIRONMENTS.join(", ")}.`,
    );
  }
  return { mode: "deployed", environment, adopted: true, storeConfigured: true };
}
