// The view's size and shape budget, run after every build.
//
// The built file is the resource text the host fetches with every
// resources/read, so its size is a cost on every render. It must also be one
// file: a <script src> or <link href> left in it points at an origin the CSP
// does not allow, and the view breaks only in the host. Anything a build
// inlines ships to the host, so a token-shaped string fails the build too.
//
// Exit 0 when every check passes; 1 with one line per problem otherwise.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const budget = JSON.parse(readFileSync(new URL("../view-budget.json", import.meta.url), "utf8"));
const path = new URL(`../${budget.file}`, import.meta.url);
const problems = [];

let html = "";
try {
  html = readFileSync(path, "utf8");
} catch {
  console.error(`check-budget: ${budget.file} is missing. Run vite build first.`);
  process.exit(1);
}

const bytes = Buffer.byteLength(html, "utf8");
const gzip = gzipSync(html, { level: 9 }).length;
if (!(budget.maxBytes > 0 && budget.maxGzipBytes > 0)) {
  problems.push("view-budget.json must set maxBytes and maxGzipBytes above 0");
}
if (bytes > budget.maxBytes)
  problems.push(`${bytes} bytes, over the ${budget.maxBytes}-byte budget`);
if (gzip > budget.maxGzipBytes) {
  problems.push(`${gzip} bytes gzipped, over the ${budget.maxGzipBytes}-byte budget`);
}
if (!/^\s*<!doctype html>/i.test(html)) problems.push("does not start with <!doctype html>");
if (!/<html[^>]*\slang="[^"]+"/i.test(html)) problems.push("the <html> element has no lang");
if (!/<title>[^<]+<\/title>/i.test(html)) problems.push("has no <title>");
for (const [what, pattern] of [
  ["a <script src>", /<script\b[^>]*\bsrc\s*=/i],
  ["a <link href> stylesheet", /<link\b[^>]*\brel\s*=\s*["']?stylesheet[^>]*>/i],
  ["a CSS @import of a URL", /@import\s+(?:url\()?["']?https?:/i],
]) {
  if (pattern.test(html)) problems.push(`is not one file: it has ${what}`);
}
for (const [what, pattern] of [
  ["an Anthropic API key", /sk-ant-[A-Za-z0-9_-]{8,}/],
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]) {
  if (pattern.test(html)) problems.push(`contains what looks like ${what}`);
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
if (problems.length > 0) {
  console.error(`check-budget: ${budget.file} (${kb(bytes)}, ${kb(gzip)} gzipped):`);
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log(
  `check-budget: ${budget.file} is ${kb(bytes)} (budget ${kb(budget.maxBytes)}), ` +
    `${kb(gzip)} gzipped (budget ${kb(budget.maxGzipBytes)}). One file, no tokens.`,
);
