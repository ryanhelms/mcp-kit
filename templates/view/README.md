# View template

An MCP App view to copy into a server repo, for example as
`views/issue-board/`. It builds to one HTML file, `dist/index.html`, which the
server serves at its `ui://` resource. The example is an issue board; replace
it with your view.

## Copy it

1. Copy this folder into the server repo.
2. In `src/view.config.ts`, set `prefix`, `view`, `name` and `version` to match
   the server's `defineView`.
3. In `src/contract.ts`, write the shape of the view's data. Keep it the same as
   the `outputSchema` in `defineView`: the kit checks every result against it.
4. Set the package `name` in `package.json`.

Then install:

```bash
npm install
```

## Commands

| Command         | What it does                                                      |
| --------------- | ----------------------------------------------------------------- |
| `npm run build` | Type-checks, builds `dist/index.html`, then runs the budget check |
| `npm test`      | Component and page tests, then the token check                    |
| `npm run dev`   | Builds, then opens the dev host page                              |
| `npm run host`  | Opens the dev host page on the last build                         |

## Serve it from the server

```ts
const board = defineView<Ctx>({
  name: "acme_issue_board",
  title: "Issue board",
  description: "Open issues on one project, by status.",
  outputSchema: boardSchema,
  html: new URL("../views/issue-board/dist/index.html", import.meta.url),
  rowsKey: "rows",
  endpoints: ["issues.list"],
  run: async (args, ctx) => ({ summary, data }),
});
```

A run that reads several pages before it answers reports each one, so the
host can draw a status line and a bar while the view waits for its data
(`extra.reportProgress` on the server). It does nothing
when the caller did not ask for progress. Give `total` only when you know it:

```ts
run: async (args, ctx, extra) => {
  const pages = await ctx.client.issuePages(args.project_id);
  const rows = [];
  for (const [i, page] of pages.entries()) {
    rows.push(...(await page.read({ signal: extra.signal })));
    await extra.reportProgress?.({ done: i + 1, total: pages.length, message: `Read ${rows.length} issues` });
  }
  return { summary, data: { project, rows } };
},
```

The server reads the file once at startup. Build the view before the server
starts, for example as a step in the server's Dockerfile. When a change would
break a copy a host has cached, raise `major` in `defineView`: the URI becomes
`.../v2`.

## What is checked

- **Budget** (`scripts/check-budget.mjs`, run by `npm run build`). The built
  file travels with every `resources/read`, so its size is a cost on every
  render. `view-budget.json` sets the limits in bytes and gzipped bytes. The
  check also fails a build that is not one file (a `<script src>` or a
  stylesheet `<link>`), has no `lang` or `<title>`, or carries something shaped
  like a token. The example measured 684.2 KB, 180.3 KB gzipped, with the
  budget at 768 KB and 210 KB.
- **No animation** (`scripts/check-animation.mjs`, run by `npm run build`
  before Vite). The kit's design rules ban looping animation, and the kit's
  `no-animation` check reads the built HTML. The build strips every
  `@keyframes` and `animation` declaration from the stylesheets it reads,
  with the kit's `noAnimationCss()` PostCSS step in `vite.config.ts`, so
  a component library's spinner never reaches the bundle. That
  strip would hide a loop the view wrote itself, so this check reads the
  view's own stylesheets under `src/` first.
- **Tokens** (`scripts/check-tokens.mjs`, run by `npm test`). Every token the
  kit's host theming writes, and every token its loading skeleton and progress
  bar are drawn with, must be defined by the kit's
  `@ryanhelms/mcp-kit/view/tokens.css`, which must also have a dark theme.
- **Tests** (`npm test`). One test per component, and a page test that runs the
  page against the kit's fake host: the skeleton while the host holds the
  result (with the kit's `checkPendingSkeleton`), reading every page with real
  progress, a failed page, ready, empty, failed, asking and selecting.

## The dev host page

`npm run dev` opens `dev/host.html`. It loads the built file into a frame with
`sandbox="allow-scripts"` and the host's default CSP, and drives it with the
kit's fake host, as a real host would. Use it to see:

- light and dark, from the host's theme;
- **Host colours**, a sample host palette, to see host style variables reach
  the tokens;
- the loading states: **Pending** sends the tool's input and holds its
  result, so the static skeleton shows; **Reading** answers each further page
  after a pause, so you can watch rows append and the bar count up ("Read 10
  of 18"); **Page fails** fails the second page, to see Try again;
- the other states: result, empty and failed;
- everything the view sends (messages, model context, links, tool calls),
  listed on the right.

Rebuild (`npm run build`), then press a scenario button to load the new build.

## How the code is laid out

| Folder                      | What goes there                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `src/pages/`                | The page: connects the host to the components. Only pages use the kit's hooks.     |
| `src/components/atoms/`     | `Button`, `EmptyState`, `NoticeBar`, `SectionTitle`, `StatePill` (see its README). |
| `src/components/molecules/` | `ViewStatus`: the loading, empty and failed states.                                |
| `src/components/organisms/` | `RecordTable`: rows, selection, row actions, Load more.                            |
| `src/components/templates/` | `ViewFrame`: the title row, notice, body and footer.                               |
| `dev/`                      | The dev host page and its sample data. Not built into the view.                    |

Components take data and actions as inputs and never call the host; the page
does. Reuse an existing component before adding one here.

## Loading: a static skeleton and real progress

The kit's design rules ban looping animation, so the view never spins or shimmers:

- While the host holds the tool's result, `useToolResult().phase` is
  `waiting` or `pending` and the page draws `ViewSkeleton` in the shape of the
  content (here a table) through `ViewStatus`.
- The result is the first page. `useProgressivePages` reads the rest through
  `<prefix>_view_fetch`, one page per call, each within the host's 12 s
  app-call deadline. Rows append as they land; skeleton rows stand in for the
  next page; `ViewProgress`, in the footer under the rows, counts real rows
  and draws a bar only when the vendor gives a total.
- A failed page says so, keeps the rows read and offers Try again.

`ViewSkeleton` and `ViewProgress` come from `@ryanhelms/mcp-kit/view/react`.
Do not use a skeleton that sweeps. Choose a skeleton shape
(`table`, `board`, `calendar`, `cards`, `detail`) that matches your view.

## Rules the view follows

- One file, no network: the view needs no `_meta.ui.csp`. If it must reach an
  origin, declare that exact host in `defineView({ csp })`; the kit refuses `*`.
- No secrets: everything the build inlines ships to the host.
- Fonts come from the host or the system stack. The default CSP blocks fonts,
  even inlined ones.
- Create the view once, outside React (see `src/main.tsx`).
