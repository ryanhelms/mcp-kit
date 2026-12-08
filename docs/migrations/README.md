# Migration notes

One file per kit release that a server might have to act on:
`docs/migrations/<version>.md`. The package ships this directory, so a server
reads the notes for the versions it is crossing from
`node_modules/@ryanhelms/mcp-kit/docs/migrations/`. Tools and servers read
them there, for example when a kit upgrade fails a server's CI.

## When a note is required

CI refuses a pull request, or a push to `main`, that marks a breaking change
and does not add or change the note for the version it will be released in.
A change is marked as breaking by either:

- a `!` before the colon in a conventional subject: `feat(core)!: …`;
- a `BREAKING CHANGE:` (or `BREAKING-CHANGE:`) footer in the commit or the PR
  body.

The version is the one release-please will cut. Below 1.0.0 a breaking
change bumps the minor version (`bump-minor-pre-major`), so from 0.1.0 the
note is `0.2.0.md`. If an earlier unreleased change already added that file,
add your change to it as another section.

The check is `scripts/check-migration-notes.mjs`. Run it locally with:

```bash
node scripts/check-migration-notes.mjs --base origin/main   # this branch's commits
node scripts/check-migration-notes.mjs --validate           # the format of every note
```

A release with nothing breaking may still get a note that says so
(`breaking: false`), so the absence of a required edit is a statement and not
a gap. Every release from 0.1.0 has one.

## Format

The check enforces this format, because tools read it.

```markdown
---
version: 0.12.0
breaking: true
---

# mcp-kit 0.12.0

One paragraph: what the release changes for a server.

## 1. <What changed, in a few words>

**Find:** `<regular expression>` in the server's `src/` and `test/`. A
server with no match needs no edit for this change.

### Before

<the old API or behaviour, with a code block>

### After

<the new API or behaviour, with a code block>

### Edit

<the exact edit a server makes: a code block it can apply>
```

- `version` matches the file name. `breaking` is exactly `true` or `false`.
- In a breaking note, every `## ` section is one change and has **Find:**,
  `### Before`, `### After` and `### Edit`. Two kinds of section are exempt:
  a heading starting `## Observable` lists changes a server may see that need
  no edit, and a heading starting `## Checked against` records which servers
  the note was tested on.
- Write the edit so it can be applied without reading the kit's source.
  Name the subpath (`@ryanhelms/mcp-kit/auth`), the symbol and the new call.

## A server's test failing after an upgrade

Look for the change in the notes first: the **Find:** pattern shows whether
your server is affected. A test that pinned kit wording (an error message, a
tool description, a `tools/list` capture) is listed under **Observable**.
Update the expectation, and say so in the PR.
