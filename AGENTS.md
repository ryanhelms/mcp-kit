# AGENTS.md — mcp-kit

Contributor notes for people and coding agents working on `@ryanhelms/mcp-kit`.

## Before you open a pull request

Run the same gate CI runs:

```bash
npm ci
npm run lint        # eslint and prettier --check
npm run typecheck   # the Node half, the view half and the view server half
npm test            # builds with tsup, then runs vitest
npm run test:package  # packs the kit and installs it into a scratch consumer
```

Run `npm run format` to fix formatting.

## Breaking changes need a migration note

A commit or PR marked as breaking (`type!:` or a `BREAKING CHANGE:` footer)
must add or change `docs/migrations/<next-version>.md`. CI checks this with
`scripts/check-migration-notes.mjs`. The format is in
`docs/migrations/README.md`.

## Keep shared logic generic

The kit holds code that every MCP server built on it needs. Vendor-specific
behaviour belongs in the server, behind the kit's hooks and options.
