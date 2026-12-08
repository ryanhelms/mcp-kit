// The tokens the kit's host theming adapter writes, and the tokens its
// loading skeleton and progress bar are drawn with, must be defined by the
// kit's own stylesheet, @ryanhelms/mcp-kit/view/tokens.css. If a token is
// renamed, the host's look silently stops reaching that part of the view, or
// a skeleton falls back to the kit's built-in colours; this check fails
// instead. It also confirms the stylesheet has a dark theme, under the
// selector the kit's view sets.
//
// A plain Node script rather than a Vitest file, so the view's TypeScript
// never needs Node's types. Exit 0 when both checks pass; 1 otherwise.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { HOST_STYLE_TOKEN_MAP, VIEW_LOADING_TOKENS } from "@ryanhelms/mcp-kit/apps/contract";

const require = createRequire(import.meta.url);
const file = require.resolve("@ryanhelms/mcp-kit/view/tokens.css");
const css = readFileSync(file, "utf8");
const problems = [];
const tokens = [
  ...new Set([...Object.values(HOST_STYLE_TOKEN_MAP).flat(), ...VIEW_LOADING_TOKENS]),
];
for (const name of tokens) {
  if (!new RegExp(`${name}\\s*:`).test(css)) problems.push(`${name} is not defined`);
}
if (!css.includes(':root[data-theme="dark"]')) problems.push('no :root[data-theme="dark"] rule');

if (problems.length > 0) {
  console.error(`check-tokens: ${file}:`);
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log(
  `check-tokens: the kit's tokens.css defines all ${tokens.length} adapter and loading tokens and has a dark theme.`,
);
