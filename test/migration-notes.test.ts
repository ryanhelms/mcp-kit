import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/*
 * A commit or PR marked as breaking must add the migration note for
 * the version it will be released in. Each case builds a small git repository
 * with the kit's own package.json version and runs the real script against it,
 * so a red here is the same red CI would show.
 */

const root = join(import.meta.dirname, "..");
const script = join(root, "scripts", "check-migration-notes.mjs");

const NOTE = `---
version: 0.12.0
breaking: true
---

# mcp-kit 0.12.0

Removes the old thing.

## 1. oldThing is gone

**Find:** \`oldThing\` in src and test.

### Before

\`oldThing()\`

### After

\`newThing()\`

### Edit

Replace \`oldThing(\` with \`newThing(\`.
`;

let repo: string;
let base: string;

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(message: string, files: Record<string, string> = {}): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git("add", "-A");
  git("commit", "--allow-empty", "-q", "-m", message);
}

function check(env: Record<string, string> = {}, ...args: string[]) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, PR_TITLE: "", PR_BODY: "", ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "kit-migration-notes-"));
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");
  commit("chore: base", { "package.json": JSON.stringify({ version: "0.11.0" }) });
  base = git("rev-parse", "HEAD");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("check-migration-notes --base", () => {
  it("passes a range with no breaking marker", () => {
    commit("feat(core): add a thing", { "src/a.ts": "export const a = 1;\n" });
    const r = check({}, "--base", base);
    expect(r.out).toContain("No breaking change marked");
    expect(r.status).toBe(0);
  });

  it("refuses a `!` subject that adds no note, then passes once the note is added", () => {
    commit("feat(core)!: remove oldThing", { "src/a.ts": "export {};\n" });
    const red = check({}, "--base", base);
    expect(red.out).toContain("docs/migrations/0.12.0.md is not added or changed");
    expect(red.status).toBe(1);

    commit("docs(core): migration note", { "docs/migrations/0.12.0.md": NOTE });
    const green = check({}, "--base", base);
    expect(green.out).toContain("Migration notes: ok");
    expect(green.status).toBe(0);
  });

  it("refuses a BREAKING CHANGE footer, and its BREAKING-CHANGE synonym", () => {
    commit("refactor: rename\n\nBREAKING CHANGE: oldThing is now newThing");
    expect(check({}, "--base", base).status).toBe(1);
    git("reset", "-q", "--hard", base);
    commit("refactor: rename\n\nBREAKING-CHANGE: oldThing is now newThing");
    expect(check({}, "--base", base).status).toBe(1);
  });

  it("reads the PR title, which becomes the squash subject on main", () => {
    commit("wip", { "src/a.ts": "export {};\n" });
    expect(check({ PR_TITLE: "feat(core)!: remove oldThing" }, "--base", base).status).toBe(1);
    expect(check({ PR_TITLE: "feat(core): add newThing" }, "--base", base).status).toBe(0);
  });

  it("does not take a `!` outside the type as a marker", () => {
    commit("fix: handle a value that ends in ! properly");
    commit("docs: explain why foo!: is not special");
    expect(check({}, "--base", base).status).toBe(0);
  });

  it("refuses a note that says breaking: false for a breaking change", () => {
    commit("feat!: remove oldThing", {
      "docs/migrations/0.12.0.md": NOTE.replace("breaking: true", "breaking: false"),
    });
    const r = check({}, "--base", base);
    expect(r.out).toContain("must say breaking: true");
    expect(r.status).toBe(1);
  });

  it("refuses a breaking note whose change has no Edit section", () => {
    commit("feat!: remove oldThing", {
      "docs/migrations/0.12.0.md": NOTE.replace("### Edit", "### Notes"),
    });
    const r = check({}, "--base", base);
    expect(r.out).toContain('"1. oldThing is gone" has no ### Edit');
    expect(r.status).toBe(1);
  });

  it("names the major for a 1.x release", () => {
    git("reset", "-q", "--hard", base);
    commit("chore: one", { "package.json": JSON.stringify({ version: "1.4.2" }) });
    const one = git("rev-parse", "HEAD");
    commit("feat!: remove oldThing");
    expect(check({}, "--base", one).out).toContain("docs/migrations/2.0.0.md");
  });
});

describe("the kit's own notes", () => {
  it("are all in the format the repair workflow reads", () => {
    const r = spawnSync(process.execPath, [script, "--validate"], { cwd: root, encoding: "utf8" });
    expect(`${r.stdout}${r.stderr}`).toContain("Migration notes: ok");
    expect(r.status).toBe(0);
  });
});
