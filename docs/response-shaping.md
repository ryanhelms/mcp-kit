# Response shaping: op-aware hooks, deep `fields`, `detail` by declaration

Three things in `executeOp` let a server with deep payloads
(Notion: block children, property values, rich-text arrays) return the
values a caller names. None of them changes a server that does not opt in.

## `shapePayload` receives the op

```ts
shapePayload?: (payload: unknown, hints: CursorHints, op: CatalogOp) => unknown;
```

The op is the third argument, so one hook can shape `blocks.children` and
`pages.get` differently. An existing two-argument hook keeps working.
`hints.fields` is set only when the caller asked for `fields`; otherwise the
hints are `{ page }`, exactly as before.

## `fields` is applied before the depth limits

List rows are cut at array depth 2 and object depth 3; deeper values become
`[N items, omitted]`. The kit's shaping (`compactUnknown`, `compactDetail`) now
keeps only the named paths first. Walking a named path costs no depth, so
`properties.Name.title.plain_text` arrives whole.

- Paths still name keys as the shaped row has them: noise keys (`links`,
  `meta`, …) are stripped and JSON:API attributes are merged up.
- The value at the end of a path is shaped like a top-level key of the row. A
  one-segment path such as `properties` gives the same output as before, with
  the ordinary limits below it. Name the deeper path to get the deeper value.
- Free text is still cut on lists, and the byte budget still applies.
- A vendor `shapePayload` hook that ignores `hints.fields` still has its result
  projected afterwards, as before. Its own depth limits then still apply.
- Projection works on the response only. Protected context
  ([protected-context.md](protected-context.md)) is checked before the request,
  whether or not `fields` is set.

## `detail` on any read that declares one record

`CatalogOp.returnsRecord` is optional:

| `returnsRecord` | `detail: true` applies when                         |
| --------------- | --------------------------------------------------- |
| unset           | the op is a GET whose id ends in `.get` (unchanged) |
| `true`          | the op is not a write, whatever its method or id    |
| `false`         | never, even for a `*.get`                           |

A POST read must also be declared `writes: false`, because `op()` marks every
non-GET as a write by default. `isDetailRead` makes the decision, and
`<prefix>_view_fetch` uses it too, so a declared op also gets the record shape
in views.

`<prefix>_call` still accepts only GET reads and still describes `detail` as a
`*.get` option; widening those belongs to the POST-read work.
