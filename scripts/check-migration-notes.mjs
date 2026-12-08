#!/usr/bin/env node
/*
 * Every breaking kit change ships a migration note.
 *
 *   node scripts/check-migration-notes.mjs --base <rev> [--head <rev>]
 *   node scripts/check-migration-notes.mjs --validate
 *
 * With --base, it reads every commit message in <base>..<head>, plus the pull
 * request's title and body from PR_TITLE and PR_BODY (a squash merge makes the
 * title the commit subject on main). If any of them marks a breaking change
 * (a conventional `type!:` or `type(scope)!:` subject, or a `BREAKING CHANGE:`
 * or `BREAKING-CHANGE:` footer), the range must add or change
 * docs/migrations/<next>.md, where <next> is the version release-please will
 * cut, and that note must say `breaking: true`.
 *
 * With --validate, it checks the format of every note in docs/migrations/.
 * Both modes exit 1 on a problem and print each one; exit 0 otherwise.
 *
 * The format is in docs/migrations/README.md. It is checked here, not only
 * described there, because tools and servers read these files
 * from node_modules and must be able to rely on it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import console from "node:console";
import process from "node:process";
import { pathToFileURL } from "node:url";

const NOTES_DIR = "docs/migrations";
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** A conventional-commit subject with `!` before the colon. */
const BANG_SUBJECT = /^[a-z][a-z0-9-]*(\([^)]*\))?!:\s/i;
/** The conventional-commit footer; `BREAKING-CHANGE` is its synonym. */
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:\s/m;

/** Whether one commit message (subject and body) marks a breaking change. */
export function isBreaking(message) {
  const text = String(message ?? "").replace(/\r\n/g, "\n");
  const subject = text.split("\n", 1)[0].trim();
  return BANG_SUBJECT.test(subject) || BREAKING_FOOTER.test(text);
}

/**
 * The version release-please cuts for a breaking change from `current`. This
 * repo sets bump-minor-pre-major, so below 1.0.0 a breaking change bumps the
 * minor (0.11.0 to 0.12.0); from 1.0.0 it bumps the major.
 */
export function nextBreakingVersion(current) {
  const m = VERSION.exec(String(current).trim());
  if (!m) throw new Error(`not a release version: ${current}`);
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
}

/**
 * Parses a note's front matter: `---`, `key: value` lines, `---`. Returns
 * null when the file does not start with one.
 */
export function frontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text.replace(/\r\n/g, "\n"));
  if (!m) return null;
  const out = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim());
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

/** Format problems in one note; an empty list means it is valid. */
export function validateNote(fileName, text) {
  const problems = [];
  const version = fileName.replace(/\.md$/, "");
  if (!VERSION.test(version)) return [`${fileName}: the file name is not <version>.md`];
  const fm = frontMatter(text);
  if (!fm) return [`${fileName}: no front matter (--- version, breaking ---) at the top`];
  if (fm.version !== version) {
    problems.push(`${fileName}: front matter says version ${fm.version ?? "(none)"}`);
  }
  if (fm.breaking !== "true" && fm.breaking !== "false") {
    problems.push(`${fileName}: breaking must be exactly true or false`);
  }
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  if (!body.split("\n").includes(`# mcp-kit ${version}`)) {
    problems.push(`${fileName}: no "# mcp-kit ${version}" heading`);
  }
  if (fm.breaking === "true") {
    // Each breaking change is a "## " section with these three parts, so the
    // repair workflow can find what to look for and what to write.
    const sections = body.split(/^## /m).slice(1);
    const changes = sections.filter((s) => !/^(Checked against|Observable)/.test(s));
    if (changes.length === 0) problems.push(`${fileName}: breaking, but no "## " change section`);
    for (const section of changes) {
      const title = section.split("\n", 1)[0];
      for (const part of ["**Find:**", "### Before", "### After", "### Edit"]) {
        if (!section.includes(part)) problems.push(`${fileName}: "${title}" has no ${part}`);
      }
    }
  }
  return problems;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function parseArgs(argv) {
  const opts = { head: "HEAD" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--validate") opts.validate = true;
    else if (a === "--base") opts.base = argv[++i];
    else if (a === "--head") opts.head = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function validateAll() {
  if (!existsSync(NOTES_DIR)) return [`${NOTES_DIR}/ does not exist`];
  const files = readdirSync(NOTES_DIR).filter((f) => f.endsWith(".md") && f !== "README.md");
  if (files.length === 0) return [`${NOTES_DIR}/ holds no notes`];
  return files.flatMap((f) => validateNote(f, readFileSync(join(NOTES_DIR, f), "utf8")));
}

function checkRange(base, head) {
  // %x00 separates messages, since a body can hold any other character.
  const messages = git(["log", "--format=%B%x00", `${base}..${head}`])
    .split("\0")
    .map((m) => m.trim())
    .filter((m) => m !== "");
  const prText = [process.env.PR_TITLE, process.env.PR_BODY].filter(Boolean).join("\n\n");
  if (prText !== "") messages.push(prText);
  const breaking = messages.filter(isBreaking);
  if (breaking.length === 0) {
    console.log(`No breaking change marked in ${base}..${head} (${messages.length} message(s)).`);
    return [];
  }
  const current = JSON.parse(git(["show", `${base}:package.json`])).version;
  const next = nextBreakingVersion(current);
  const path = `${NOTES_DIR}/${next}.md`;
  const subjects = breaking.map((m) => `  - ${m.split("\n", 1)[0]}`).join("\n");
  console.log(`Breaking change(s) marked, so ${path} is required:\n${subjects}`);
  const touched = git(["diff", "--name-status", `${base}..${head}`, "--", path]).trim();
  if (!/^[AM]\s/m.test(touched)) {
    return [
      `${path} is not added or changed in ${base}..${head}. A breaking change ships a ` +
        `migration note for the version it will be released in (${current} -> ${next}). ` +
        `See ${NOTES_DIR}/README.md.`,
    ];
  }
  const text = git(["show", `${head}:${path}`]);
  const problems = validateNote(`${next}.md`, text);
  if (frontMatter(text)?.breaking !== "true") {
    problems.push(`${path}: a breaking release's note must say breaking: true`);
  }
  return problems;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let problems;
  if (opts.validate) problems = validateAll();
  else if (opts.base) problems = checkRange(opts.base, opts.head);
  else throw new Error("pass --base <rev> or --validate");
  for (const p of problems) console.error(`::error::${p}`);
  if (problems.length > 0) process.exit(1);
  console.log("Migration notes: ok");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
