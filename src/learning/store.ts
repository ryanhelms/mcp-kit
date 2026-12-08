import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { McpKitError } from "../util/errors.js";
import { log } from "../util/logger.js";
import type { CompiledPlan } from "./types.js";

/**
 * Where learning state lives and how it is bounded. The vendor resolves the
 * paths from its own app dir and config overrides; the kit never picks them.
 */
export interface LearningConfig {
  /** Tool-name prefix: plan names must match `<prefix>_<snake_case>`. */
  prefix: string;
  compiledDir: string;
  intentLogPath: string;
  /** Max compiled tools persisted + registered; LRU beyond this. */
  compiledCap: number;
  /** Similar-intent count that triggers promote_hint. */
  promoteAfter: number;
  /**
   * The master switch: off in bearer mode, where the intent log and
   * compiled tools would be process-wide state shared across users. When
   * false: nothing records, nothing promotes, nothing compiled registers.
   */
  enabled: boolean;
}

/**
 * The tool-name shape validatePromote enforces on the promote path. Repeated
 * here because a plan file can also arrive on disk without ever passing through
 * the validator, and the name becomes a file name under the compiled dir.
 */
export function planNamePattern(prefix: string): RegExp {
  return new RegExp(`^${prefix}_[a-z][a-z0-9_]{0,64}$`);
}

/**
 * Belt and braces over isValidPlan: this name is joined onto the compiled dir
 * and handed to writeFileSync and unlinkSync, so a separator or a `..` segment
 * would write — and evict — outside the store. Refuse rather than sanitize.
 */
export function planFileName(name: string, learning: LearningConfig): string {
  if (
    !planNamePattern(learning.prefix).test(name) ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes("\0")
  ) {
    throw new McpKitError(
      `Refusing to use "${name}" as a compiled plan file name.`,
      `Compiled tool names must match ${learning.prefix}_<snake_case>.`,
    );
  }
  return `${name}.json`;
}

/**
 * A plan file is untrusted input: it can be hand-edited, half-written by a
 * crash, or synced from elsewhere. Anything that does not typecheck at runtime
 * is skipped — one bad file must never take the server down, because
 * loadCompiled runs on every server construction (every request over HTTP).
 */
export function isValidPlan(value: unknown, learning: LearningConfig): value is CompiledPlan {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Partial<CompiledPlan>;
  return (
    typeof p.name === "string" &&
    // Shape-checked, not just non-empty: the name is also the file name, and
    // touchPlan rewrites that file on every compiled-tool call.
    planNamePattern(learning.prefix).test(p.name) &&
    typeof p.endpointId === "string" &&
    typeof p.cluster === "string" &&
    Array.isArray(p.params) &&
    p.params.every(
      (param) =>
        typeof param?.name === "string" &&
        (param.type === "string" || param.type === "number" || param.type === "boolean"),
    ) &&
    typeof p.argTemplate === "object" &&
    p.argTemplate !== null &&
    Object.values(p.argTemplate).every((v) => typeof v === "string") &&
    typeof p.description === "string"
  );
}

export function loadCompiled(learning: LearningConfig): CompiledPlan[] {
  if (!learning.enabled) return [];
  const dir = learning.compiledDir;
  if (!existsSync(dir)) return [];
  const plans: CompiledPlan[] = [];
  const seen = new Set<string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch {
      log.warn("skipping unreadable compiled plan", { file });
      continue;
    }
    if (!isValidPlan(parsed, learning)) {
      log.warn("skipping malformed compiled plan", { file });
      continue;
    }
    if (seen.has(parsed.name)) {
      log.warn("skipping duplicate compiled plan name", { file, name: parsed.name });
      continue;
    }
    seen.add(parsed.name);
    plans.push({ ...parsed, hits: parsed.hits ?? 0, lastUsedAt: parsed.lastUsedAt ?? "" });
  }
  return plans;
}

export function saveCompiled(learning: LearningConfig, plan: CompiledPlan): void {
  mkdirSync(learning.compiledDir, { recursive: true });
  writeFileSync(
    join(learning.compiledDir, planFileName(plan.name, learning)),
    JSON.stringify(plan, null, 2),
    {
      mode: 0o600,
    },
  );
}

/** Removes the least-recently-used plan when the cap is reached. */
export function evictLru(
  learning: LearningConfig,
  plans: CompiledPlan[],
): CompiledPlan | undefined {
  if (plans.length < learning.compiledCap) return undefined;
  const oldest = [...plans].sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt))[0];
  if (!oldest) return undefined;
  const path = join(learning.compiledDir, planFileName(oldest.name, learning));
  if (existsSync(path)) unlinkSync(path);
  return oldest;
}

export function touchPlan(learning: LearningConfig, plan: CompiledPlan): void {
  plan.lastUsedAt = new Date().toISOString();
  plan.hits += 1;
  saveCompiled(learning, plan);
}
