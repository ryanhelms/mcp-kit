/* CSP domains must be explicit hosts (rule csp-explicit-host).
 *
 * The spec lets resourceDomains carry a wildcard subdomain
 * (`https://*.example.com`); the kit does not. A view declares each origin it
 * reaches, so the host's CSP and the review of the view name the same hosts.
 */

const SCHEMES = new Set(["https:", "wss:"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * True for an origin with nothing else: `https://host[:port]` or
 * `wss://host[:port]`, or `http://`/`ws://` on loopback (development only).
 * Refuses a wildcard anywhere, a scheme-only source (`https:`), a CSP keyword
 * (`'self'`), `data:`, a path, a query, credentials, and a bare host.
 */
export function isExplicitHost(source: string): boolean {
  if (source.includes("*") || source.includes("'")) return false;
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return false;
  }
  if (!url.hostname || url.username || url.password) return false;
  if (url.search || url.hash) return false;
  // `new URL("https://a.example")` has pathname "/"; anything more is a path.
  if (url.pathname !== "/" && url.pathname !== "") return false;
  if (source.replace(/\/$/, "") !== `${url.protocol}//${url.host}`) return false;
  if (SCHEMES.has(url.protocol)) return true;
  return (url.protocol === "http:" || url.protocol === "ws:") && LOOPBACK.has(url.hostname);
}
