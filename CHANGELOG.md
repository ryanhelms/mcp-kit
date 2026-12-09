# Changelog

## [0.2.0](https://github.com/ryanhelms/mcp-kit/compare/v0.1.1...v0.2.0) (2026-12-09)


### Features

* @ryanhelms/mcp-kit 0.1.0 ([951dd97](https://github.com/ryanhelms/mcp-kit/commit/951dd97531a24a98a139d60075c97c20312872ff))


### Bug Fixes

* **ci:** give the publish build the heap CI uses ([ac2d0ac](https://github.com/ryanhelms/mcp-kit/commit/ac2d0ac2b6fc7c79f847d481e432e77553f38830))
* test and CI for GitHub Packages publishing ([e425c36](https://github.com/ryanhelms/mcp-kit/commit/e425c36a0d6d7e1406e905239819dc4406e3041b))

## 0.1.0

The first release of `@ryanhelms/mcp-kit`, a TypeScript kit for building MCP
servers and MCP Apps views. Each subpath export is one part:

- `transport`: a stateless Streamable HTTP transport and stdio, with local and
  bearer modes, request ids, body caps, `/healthz` and `/readyz` probes, a
  local-development origin allowlist and the `resource_metadata` 401 for sign-in
  discovery.
- `auth`: `TokenSource` strategies, a per-caller `TokenStore` with a
  cross-process refresh lock, the OAuth token request (form or JSON, Basic or
  body client authentication) and the loopback authorization-code login with
  PKCE.
- `client`: `fetchWithPolicy` (retries, a capped Retry-After, timeouts and
  rate-limit passthrough), a base vendor client with an origin guard, a
  token-bucket limiter, app-wide rate budgets, request execution and bounded
  page collection.
- `catalog`: the catalog engine. Ops, grouped catalogs, search, execution,
  paginators (offset, token, cursor, Link header, header counts) and the site
  context for vendors with several products behind one sign-in.
- `compaction`: response envelopes, byte budgets, generic shaping, `fields`
  projection, `detail` reads and cursors.
- `learning`: optional recording and promotion of repeated tool plans, off in
  bearer mode.
- `primitives`: the standard tool set a vendor profile generates, the tool
  table, compiled shortcuts and the view fetch and write tools.
- `server`: `createKitServer`, the bootstrap that wires credentials, context,
  tools, sampling, readiness and login.
- `config`: the configuration loader. Mode detection, the settings manifest,
  App Configuration and Key Vault reads, a Redis last-good copy, the fallback
  chain and the `mcp-kit-config` CLI.
- `contracts`: portable connection contracts for execution provenance,
  coverage, errors and cacheability.
- `richtext`: the rich-text codec interface and a Markdown inline tokenizer.
- `dev`: machine-local secret storage for development scripts.
- `util`: errors, logging, env parsing, a TTL cache, the write audit and
  `.env` loading.
- `apps` and `apps/contract`: MCP Apps on any `McpServer`. `defineView`,
  `registerViews`, view invariants, UI and model budgets, progress reporting
  and the no-animation build step, plus the shared types and JSON Schema.
- `view`, `view/react` and `view/tokens.css`: the browser half of a view.
  `connectView`, host theming, paging, loading skeletons, real progress, held
  writes, React hooks and a self-contained token stylesheet with light and
  dark themes.
- `testing` and `testing/host`: assertions for server and view tests, and a
  fake host on ext-apps' `AppBridge`.

The package also ships a view template (`templates/view/`) and the migration
notes format (`docs/migrations/`).
