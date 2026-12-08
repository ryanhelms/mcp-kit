# Where a service's configuration comes from

This is the contract for the kit's configuration loader. It is
written for three readers: whoever writes the App Configuration store and its
keys in Terraform, whoever moves a service onto the loader, and whoever runs
that service on a laptop. Read it before you start; you should not need the
loader's code.

**What it exports.** `@ryanhelms/mcp-kit/config` exports mode detection, the
manifest and its validation, the naming helpers, the bootstrap variables, the
Redis record and the error taxonomy; the App Configuration read, developer
labels, Key Vault references and the credentials
([Reading the store](#reading-the-store)); and `loadServiceConfig()` with the
Redis copy and the fallback chain, the health fields and the `mcp-kit-config`
CLI. The machine-secret reader is in `@ryanhelms/mcp-kit/dev`. A server adopts
the loader by calling `loadServiceConfig()`; nothing changes for a server that
does not.

## Adopt it in a server

```ts
import { Redis } from "ioredis"; // the server's own dependency, not the kit's
import { connectConfigRedis, loadServiceConfig } from "@ryanhelms/mcp-kit/config";
import { settings } from "./settings.js";

const config = await loadServiceConfig({
  service: "acme-mcp",
  manifest: settings,
  redis: (url) => connectConfigRedis(Redis, url),
});
// ConfigUnavailableError means no source worked: let it end the process
// with a non-zero exit. Then hand the result to createKitServer({ ..., config }).
```

The same call runs on a laptop, in compose, from the stdio plugin and in
every cluster. `detectMode` decides what it does.

## A setting is something read from the environment

A setting is a value a service reads from its environment today. A constant in
code is not a setting: OAuth scopes, write allow-lists and vendor API URLs stay
in code and never appear in a manifest or in the store.

## Declare a manifest

```ts
import { defineSettings } from "@ryanhelms/mcp-kit/config";

export const settings = defineSettings([
  {
    name: "ACME_MCP_LOG_LEVEL",
    type: "enum",
    values: ["error", "warn", "info", "debug"],
    default: "info",
    required: false,
    secret: false,
  },
  {
    name: "ACME_MCP_ENABLE_WRITES",
    type: "bool",
    default: false,
    required: false,
    secret: false,
    strict: true,
  },
  {
    name: "ACME_MCP_HTTP_AUTH",
    type: "enum",
    values: ["local", "bearer"],
    default: "bearer",
    required: false,
    secret: false,
    strict: true,
  },
  {
    name: "ACME_MCP_OAUTH_CLIENT_SECRET",
    type: "string",
    required: false,
    secret: true,
    source: "env",
  },
]);
```

Each setting has:

| Field        | Meaning                                                                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`       | The environment variable name, upper case. Also the store key's suffix.                                                                                                                    |
| `type`       | `string`, `int` (optional `min`, `max`), `bool` (exactly `true` or `false`), `enum` (needs `values`), `csv` (a list, split on commas, blanks dropped), `url` (absolute `http` or `https`). |
| `default`    | Used when no source has a value. Never on a secret.                                                                                                                                        |
| `required`   | Missing everywhere, with no default, fails that source.                                                                                                                                    |
| `secret`     | The value may be a Key Vault reference. It is never cached and never logged.                                                                                                               |
| `strict`     | A safety switch. Needs a default; never a secret, never env-only. See below.                                                                                                               |
| `source`     | `"store"` (the default) or `"env"`. An env-only setting is never read from the store and never cached: a stdio-only credential.                                                            |
| `allowEmpty` | `string` and `csv` only. A blank value is a real empty value, not "unset". See below.                                                                                                      |

`defineSettings` checks the manifest when it is defined, so a mistake fails
the service's own tests: a duplicate name, an enum without values, a default
of the wrong type, a secret with a default, a strict setting with no default
or with `source: "env"`.

`validateSettings(manifest, raw, { from })` coerces a raw map and returns
every problem, named, with no value in any message. From the store or Redis
it also reports names the manifest does not list (`unknown`, not fatal) and
env-only names it ignored (`envOnlyIgnored`).

A `bool` that is not exactly `true` or `false` fails its source. That is a
change from `loadServerEnv`, which reads any other value as off: check chart
and `.env` values before adopting. The message names the setting, the shape
of what it found (for example "an upper-case word"), never the value, and the
accepted values.

### A blank value means "use the default"

An empty or whitespace-only value counts as unset, for every type, from every
source: the store, a developer label, the Redis copy and env. Terraform relies
on this. A store key cannot be both absent and Terraform-managed, so a key
whose manifest default applies is created with an empty value.

- Unset with a default gives the default. Unset and required, with no
  default, fails that source.
- A blank **developer-labelled** value is no override. The shared value is
  used, not the default. `isUnsetValue(spec, raw)` is the one rule for both.
- A setting whose real value can be empty is declared `allowEmpty: true`
  (`string` and `csv` only). Then a blank value is the value: `""`, or an
  empty list. A blank developer label is then an override.

`ACME_WEBHOOK_URL` is **unset** when blank, not `allowEmpty`. Its shared
value is empty and means "register nothing". It is a `url` with no default
that is not required, so a blank value gives no value at all.

`serverEnvNames(prefix)` (in `@ryanhelms/mcp-kit/util`) lists the ten
variables `loadServerEnv` reads, so a server's manifest test can check it
covers them: `TRANSPORT`, `HTTP_AUTH`, `HTTP_PORT`, `LOG_LEVEL`,
`ENABLE_WRITES`, `ENABLE_SAMPLING`, `COMPILED_DIR`, `INTENT_LOG`,
`COMPILED_CAP` and `PROMOTE_AFTER`, each under the prefix.

## The mode: local or deployed

`detectMode(env)` decides, and nothing else in the loader reads
`KUBERNETES_SERVICE_HOST`.

| Where                        | `AZURE_APPCONFIG_ENDPOINT` | `ENVIRONMENT`                  | Result                                                |
| ---------------------------- | -------------------------- | ------------------------------ | ----------------------------------------------------- |
| No `KUBERNETES_SERVICE_HOST` | any                        | unset or `local`               | `local`, adopted                                      |
| No `KUBERNETES_SERVICE_HOST` | unset or blank             | anything else                  | `local`, adopted; `ENVIRONMENT` ignored, a debug note |
| No `KUBERNETES_SERVICE_HOST` | set                        | anything else                  | refuses to start                                      |
| Kubernetes                   | set                        | `dev`, `int` or `prod`         | `deployed`, adopted                                   |
| Kubernetes                   | set                        | missing, empty, `local`, other | refuses to start                                      |
| Kubernetes                   | unset or blank             | unset                          | `deployed`, **not adopted**, one warning              |
| Kubernetes                   | unset or blank             | set                            | `deployed`, **not adopted**, logged at error level    |

Not adopted means the loader reads environment variables only and calls
neither the store nor Redis: the service starts exactly as it does today. That
is every deployed environment until a chart sets an endpoint. Once it does,
the chart must set `ENVIRONMENT` too.

Local-only behaviour, which never runs in Kubernetes: developer labels, the
static-token credentials, and the machine-local Redis passwords.

## Bootstrap variables

These are read only from the environment, never from the store.
`readBootstrapEnv(env, defaultService)` reads them. Blank values count as
unset. On a laptop your dev environment script usually sets them.

| Variable                       | Purpose                                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `AZURE_APPCONFIG_ENDPOINT`     | The store. Unset: the store is skipped.                                                                        |
| `CONFIG_REDIS_URL`             | The Redis that holds the last-good copy. Unset: the copy is skipped.                                           |
| `CONFIG_SERVICE`               | The service name. The server supplies a default.                                                               |
| `ENVIRONMENT`                  | Deployed only: `dev`, `int` or `prod`.                                                                         |
| `AZURE_APPCONFIG_ACCESS_TOKEN` | Local only: a short-lived token for the App Configuration audience.                                            |
| `AZURE_KEYVAULT_ACCESS_TOKEN`  | Local only: a short-lived token for the Key Vault audience. Without it, Key Vault references are not resolved. |

A service name is lower-case letters, digits and hyphens, so it cannot escape
its key prefix or its Redis key.

## Names in the store and in Redis

| Thing                                  | Form                                                                 | Helper                           |
| -------------------------------------- | -------------------------------------------------------------------- | -------------------------------- |
| App Configuration key                  | `<service>/<NAME>`, e.g. `acme-mcp/ACME_MCP_LOG_LEVEL`               | `appConfigKey(service, name)`    |
| Shared value                           | the key with no label                                                |                                  |
| A developer's value (local store only) | label `dev:<oid>`, the Entra object id in lower case                 | `developerLabel(oid)`            |
| Redis last-good copy                   | `config:v1:<environment>:<service>`, e.g. `config:v1:local:acme-mcp` | `redisKey(environment, service)` |

Terraform creates one shared key per store-sourced setting. Env-only settings
have no key.

## The chain

Each start runs the chain once, logs each step with `event: "config"`, the
service, the mode, the source and why the previous source failed, and stops at
the first source that validates:

1. **App Configuration.** The service's keys, with Key Vault references
   resolved, validated against the manifest. On success the last-good copy is
   written to Redis (a failed write is logged, not fatal). The chain moves on
   only when the store is **unavailable**; a store that answered with a bad
   configuration refuses the start (below).
2. **Redis last-good copy**, only when a store is configured for this start,
   validated against the current manifest, with references resolved again.
   Locally, a copy written for a different developer is rejected, and a copy
   that carries a developer is rejected when this start has none (below).
3. **Environment variables**, validated.
4. **Refuse to start** with `ConfigUnavailableError`, which names every source
   and why it failed.

Not adopted (above) skips steps 1 and 2.

**With no store configured, Redis is never touched.** A laptop with no
`AZURE_APPCONFIG_ENDPOINT` (the stdio plugin, `npm run dev` without a
dev environment script) and a cluster that is not adopted go straight to the environment:
no Redis read, no write, and the `redis` factory is never called, whatever the
server passes. There the environment is the primary source and is honoured
exactly, strict settings included, so a copy left over from an earlier start
must not stand in front of it. `config_redis_reason` is `not-configured`.

**Why a copy can be rejected for its developer.** A copy written by a start
with a developer token holds that developer's labelled values over the shared
ones. Read by another developer it would hand them someone else's overrides,
and read by a start with no token (a bare restart, or a token that expired) it
would serve labelled values to a start that asked for shared ones. So a copy
for another developer, or carrying a developer when this start has none, is
`rejected` and the start moves on to the environment. A start with no token
and only a developer's copy in Redis therefore starts from env. A copy with no
developer is the shared values and is accepted by any start.

**`timeout` versus `unreachable`.** `timeout` means nothing answered within
the deadline (5 s for the store and its references, 2 s for Redis): a host
that drops packets, a stalled proxy, or a server too slow to answer.
`unreachable` means an answer that was a failure: a refused or reset
connection, a DNS failure, or an HTTP error status. A `timeout` costs the
start its full deadline; an `unreachable` usually fails at once.

The loader runs the manifest through `defineSettings()` itself, so a
hand-written `{ settings: [...] }` gets the same checks as a built one: a
strict setting with no default refuses the start.

### Unavailable falls back; wrong refuses

| The store…                                                                                               | Reason                                   | What the service does                                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| is down, slow, or refuses the credential                                                                 | `unreachable`, `timeout`, `unauthorized` | Falls back to Redis, then env. Logged at error level. The reason is `fallbackReason` and `config_fallback_reason`.                        |
| answered, and the service has **zero keys** in it                                                        | `not-found`                              | Falls back to Redis, then env, logged at error level. A misspelt `CONFIG_SERVICE` produces exactly this.                                  |
| has no endpoint for this start                                                                           | `not-configured`                         | Falls back to Redis, then env, logged at debug level: the normal state for the stdio plugin and a laptop without `dev-env`.               |
| answered, the service has keys, and **one required key is missing** or a shared value fails the manifest | `invalid`                                | **Refuses to start** with `ConfigInvalidError`. Redis is never read. In a cluster the rolling update halts and the old pods keep serving. |
| answered, and the caller's own `dev:<oid>` label holds a bad value (local only)                          | —                                        | Logs the label at error level, ignores it and uses the shared value (or the default), so a developer cannot lock themselves out.          |

**Why zero keys falls back but one missing key refuses.** Zero keys means the
loader found nothing it could call this service's configuration: the store is
new, is being rebuilt, or the service name is wrong. That is the store being
unavailable to this service, so the last-good copy or env carries the start,
and the error-level log and `config_fallback_reason: "not-found"` say why.
One missing required key, with the rest present, is a change someone made to
this service's configuration. Falling back would hide it behind a copy for as
long as the copy lasts, so the start refuses and names the key.

`ConfigInvalidError` names each setting, the rule, the shape of the value
("an upper-case word", never the value) and where the bad value came from:
`store shared`, `store label`, `redis` or `env`. A bad value is not always the
store's: when Key Vault cannot resolve a secret and the secret's own
environment variable stands in, a malformed environment value refuses the
start as `from env`. A bad `AZURE_APPCONFIG_ENDPOINT` is `from env` too. The
same names appear in each `ConfigUnavailableError` attempt's detail, for
example `ACME_LOG_LEVEL (redis)`. A last-good copy must not hide a bad change
indefinitely: that is why a bad store value does not fall back.

Whatever source wins, env-only settings are read from the environment and
merged in.

Within each source the values are validated first and the strict rule applied
second. A Key Vault reference that cannot be resolved uses that setting's own
environment variable when it is set; when it is not and the setting is
required, that source fails with the Key Vault reason.

A source with nothing configured (`not-configured`) is logged at debug level,
because that is the normal state on a laptop without a dev environment script and for the
stdio plugin. A configured source that fails is logged as a warning, and so
is the final line when a configured store was not the source.

### The Redis client is injected

The kit has no Redis dependency and no optional peer: some registries drop
`peerDependenciesMeta`, so an optional peer would install into every
consumer. A server passes `redis` in one of two forms:

- a factory, `(url) => Promise<RedisLike>`, called only when
  `CONFIG_REDIS_URL` is set. `connectConfigRedis(Redis, url)` is the usual
  one: it takes the server's own `ioredis` constructor and connects with
  `enableReadyCheck: false` (a config user cannot run `INFO`), one attempt,
  no retries, no offline queue, within 2 s. The loader closes a connection it
  opened.
- a client the server already has, used as given and never closed.

Without either, the copy is `unavailable` when `CONFIG_REDIS_URL` is set and
`not-configured` when it is not, and the chain moves on. Errors keep only the
Redis reply word (`NOPERM`, `WRONGPASS`) or an error code: never the URL,
which can carry the password.

The kit adds its own `error` listener to every Redis client it uses: those
`connectConfigRedis` opens, from construction, a factory's client, a late
client it closes, and a ready client the server passed. The listener goes on
beside the server's own listeners and never replaces them. ioredis reports a
refused password as an `error` event and then rejects `connect()` with
"Connection is closed."; the kit classifies the failure from the last event,
so a wrong password is `unauthorized` (`WRONGPASS`, `NOAUTH`, `NOPERM`, or
"invalid username-password") rather than `unreachable`, and ioredis prints no
"Unhandled error event". A refused connection, a DNS failure or a reset is
`unreachable` with its code; no answer within 2 s is `timeout`. A ready
client gets its kit listener removed when the loader is done; a client the
kit opened keeps it after closing, so a late event cannot crash the process.

### Failure reasons

| Reason           | Meaning                                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `not-configured` | No endpoint or Redis URL for this start.                                                                          |
| `unreachable`    | The network call failed.                                                                                          |
| `unauthorized`   | The credential or Redis user was refused (Redis `NOPERM` included).                                               |
| `not-found`      | No keys, or no copy.                                                                                              |
| `timeout`        | Past the deadline: 5 s for the store and its references, 2 s to connect to Redis.                                 |
| `unavailable`    | No Redis client: `CONFIG_REDIS_URL` is set but the server passed none, or its `ioredis` is missing.               |
| `invalid`        | A value failed the manifest. The message names the setting, never the value.                                      |
| `rejected`       | A Redis copy for another service, environment or developer, or one carrying a developer when this start has none. |

## Developer labels (local only)

Locally the developer is the `oid` claim of the App Configuration token
`dev:up` mints. It only selects which label to read; the store itself
authorises the request. For each setting the loader uses the developer's
labelled value when there is one, otherwise the shared value, and reports the
labelled ones in `overridden`. Another developer's label is never read. With
no token there is no developer and only shared values are read.

**A label never changes a strict setting or a secret.** Both always use the
shared value. A labelled value for either, blank or not, is ignored and named
in `labelIgnored`. For a strict setting this keeps a safety switch
Terraform-owned. For a secret it stops a labelled Key Vault reference from
pointing a developer's service at another vault. (This refines the plan, in
which only strict settings ignored labels.)

A deployed service never reads a label: a labelled value in a deployed store
is invisible to it.

## Reading the store

These are the pieces `loadServiceConfig()` runs. A server does not
call them itself. They use two Azure REST APIs on the kit's own HTTP client
(`VendorClient`: the origin guard, redirects refused, the HTTP policy), with
no Azure SDK and no new dependency.

| Call              | Request                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| App Configuration | `GET {endpoint}/kv?key=<service>/*&label=<filter>&api-version=2023-11-01`, following `Link: <…>; rel="next"` on the same origin, at most 100 pages |
| Key Vault         | `GET {vault}/secrets/{name}[/{version}]?api-version=7.5`                                                                                           |

### A token goes only to an accepted host

**Public cloud only.** The deployed identity's authority is a constant
(`login.microsoftonline.com`) and `AZURE_AUTHORITY_HOST` is not read, so a
sovereign-cloud store or vault could never get a token. Those hosts are
refused rather than left to fail later.

Before any token is read, the host is checked. A token is never sent to a
host that fails the check, and a next link or redirect elsewhere is refused.

| Audience          | Accepted form                     |
| ----------------- | --------------------------------- |
| App Configuration | `https://<store>.azconfig.io`     |
| Key Vault         | `https://<vault>.vault.azure.net` |

Each form is `https`, one name label, no userinfo, no port (not even `:443`),
and no path, query or fragment. A Key Vault reference may add only
`/secrets/<name>[/<version>]`. Anything else, such as `https://evil.example`,
`https://x.azconfig.io.evil.example` or a `.azconfig.azure.us` store, fails as
`invalid`.

### The read

**`readAppConfiguration({ endpoint, service, mode, developer?, manifest, credential, signal })`**
lists the keys under `<service>/`. It sends the unlabelled filter (`\0`) and,
locally with a developer, the one label `dev:<oid>`, in parallel, under one
5 s deadline. A deployed read sends only the unlabelled filter, and a
deployed call with a developer is refused. It returns:

| Field            | Meaning                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `raw`            | Values by setting name, on an object with no prototype. A Key Vault reference is `{ keyVaultReference: uri }`.                                   |
| `etag`           | A digest of every key, label and etag used.                                                                                                      |
| `overridden`     | Settings taken from the developer's label.                                                                                                       |
| `labelIgnored`   | Strict and secret settings that had a labelled value, ignored.                                                                                   |
| `envOnlyIgnored` | Env-only settings found in the store and dropped. A prefix listing cannot leave them out, so they are dropped as they arrive and never returned. |
| `invalidNames`   | Keys whose name is not a setting name (`__proto__`, `constructor`, lower case), dropped.                                                         |

A key outside `<service>/`, or an item with a label other than the one asked
for, is dropped even if the store returns it. A store with no shared key for
the service is `not-found`.

**`developerFromToken(token, mode)`** gives the `oid` claim, in lower case,
or undefined for a token it cannot read. It is refused when deployed.

**`resolveReferences(references, { credential, signal })`** resolves each
reference under one 5 s deadline. It never throws: a failure is reported per
setting, and an answer that arrives after the deadline is dropped. With no
Key Vault credential, every reference is `not-configured`: resolution is
disabled, nothing else changes. Resolved values come back on their own, never
in the map that is validated and cached.

### Credentials

**`configCredentials(bootstrap, mode)`** gives one credential per audience:

| Mode                                | App Configuration                                                                                        | Key Vault                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| local                               | the static `AZURE_APPCONFIG_ACCESS_TOKEN`, or none                                                       | the static `AZURE_KEYVAULT_ACCESS_TOKEN`, or none |
| deployed                            | workload identity: `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID` and `AZURE_TENANT_ID` must all be set | the same                                          |
| deployed, `CONFIG_IDENTITY=managed` | managed identity over IMDS                                                                               | the same                                          |

**Deployed means workload identity, or no start.** If any of the three
variables the workload identity webhook injects is missing, the service
refuses to start. The error names what is missing and says to label the pod
`azure.workload.identity/use: "true"` and annotate its service account with
`azure.workload.identity/client-id`.

**Managed identity is an explicit opt-in: `CONFIG_IDENTITY=managed`.** On AKS,
IMDS answers with the _node's_ identity, which every pod on that node shares.
Granting it access to a store or vault grants it to all of them. Use it only
where that is understood and wanted. `CONFIG_IDENTITY` takes `workload` (the
default) or `managed`; any other value refuses the start. In local mode it is
ignored.

- Each static credential answers only its own audience's exact scope, so the
  App Configuration token never reaches Key Vault, nor the reverse.
- Deployed, a static token in the environment is refused, and nothing that
  tries developer credentials (the Azure CLI, a token cache) exists.
- **Workload identity** posts the federated token file, read fresh each time
  because it rotates, as `client_assertion` to
  `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`.
- **Managed identity** asks IMDS at
  `http://169.254.169.254/metadata/identity/oauth2/token` over `node:http` on
  a fresh agent, which never uses a proxy: not `HTTP_PROXY` under
  `NODE_USE_ENV_PROXY`, and not a global fetch dispatcher.
- Both hosts are constants. Neither flow follows a redirect. Both are asked
  only for a configuration scope.
- An answer is accepted only if its `token_type` is `Bearer` (any case) and
  it has not already expired.
- Each token request carries the read's abort signal, so it ends with the
  read's deadline.
- Tokens are held in memory per scope until five minutes before expiry, or
  half the lifetime if that is shorter. One request is in flight per scope.
  No token is ever logged.

Errors are `ConfigReadError` with a `source`, a `reason` and a `detail` that
is only a status or error code. A response body is never copied into an
error.

## Strict settings

A strict setting is a safety switch, such as `<PREFIX>_ENABLE_WRITES` or
`<PREFIX>_HTTP_AUTH`. Its shared value is Terraform-owned.

- A developer label for it is ignored and reported.
- When a store is configured for this start and the start fell back from it to
  Redis or env, a strict setting takes the fallback value only if it is no
  looser than its default. Otherwise the default is used, an error is logged
  and the name is listed in `heldBack`. The kit cannot order an enum, so it
  reads "no looser than the default" as "equal to the default": **a strict
  setting's default must be its safest value.** `holdBackStrict` is the one
  function that does this.
- An invalid value for a strict setting fails its source. It is never quietly
  replaced by the default.
- With no store configured (the stdio plugin on a laptop, `npm run dev`
  without a dev environment script, a cluster not yet adopted) environment variables are the
  primary source and are honoured exactly.

## What is cached, and what never is

The Redis record, version 1, built by `serialiseLastGood` and read by
`parseLastGoodRecord`:

```json
{
  "v": 1,
  "service": "acme-mcp",
  "environment": "local",
  "developer": "<oid, local only>",
  "fetchedAt": "<ISO 8601>",
  "etag": "<store etag>",
  "values": {
    "ACME_MCP_LOG_LEVEL": "info",
    "ACME_MCP_WEBHOOK_SECRET": {
      "keyVaultReference": "https://<vault>.vault.azure.net/secrets/<name>"
    }
  }
}
```

- A secret is cached only as its Key Vault reference URI, never as its value.
  A secret the store held as a plain value is left out.
- An env-only setting is never cached.
- Values are the string forms the store holds, so the copy is validated again
  against the current manifest when it is read.
- No TTL: the copy is the last good one, however old. `ageMs` reports its age.

Nothing resolved from Key Vault is written to Redis, to a log line or to a
test fixture.

## Redis users

Each service has its own Redis user, so one service cannot read or change
another's copy:

| Item                 | Value                                                                   |
| -------------------- | ----------------------------------------------------------------------- |
| User                 | the service name, e.g. `acme-mcp`                                       |
| Keys                 | `config:v1:*:<service>`                                                 |
| Commands             | `GET`, `SET`, `PING`                                                    |
| Password on a laptop | the machine secret store, entry `config-redis-local-<service>-password` |

On a laptop your dev environment creates the users and their passwords per
machine, with no prompt and nothing shared. A server's own `dev:up` reads its
password from the machine store; without the entry it runs with no Redis and
the chain ends at env.

### The copy is trusted as far as the Redis user's ACL goes

Whoever can `SET` a service's key can change its non-secret values and point
a Key Vault reference at another `*.vault.azure.net` vault, which the loader
then reads with the service's own identity. The copy is only read when the
store is unavailable, and validation and the strict rule still apply, but
the copy is not signed. That is why each service has its own Redis user,
limited to its own keys. When the store is next read successfully, a
reference whose vault host differs from the copy's for the same setting is
logged at error level, naming the setting, before the copy is overwritten.

## What the service reports

`ConfigResult` carries `values`, `source`, `mode`, `adopted`,
`storeConfigured`, `environment`, `developer` (local only), `overridden`,
`heldBack`, `fetchedAt`, `ageMs` and `service`. `createKitServer`
puts them on the health payload as `config_mode`, `config_adopted`,
`config_source`, `config_age_ms`, `config_service`, `config_developer`,
`config_overridden`, `config_held_back` and, when a configured store was not
the source, `config_fallback_reason` and, when the environment was the source,
`config_redis_reason` (why the copy was not used: `not-configured`,
`not-found`, `rejected`, `unauthorized` …), and logs them once at start.

`/healthz` still always answers 200 with `status: "ok"`; the fields sit beside
it. `config_age_ms` there is the values' age at the moment of the probe. The
fields are names and states only, never a value: the endpoint is
unauthenticated.

Configuration is read at start-up only. A changed value needs a restart.

## `mcp-kit-config`: see and change your own values

The kit installs a CLI. The manifest module is the server's built JS file that
exports its `defineSettings()` result (as `default`, `settings`, or a name
given to `--export`). The service is `--service` or `CONFIG_SERVICE`.

```bash
npx mcp-kit-config diff  dist/settings.js --service acme-mcp          # what differs from the defaults
npx mcp-kit-config diff  dist/settings.js --service acme-mcp --keys   # the key gate
npx mcp-kit-config set   dist/settings.js --service acme-mcp ACME_MCP_LOG_LEVEL debug
npx mcp-kit-config unset dist/settings.js --service acme-mcp ACME_MCP_LOG_LEVEL
```

| Command  | What it does                                                                                                                                            | Exit            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `diff`   | Lists shared values that differ from the manifest defaults and, locally, your own labelled overrides. A secret is shown by name only.                   | 0               |
| `--keys` | Fails when a store setting has no shared key, or a shared key names no store setting. Env-only settings need no key; labelled values are not looked at. | 1 on a mismatch |
| `set`    | Writes your own `dev:<oid>` label for one tuning setting. Refused for strict, secret and env-only settings, for an invalid value, and when deployed.    | 0               |
| `unset`  | Removes your own label for that setting. Same refusals.                                                                                                 | 0               |

Exit 2 is a usage error or a store that could not be read. The developer is
the `oid` of `AZURE_APPCONFIG_ACCESS_TOKEN`; the CLI never takes a label as an
argument, so it can only write yours.

## Machine-local secrets: `@ryanhelms/mcp-kit/dev`

`machineSecret(name)`, `setMachineSecret(name, value)` and
`deleteMachineSecret(name)` read and write this machine's secret store, with
one store per OS:

| OS       | Store                                                                  |
| -------- | ---------------------------------------------------------------------- |
| macOS    | Keychain generic password, service `mcp-kit-dev`, account = the name   |
| Windows  | Credential Manager generic credential `mcp-kit-dev:<name>`             |
| Linux    | Secret Service via `secret-tool`, `service=mcp-kit-dev account=<name>` |
| fallback | `~/.config/mcp-kit/local-secrets`, JSON, mode 600, refused if wider    |

`MCP_KIT_DEV_SECRET_BACKEND=file` (with `MCP_KIT_DEV_SECRET_FILE`) selects the file
on any OS. A value goes to the store on stdin, never in argv, and nothing
logs it. All three refuse inside Kubernetes. `configRedisPasswordName(service)`
gives the entry for a service's local Redis password,
`config-redis-local-<service>-password`.
