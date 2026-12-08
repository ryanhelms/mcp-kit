/** Highest port number an OS will bind. */
export const MAX_PORT = 65535;

/**
 * Strict positive-integer parsing. `Number.parseInt` stops at the first
 * invalid character, so it silently accepted `3.7` as 3, `8790abc` as 8790 and
 * `1e5` — a plain typo for 100000 — as port **1**, which then no longer
 * matches a registered OAuth callback URL and presents as a baffling login
 * failure. The whole string must be the number. `max` bounds port variables so
 * an out-of-range value fails here, with a clear message, rather than inside
 * `listen()`.
 */
export function intEnv(name: string, fallback: number, max?: number): number {
  return intValue(name, process.env[name], fallback, max);
}

/** {@link intEnv} on a value already read, from any env object. */
export function intValue(
  name: string,
  raw: string | undefined,
  fallback: number,
  max?: number,
): number {
  if (!raw) return fallback;
  const value = raw.trim();
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  if (max !== undefined && n > max) {
    throw new Error(`${name} must be between 1 and ${max}, got "${raw}"`);
  }
  return n;
}

/**
 * Opt-IN flag: enabled only by exactly "true" after trimming. Trim first — a
 * .env loader trims values but a real environment variable keeps surrounding
 * whitespace, and the two config sources must not disagree about a
 * kill-switch. Never 1/yes/TRUE. Use for anything that fails open (writes).
 */
export function optInFlag(raw: string | undefined): boolean {
  return (raw ?? "").trim() === "true";
}

/**
 * Opt-OUT flag: disabled only by exactly "false" after trimming. The failure
 * mode here is fail-open — an untrimmed " false" would leave the feature on.
 */
export function optOutFlag(raw: string | undefined): boolean {
  return (raw ?? "").trim() !== "false";
}
