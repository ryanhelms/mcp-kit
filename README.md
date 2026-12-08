# mcp-kit

`@ryanhelms/mcp-kit` is a TypeScript kit for building
[Model Context Protocol](https://modelcontextprotocol.io) servers and
MCP Apps views. It holds the parts every vendor MCP server needs, so each
server keeps only its vendor-specific code and a fix lands once.

## What it provides

- the Streamable HTTP transport and the per-caller token store;
- the vendor client policy: retries, a capped Retry-After, timeouts, and rate-limit passthrough in `_meta`;
- the catalog engine and the compaction budget;
- the learning module, switched off in bearer mode;
- test helpers for servers and views;
- MCP Apps views: the server helpers, the browser helpers, test helpers and a
  view template (see [MCP Apps views](#mcp-apps-views)).

Each server keeps only its vendor-specific code.

The opt-in [portable connection contracts](docs/connection-contracts.md) describe
execution provenance, coverage, errors and cacheability. Existing consumers keep
their APIs; the host keeps ownership and cache authorization decisions.

Vendors that differ from the RFC 6749 defaults are covered without a fork:
`requestOAuthToken(..., { body: "json" })` sends the grant as JSON
(Notion), still with HTTP Basic for a confidential client, and
`{ body: "json", clientAuth: "body" }` puts `client_id` and
`client_secret` in the body with no Basic header, as Atlassian documents;
`new TokenStore({ ..., acceptNonExpiringGrants: true })` stores a grant with no
`expires_in` as non-expiring (`NON_EXPIRING_AT`, a finite date, never
`Infinity`) and always keeps the newest rotated refresh token; and
`createTokenBucketLimiter` paces requests per budget scope as `fetchWithPolicy`'s
`beforeAttempt` (see [coverage and budgets](docs/coverage-budgets.md)). Without
these options a server gets the RFC 6749 defaults.

Vendors can also opt into [protected execution context](docs/protected-context.md)
to reject scope overrides consistently across catalog calls, compiled shortcuts
and generated view tools before they reach the vendor.

[Where a service's configuration comes from](docs/config-source.md) is the
contract for the configuration loader: `@ryanhelms/mcp-kit/config`
exports mode detection (`detectMode`), the settings manifest
(`defineSettings`, `validateSettings`), the naming helpers, the bootstrap
variables, the Redis last-good record, the App Configuration read and
`loadServiceConfig()`.

[Response shaping](docs/response-shaping.md) covers the op-aware `shapePayload`
hook, `fields` paths that survive the depth limits, and `detail` on any read
that declares `returnsRecord`.

## Install

```bash
npm install @ryanhelms/mcp-kit @modelcontextprotocol/sdk zod
```

`@modelcontextprotocol/sdk` (1.30 or later) and `zod` (3.25 or later, or 4)
are peer dependencies. Pin exact versions while the kit is below 1.0.0.

## Wiring the HTTP transport

Build the process-wide pieces once, at startup, and keep `buildServer` to
per-request identity only:

```ts
import { tokenSourceForRequest } from "@ryanhelms/mcp-kit/auth";
import { createPrimitives, createToolTable } from "@ryanhelms/mcp-kit/primitives";
import { requireEnv, runHttp } from "@ryanhelms/mcp-kit/transport";

const profile = vendorProfile();
const table = createToolTable({
  tools: createPrimitives(profile, { auditActor }),
  profile,
  auditActor,
});
const store = machineTokenStore(config); // local mode: ONE store, never one per POST

await runHttp({
  serverName: SERVER_NAME,
  httpAuth: config.httpAuth,
  httpPort: config.httpPort,
  buildServer: ({ bearerToken }) => {
    const server = new McpServer({ name: SERVER_NAME, version: VERSION });
    const auth = tokenSourceForRequest(config.httpAuth, bearerToken, store);
    table.register(server, createToolContext(config, { auth }));
    return server;
  },
  readiness: { credential: requireEnv("VENDOR_CLIENT_ID", "VENDOR_CLIENT_SECRET") },
});
```

- **One tool table**. `createToolTable` checks the tool list once and
  reads compiled plans once; `table.register` is all that runs per POST.
  `table.stats()` reports `{ servers, planLoads }`.
- **Request ids**. `runHttp` takes `x-request-id` from the caller or
  mints one, echoes it, and stamps it on every log line and write audit entry
  written during the request. Every tool call logs one `tool call` line. To
  forward the id to the vendor, pass `requestIdHeader` to `fetchWithPolicy`.
- **Probes**. Point the chart's liveness probe at `/healthz` (a
  constant) and its readiness probe at `/readyz` (the `readiness` checks; 503
  while any fails).

## The server base

A server does not write its own bootstrap, login, env loading, client
plumbing, write audit or test helpers. Each piece below replaces a file a
server would otherwise carry; a server can adopt them one at a time.

```ts
import { createKitServer } from "@ryanhelms/mcp-kit/server";
import { loadServerEnv } from "@ryanhelms/mcp-kit/util";

const env = {
  ...loadServerEnv({ prefix: "ACME_MCP", toolPrefix: "acme", appDirName: ".acme-mcp" }),
  clientId,
};
await createKitServer({
  name: "acme-mcp",
  version: VERSION,
  env,
  table, // createToolTable(...), once
  appDir: appDir(".acme-mcp"),
  operator: (env) => new TokenStore({ dir, refreshGrant, crossProcessLock: true }), // local mode only
  context: (base) => ({ ...base, api: new VendorClient({ ...vendor, auth: base.auth }) }),
  sampling: { vendorLabel: "Acme" }, // bound when ACME_MCP_ENABLE_SAMPLING allows it
}).start(); // runHttp or runStdio by ACME_MCP_TRANSPORT
```

| Export                                                                                                                   | Subpath      | What it does                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createKitServer`                                                                                                        | `server`     | Operator built once (local mode only), a context per request, the table registered, sampling bound, readiness, and `start()` by mode                                                                                                           |
| `loadServerEnv`, `assertNotInKubernetes`, `inKubernetes`                                                                 | `util`       | `<PREFIX>_TRANSPORT`, `_HTTP_AUTH`, `_HTTP_PORT`, `_LOG_LEVEL`, `_ENABLE_WRITES` (exactly `true`), `_ENABLE_SAMPLING`, learning paths; refuses local HTTP inside a cluster                                                                     |
| `startOAuthLogin`, `startCallbackServer`, `pkcePair`, `grantToStoredTokens`, `openBrowser`                               | `auth`       | The loopback authorization-code flow on 127.0.0.1 and ::1 (`localhost` may resolve to either), PKCE on by default, form or JSON exchange; a wrong `state` is ignored, the first right one ends it                                              |
| `TokenStore<Extra>`, `crossProcessLock`, `saveUnderLock`, `acquireFileLock`, `withFileLock`, `DEFAULT_FILE_LOCK_OPTIONS` | `auth`       | Typed extra fields kept beside the token through a refresh; an opt-in lock (owner token, renewed while held, one winner on a stale takeover, token request bounded at 10 s) so two processes refresh once and a login save waits for a refresh |
| `createSamplingHook`, `samplingHookFor`                                                                                  | `learning`   | The bounded `sampling/createMessage` glue; a timeout degrades to `timed_out: true`                                                                                                                                                             |
| `VendorClient`, `tokenKey`                                                                                               | `client`     | Origin guard, bearer auth, JSON or multipart body, redirects refused, the kit's policy, a `mapError` hook, headers returned by `requestWithResponse`                                                                                           |
| `createLoginTool`, `createWhoamiTool`, `auditWrite`, `cachedAuditActor`, `auditPreview`, `expiryOf`                      | `primitives` | `<prefix>_login` (stdio only, never in Kubernetes, never blocks; answers `sign_in_in_progress` when the callback port is held), `<prefix>_whoami`, and the audit line a hand-written write tool writes first                                   |
| `fakeFetch`, `callTool`, `callToolExpectError`, `connectedClient`                                                        | `testing`    | A routed fetch that never reaches the network, and an in-memory client                                                                                                                                                                         |
| `viewHtmlUrl`, `WIRE_LIMIT_CHARS`, `VIEW_DATA_BUDGET_BYTES`, `SUMMARY_LIMIT_CHARS`, `cutText`, `jsonBytes`, `fitItems`   | `apps`       | Find a view's built HTML; cut a view's data to the 32,000-character activity limit                                                                                                                                                             |

Guards, each shown failing once in its tests: `VendorClient` refuses a full
URL on any origin but the vendor's before it reads a token; `loadServerEnv`
and `createKitServer` refuse a file-based token store inside Kubernetes;
`crossProcessLock` makes a second process wait and reuse the first's refresh,
and a stale lock is taken over by exactly one waiter. A refreshed grant whose
save fails is kept in memory, served and written on the next call;
under `crossProcessLock` the process keeps the lock until it is written, so
another process never refreshes with the spent token on disk.
The Kubernetes guard has limits:

It covers file-based token stores (a source with `save` and `load`) used
through `createKitServer`, and local HTTP through `loadServerEnv`. A server
that builds its own TokenStore outside `createKitServer` is not guarded.

A refresh keeps every field stored beside the token, not only the five kit
fields.

## Several products, one server

For a vendor with more than one product behind one sign-in (Atlassian's Jira
and Confluence, or a vendor with several companies or hubs). Every piece is
additive: a server with one catalog and no site changes nothing.

```ts
import {
  clientRequestHooks,
  createSiteContext,
  linkHeaderPaginator,
  tokenPaginator,
} from "@ryanhelms/mcp-kit/catalog";

const site = createSiteContext({
  pathParam: "cloudId", // fills {cloudId}; callers choose with `site`
  resolve: async ({ auth }) => client(auth).request("/oauth/token/accessible-resources"),
});
createKitServer({
  // ...the base options
  groups: [
    { name: "jira", basePath: "/ex/jira/{cloudId}", ops: jiraOps, paginator: jiraPaginator, shapePayload: jiraShaper },
    { name: "confluence", basePath: "/ex/confluence/{cloudId}", ops: confluenceOps, paginator: linkHeaderPaginator() },
  ],
  site,
  context: (base) => ({ ...base }), // base.site is bound to this request's caller
  table: ({ catalog, siteTools }) => createToolTable({ tools: createPrimitives(profile(catalog, siteTools), opts), ... }),
});
// in the profile: executeHooks: (ctx) => ({ ...clientRequestHooks(client(ctx.auth)), naming })
// (the kit adds the caller's bound site to the hooks itself)
```

| Export                                                                                                           | Subpath      | What it does                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Paginator`, `offsetPaginator`, `tokenPaginator`, `linkHeaderPaginator`, `linksNextPaginator`, `parseLinkHeader` | `catalog`    | Reads the next cursor from a page (body and headers) and applies it to the next request. `executeOp` puts it on the envelope as `nextCursor`; `collectOpPages` and `pageFetcher` follow it through `collectPages` |
| `CatalogGroup`, `buildGroupedCatalog`, `catalogGroupOf`                                                          | `catalog`    | Several catalogs as one closed world: each group's base path, paginator and shaper; op ids unique across groups. The ops are used as written                                                                      |
| `createSiteContext`, `Site`, `SiteBinding`                                                                       | `catalog`    | The caller's sites from a server resolver, cached per caller (by token hash, 5 minutes); one is chosen without asking, several need `site`                                                                        |
| `createListSitesTool`                                                                                            | `primitives` | `<prefix>_list_sites`; `createKitServer({ site })` builds it for the table                                                                                                                                        |
| `clientRequestHooks`, `collectOpPages`, `sendsBody`                                                              | `catalog`    | Execute hooks' request side from a `VendorClient`, with its origin guard as `resolveUrl`; every page of a list op; whether an op sends a body                                                                     |
| `createAppRateBudget`, `SharedCounterStore`, `memoryCounterStore`                                                | `client`     | An app-wide budget (Atlassian: 65,000 points an hour per app) on a counter the server stores, run after the per-process limiter. No store: the per-process limiter alone                                          |
| `RichTextCodec`, `tokenizeInline`                                                                                | `richtext`   | The codec shape (`toMarkdown`, `fromMarkdown`) and the Markdown inline tokenizer                                                                                                                                  |

Guards, each shown failing once in its tests:

- A next link (Link header or `_links.next`) is resolved against the request
  URL and passed through the `VendorClient` origin guard before it is read. A
  link to another origin, or protocol-relative, fails the call; with no guard
  in the hooks a link is refused. Only the link's cursor parameter is used,
  never its path, so the catalog still decides the endpoint.
- A `site` (or the path parameter itself, top-level or nested) that the
  resolver did not return is refused, and the value is not echoed. A name
  two sites share is refused, listing their ids.
- A group whose base path names a placeholder runs only with a verified site
  bound. `createKitServer({ site })` binds it, and the kit's tools pass it to
  the execute hooks, so a server cannot forget it.
- Running a grouped op's original object (not the catalog's copy) throws,
  rather than silently dropping the base path.
- An op id two groups share is refused at startup, naming both.

A DELETE whose op declares a body parameter sends its body
(Jira's `DELETE /rest/api/3/webhook`). A DELETE with no body parameter still
sends none, and `_call_write` still refuses a body for it.

## Transport options for MCP Apps

- **`allowedDevOrigins`** (local mode only, off by default). Local mode
  answers 403 to any `Origin` that is not loopback. A browser host behind the
  local proxy needs its name let through:

  ```ts
  await runHttp({ ...options, allowedDevOrigins: ["*.dev.example.localhost"] });
  ```

  Each entry is a host or `*.host` under `.localhost`; anything else stops the
  server at startup. Bearer mode ignores the list.

- **`openUiResources`** (bearer mode, off by default). Lets `resources/read`
  for a `ui://` URI run without a token, so a host can fetch a view's HTML
  before the person signs in. The HTML carries no data; every other request
  still needs the token.

## Sign-in discovery on the 401

- **`resourceMetadataUrl`** (bearer mode, off by default). A client such as
  Claude finds a server's sign-in by reading `resource_metadata` from the 401
  (RFC 9728). Set it to the URL of the server's protected-resource metadata
  document and every 401 `runHttp` writes carries it:

  ```ts
  await runHttp({
    ...options,
    resourceMetadataUrl: "https://connector.example/.well-known/oauth-protected-resource",
  });
  // 401 without a bearer:
  //   WWW-Authenticate: Bearer realm="<name>", resource_metadata="https://connector.example/…"
  // 401 for a bearer verifyBearer refused:
  //   WWW-Authenticate: Bearer realm="<name>", error="invalid_token", resource_metadata="https://connector.example/…"
  ```

  The paths covered are a missing bearer (before or after the body is read), an
  `Authorization` header that is not a usable bearer, and a bearer
  `verifyBearer` refused or threw on. The kit does not serve the document: the
  server's own `routes` does. The value must be an absolute `http(s)` URL of
  printable ASCII with no space, quote or backslash; anything else stops the
  server at startup. Unset, a 401 carries no `resource_metadata`.

## Reads that take a JSON body

`writes`, not the HTTP method, decides whether an op is a read. Some vendors
read with a body, such as Notion's `POST /v1/search`. Declare that op with
`writes: false`, and list its body fields with `in: "body"`:

```ts
op({
  id: "search",
  group: "search",
  title: "Search pages and data sources",
  method: "POST",
  path: "v1/search",
  writes: false,
  extraParams: [
    { name: "query", in: "body", required: false, type: "string", describe: "Search text." },
  ],
});
```

`<prefix>_call`, `<prefix>_solve` and `<prefix>_view_fetch` then run it with
an optional `body` and no write gate or audit. They refuse a `body` on a GET,
and they refuse a body field passed in `args`, because `args` become query
parameters. A `writes: true` op still goes only through `<prefix>_call_write`,
with writes on and the audit entry first. `<prefix>_solve`'s sampling path
still considers GETs only, because an inferred call carries `args` and no body.

## Paging shapes the catalog and compaction understand

Give a list op the paging params its vendor uses, from `@ryanhelms/mcp-kit/catalog`.
`compactUnknown` reads the matching response shape into the envelope's `nextCursor`.

| Vendor pages by        | Params helper                                         | Response shape                       | `nextCursor`                                          |
| ---------------------- | ----------------------------------------------------- | ------------------------------------ | ----------------------------------------------------- |
| page number (JSON:API) | `pageNumberPagingParams()`                            | `{ data, links: { next }, meta }`    | the next page number                                  |
| offset                 | `offsetPagingParams()`                                | `{ results \| data, pagination }`    | the next offset, while it is below `totalResults`     |
| opaque cursor (Notion) | `cursorPagingParams({ cursorParam, sizeParam, max })` | `{ results, next_cursor, has_more }` | `next_cursor` verbatim; none when `has_more` is false |

`cursorPagingParams` defaults to `start_cursor` and `page_size` in the query
string. The caller passes `nextCursor` back as the cursor param unchanged. A
read that pages in its JSON body, such as Notion's `POST /v1/search`, passes
`cursorPagingParams({ in: "body" })`; the caller then sends the cursor and
page size inside `body`, and `args` refuses them (see above). A
cursor page that says `has_more: true` but carries no `next_cursor` gets a
hint instead of a cursor, so the missing page is never silent.

## MCP Apps views

A view is an MCP App: a model tool whose result a host draws as HTML in a
sandboxed frame. The kit gives a server views without copying any of the
plumbing, and checks them the same way every time.

| Subpath                              | Runs in               | What it gives you                                                                        |
| ------------------------------------ | --------------------- | ---------------------------------------------------------------------------------------- |
| `@ryanhelms/mcp-kit/apps`            | the server            | `defineView`, `registerViews`, `checkViewInvariants`, the budgets                        |
| `@ryanhelms/mcp-kit/view`            | the view (browser)    | `connectView`, host theming, paging, loading states, `askAbout`, held writes             |
| `@ryanhelms/mcp-kit/view/react`      | the view              | `ViewProvider`, hooks, `ViewSkeleton` and `ViewProgress`; the view installs `react`      |
| `@ryanhelms/mcp-kit/view/tokens.css` | the view              | the kit's design tokens, both themes, mapped from the host's style variables             |
| `@ryanhelms/mcp-kit/testing`         | server tests          | `callView`, `readViewResource`                                                           |
| `@ryanhelms/mcp-kit/testing/host`    | view tests, dev pages | a fake host on ext-apps' `AppBridge`, and `checkPendingSkeleton`                         |
| `@ryanhelms/mcp-kit/apps/contract`   | anywhere              | types and JSON Schema for the activity content and the invariant result; imports nothing |

A host takes the MCP Apps types from
`/apps/contract`. That module imports nothing, so a host gets no zod and no
server code with it. `/contracts` is a different subpath: it holds the
connection and cache contracts and imports zod at runtime.

The kit pins `@modelcontextprotocol/ext-apps` at exactly 1.7.5 and builds on
its server helpers, so tools and resources stay on the spec. 1.7.5 is the
newest release that runs on SDK 1.x; ext-apps 2.x needs SDK 2.

### Register a view on any server

```ts
import { defineView, prepareViews, registerViews } from "@ryanhelms/mcp-kit/apps";

const board = defineView<Ctx>({
  name: "procore_issue_board",
  title: "Issue board",
  description: "Open issues on one project, by status.",
  inputSchema: {
    type: "object",
    properties: { project_id: { type: "string" } },
    required: ["project_id"],
  },
  outputSchema: boardSchema, // zod 4 or JSON Schema
  html: new URL("../views/issue-board/dist/index.html", import.meta.url),
  rowsKey: "rows",
  endpoints: ["issues.list"], // what <prefix>_view_fetch may read for this view
  run: async (args, ctx) => ({
    summary: `12 open issues on ${args.project_id}.`, // what the model reads
    data: { project, rows }, // what the view draws; must match outputSchema
  }),
});

const views = prepareViews([board], { prefix: "procore" }); // once, at startup
registerViews(server, views, { writesEnabled: config.writesEnabled, context: ctx }); // per server
```

A `ToolTable` server passes `views` to `createToolTable` instead, and gets
`<prefix>_view_fetch` (and `<prefix>_view_write` when a view declares
`writeEndpoints` and writes are on) generated from its catalog.

What a view gets:

- a model tool with `_meta.ui.resourceUri = ui://<prefix>/<view>/v<major>`,
  its `outputSchema`, `readOnlyHint: true` and visibility `["model", "app"]`;
- its `ui://` resource, served as `text/html;profile=mcp-app` with
  `_meta.ui.csp`, `permissions` and `prefersBorder`. The HTML is read once at
  startup and hashed, and the hash goes in `_meta` for cache checks;
- its app tools, hidden from the model (visibility `["app"]`). A write app
  tool is registered only when writes are on;
- two budgets: the summary keeps the model's 8 KB; the data may use up to
  64 KB, and rows past it are cut with a cursor to the rest;
- escape hatches: raw `meta` and `resourceMeta`, and extra `appTools`.

**A zod 3 server** passes JSON Schema for `inputSchema` and
`outputSchema`. The kit never sees a zod 3 object, and validates the JSON
Schema itself. It needs SDK 1.30 or later. Checked with zod 3.25.76 and SDK
1.30.0 against the packed kit. Views through `createToolTable` need zod 4, as
every ToolTable server has: `<prefix>_view_fetch` takes the vendor profile's
zod `contextSchema` into its own input.

### Report progress from a slow run

A run that reads many pages can say how far it has got. `run(args, ctx, extra)`
gets `extra.reportProgress`, on the model tool and on every app tool:

```ts
run: async (args, ctx, extra) => {
  const ids = await ctx.client.projectIds(args.company_id);
  const rows = [];
  for (const [i, id] of ids.entries()) {
    rows.push(...(await ctx.client.rfis(id, { signal: extra.signal })));
    await extra.reportProgress?.({ done: i + 1, total: ids.length, message: `Read ${i + 1} of ${ids.length} projects` });
  }
  return { summary: `${rows.length} RFIs.`, data: { rows } };
},
```

Each call sends MCP `notifications/progress` with the caller's
`_meta.progressToken`: `progress` is `done`, and `total` and `message` go only
when given. A host can draw it as the frame's status line, and as a
determinate bar when there is a `total`. **Give a `total` only when you know
it**, such as the number of reads you are about to make; never a guess at
pages. `done` should grow with every step.

`reportProgress` does nothing when the caller sent no token, and never
rejects: a failed send is logged once and the rest of that call's steps are
dropped. The kit fills it on every call; it is optional in the type only so a
test can call `run` with `{ signal }` alone. `extra._meta` and
`extra.sendNotification` are the SDK's own, for anything else.

### What the kit refuses at startup

`prepareViews` runs `checkViewInvariants` once and throws, listing every
problem. The same function is exported for the marketplace's `lint_app`:

- every tool name carries the server prefix, and no name repeats;
- the URI is `ui://<prefix>/<view>/v<major>`, and the resource is an HTML
  document with the MCP App mime type;
- the model tool declares an object `outputSchema` and is visible to the model;
- an app tool is hidden from the model;
- a write app tool says `[WRITE]`, lists `"app"` itself, and exists only when
  writes are on;
- every CSP entry is an explicit host. `*`, a scheme alone, a keyword or a
  path is refused;
- every declared endpoint exists, reads are `writes: false` (of any method, so a
  POST search is a read) and writes are writes;
- the view's HTML carries no CSS animation (`no-animation`): no `animation`
  other than `none`, no `@keyframes`, nothing `infinite`, in a stylesheet, a
  style attribute or a script.

`no-animation` is the one rule startup only logs by default. Some component
libraries ship a busy spinner or a pulse in their CSS whether or not a view
shows them, so refusing by default could stop a connector from starting. Pass `refuseAnimation: true` to `prepareViews` (or
`refuseViewAnimation: true` to `createToolTable`) once a server's views ship
none. `lint_app` and `checkViewInvariants` report it like any other rule.

Per call, an empty summary fails, and data that does not match the
`outputSchema` fails in tests and development. In production it degrades to
an error result that keeps the summary, because the SDK client refuses
mismatched data anyway.

### `<prefix>_view_fetch` and `<prefix>_view_write`

`<prefix>_call` would let a view read anything in the catalog.
`<prefix>_view_fetch` reads only the endpoints the calling view declared, as
the caller, with the vendor rate limit in `_meta`, an audit entry for each
call and the UI budget. A read that takes a JSON body (`writes: false`, method
not GET) gets it in `body`; a GET refuses one. A cut page returns a kit
cursor, which carries that body and is checked again on the way back. `<prefix>_view_write` takes the catalog's write path:
audited before it runs, DELETE only with `confirm: true`.

**The host names the calling view.** One tool serves every view of a
server, and the view sends its own name in `view`, so on its own that name
is only the view's claim. Both tools carry `CALLING_VIEW_ARG_META_KEY`
(`"ai.helms/callingViewArg"`, from `/apps/contract`) with the value
`"view"`. When a tool's `_meta` carries this key with an argument name as its
value, a host that knows which view's frame made the call MUST set that
argument to the calling view's model tool name, overwriting whatever the
view sent. The declared list binds a view only when the host honours the
key. Without it, the bound is the server's union of declared endpoints: a
script in one view can name another view and reach that view's endpoints.

### The view side

```ts
import { connectView } from "@ryanhelms/mcp-kit/view";
import "@ryanhelms/mcp-kit/view/tokens.css";

const view = connectView({
  name: "issue-board",
  version: "1.0.0",
  prefix: "procore",
  view: "procore_issue_board",
});
```

- **The view needs zod and the SDK.** ext-apps' `App` imports `zod/v4` and
  `@modelcontextprotocol/sdk`, so a view installs both beside the kit (they
  are its peers): zod 4, or zod 3.25 and later, which ship `zod/v4`. The kit
  uses the project's one copy of each and never bundles its own. Its view
  code imports no Node built-in.
- **The view project installs `react` itself**, as
  `templates/view/package.json` does. The kit does not list it as a peer, not
  even an optional one: some registries serve the manifest without
  `peerDependenciesMeta`, so npm would install every "optional" peer into every
  server, including servers that draw nothing. A server that only registers
  views does not need React.
- **Host theming**. The host's theme sets `data-theme` on the root,
  which the tokens' dark theme follows. Each host style variable is written
  onto the token names in `HOST_STYLE_TOKEN_MAP`, so components drawn with the
  kit's tokens take the host's look. Only the spec's own variable names are written.
- **Three states.** `viewState()` tells loading, empty and failed apart, and
  `failureText()` gives the sentence for a failure. If the handshake fails,
  the view shows failed rather than a skeleton that never ends.
- **Loading, with real progress.** The kit's design rules ban looping
  animation, so a view loads with a static skeleton and counts real rows: no
  spinner, no shimmer.
  - `useToolResult().phase` says where the tool call is: `waiting` (no input
    yet), `pending` (the input, no result), `ready` or `failed`. `status` is
    unchanged: `loading` covers both waiting and pending.
  - `ViewSkeleton` draws a static skeleton in the content's shape: `table`,
    `board`, `calendar`, `cards` or `detail`, sized by `rows` and `columns`.
    The bones are `aria-hidden`; the region is a `role="status"` whose label
    says what is loading. `renderViewSkeleton()` does the same without React.
  - `useProgressivePages()` takes the first page from the tool result and
    reads the rest through `<prefix>_view_fetch`, one page per call, each
    bounded by a 12 s app-call deadline (`APP_CALL_DEADLINE_MS`).
    Rows append as pages land. It reports `done` and `total` (only when the
    result or a page says it), `pendingRows` for skeleton rows under the rows
    read, and the status line ("Read 200 of 1,088"). A failed page shows the
    failed state, keeps the rows read, and `retry()` reads it again. It stops
    after `maxPages` (50) and says so. Paging is also how a view keeps within
    a host's limit on the size of the result that opens it (32,000 characters
    in the host the kit was built against): the
    first page travels in the result, the rest arrives page by page.
  - `ViewProgress` draws the status line and, when the total is known, a
    determinate bar. Never an indeterminate one.
  - These atoms live in one module (`src/view/loading.ts`). They are drawn
    with the token names in `VIEW_LOADING_TOKENS`, each with a fallback.
- **Talking to the conversation.** `askAbout(record)` sends one `ui/message`;
  `selectForModel(record)` replaces the view's model context without a
  message; `openRecord(url)` asks the host to open a web link.
- **Held writes.** The SDK cancels a request after 60 s. `heldWrite()` passes
  a longer timeout (15 minutes by default). When that runs out, it shows
  "Waiting for your confirmation in the chat." and, given `readOutcome`,
  reads the stored outcome until it knows. The SDK sends
  `notifications/cancelled` when its timeout runs out, so **a host must not
  drop a held confirmation when the view's request is cancelled**; it keeps
  it and stores the outcome.
- **React.** Create the view once, outside React, and hand it to
  `ViewProvider`: created inside a component, StrictMode would connect twice.

### Testing

```ts
import { callView, readViewResource } from "@ryanhelms/mcp-kit/testing";

const call = await callView(server, "procore_issue_board", { project_id: "p1" });
await readViewResource(server, "ui://procore/issue_board/v1"); // minimal CSP unless allowDomains says otherwise
```

`callView` checks what a host would see: a view tool, no error, a summary
within the model budget, and data that matches the listed `outputSchema` and
fits the UI budget. For view tests, `linkedFakeHost()` from
`@ryanhelms/mcp-kit/testing/host` gives a host on `AppBridge` with no client
that refuses what a host must refuse: a tool without `"app"` in its
visibility, a write that does not list `"app"` itself, and a style variable
outside the spec. Pass `callingView`, the view's model tool name, and it sets
the argument a tool names under `CALLING_VIEW_ARG_META_KEY`; without it, it
refuses a call to such a tool.

The fake host's "hold the result" mode checks the loading state the way a
host runs it: `host.holdResult(input)` sends the tool's input and holds
its result, and `checkPendingSkeleton(root)` then checks the `pending-skeleton`
invariant on what the view drew. It passes when there is a skeleton
(`data-view-skeleton`, as `ViewSkeleton` draws) with `aria-hidden` bones in a
region that says it is loading, and nothing on screen animates. Release the
result with `held.release(result)`, or `held.fail(text)` and `held.cancel()`.

```ts
const held = await host.holdResult({ project_id: "p1" });
expect(checkPendingSkeleton(el, "procore_issue_board")).toEqual({ ok: true, violations: [] });
await held.release(result);
```

### The view template

`templates/view/` is a view to copy: a Vite single-file build, a React page with
its own small atoms on the kit's `view/tokens.css`, tests, a size and shape budget, and a
dev host page that runs the built file in a sandboxed frame. Its README says
how to use it.

### ext-apps 1.7.5 facts the kit works around

- One style variable outside the spec in the host context fails `connect()`
  (zod `unrecognized_keys`). Hosts must send only spec names.
- `ui/message` content is an array of blocks. `AppBridge` refuses the spec's
  single object, so the kit sends the array and retries the single object
  only if a host answers the array with invalid params.
- Its declaration files use extensionless imports (`"./types"`), which
  `moduleResolution: "NodeNext"` cannot follow. Type-check view code with
  `"Bundler"`.
- `McpUiStyles` is typed as a record of every key, although a host may send
  any subset; a subset needs a cast.

## Contributing

Work on `main` through pull requests. Before you open one, run `npm run lint`,
`npm run typecheck`, `npm test` and `npm run test:package`. [AGENTS.md](AGENTS.md)
has the details.

## Upgrading a server across kit versions

Read [docs/migrations/](docs/migrations/README.md): one note per release, from 0.1.0, saying what a server must change and how to find out whether it is affected. The package ships the notes, so a server reads them from `node_modules/@ryanhelms/mcp-kit/docs/migrations/`. A change marked as breaking cannot merge without its note.

## License

MIT
