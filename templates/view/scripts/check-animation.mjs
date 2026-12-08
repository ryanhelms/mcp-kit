// The view's own styles carry no looping animation.
//
// The build strips every @keyframes and animation declaration from the
// stylesheets it reads (noAnimationCss in vite.config.ts), so a component library's
// spinner never reaches the bundle. That strip would also remove a
// loop this view wrote for itself without a word, so this reads the view's
// own stylesheets, under src/, with the kit's scanner, and fails on the first
// `animation`, `@keyframes` or infinite `transition`. Exit 0 when nothing
// animates; 1 otherwise.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { findCssAnimation } from "@ryanhelms/mcp-kit/apps";

const root = join(import.meta.dirname, "..");

function* cssFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* cssFiles(path);
    else if (name.endsWith(".css")) yield path;
  }
}

const problems = [];
let files = 0;
for (const file of cssFiles(join(root, "src"))) {
  files++;
  for (const f of findCssAnimation(readFileSync(file, "utf8"), "stylesheet")) {
    problems.push(`${relative(root, file)}: ${f.found}`);
  }
}

if (files === 0) {
  console.error("check-animation: no stylesheet found under src/; the check matched nothing.");
  process.exit(1);
}
if (problems.length > 0) {
  console.error(
    `check-animation: ${problems.length} looping animation(s) in the view's own styles:`,
  );
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log(`check-animation: ${files} stylesheet(s), none animates.`);
