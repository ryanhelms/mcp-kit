import { McpKitError } from "../util/errors.js";
import { developerLabel } from "./contract.js";
import type { ConfigMode } from "./mode.js";

/**
 * The developer on a laptop is the `oid` claim of the App
 * Configuration token dev:up minted. The token is decoded, not verified: the
 * oid only chooses which label to read in a development store, it grants
 * nothing, and the store itself authorises the request.
 *
 * Local mode only: refused when deployed, where there is no developer. Gives
 * undefined (no developer, shared values only) for a token it cannot read or
 * whose oid is not a GUID.
 */
export function developerFromToken(accessToken: string, mode: ConfigMode): string | undefined {
  if (mode !== "local") {
    throw new McpKitError("A developer is a local-only notion; it is never read when deployed.");
  }
  const parts = accessToken.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  let oid: unknown;
  try {
    oid = (JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { oid?: unknown })
      .oid;
  } catch {
    return undefined;
  }
  if (typeof oid !== "string") return undefined;
  try {
    return developerLabel(oid).slice("dev:".length);
  } catch {
    return undefined;
  }
}
