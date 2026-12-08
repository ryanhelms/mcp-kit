import { z } from "zod";
import type { TokenSource } from "../auth/tokenSource.js";
import { tokenKey } from "../client/vendorClient.js";
import { McpKitError } from "../util/errors.js";
import type { CatalogOp } from "./types.js";

/*
 * The site context: which of the caller's tenants a request goes
 * to — an Atlassian cloud site, a Procore company, a Forma hub. The server
 * supplies a resolver that lists the sites the caller's own token can reach
 * (Atlassian: `accessible-resources`); the kit caches that list per caller
 * and is the only thing that turns a choice into the path parameter.
 *
 * - A site the caller names must be one the resolver returned. A value the
 *   resolver did not return is refused, never forwarded: the caller's input
 *   is a choice among the resolved sites, not an id to trust.
 * - With one site, it is chosen without asking. With several, the caller
 *   must choose; the refusal points at `<prefix>_list_sites`.
 * - Naming the path parameter directly (`cloudId`) goes through the same
 *   check, so it cannot be used to step around it.
 *
 * Three opt-in options; leaving them out keeps the default behaviour:
 *
 * - `header`: the chosen site's id also goes in a request header
 *   (Procore-Company-Id), on every op `header.when` selects. It replaces any
 *   copy of that header the server's own `headersFor` produced, so the
 *   verified choice is the only one sent.
 * - `unlisted: "pass-through"`: a value that names no listed site is sent to
 *   the vendor as the id, and the vendor decides with the caller's own token
 *   (Procore answers "app not installed for this company"). This
 *   cannot reach a site the token cannot: the request still carries only that
 *   caller's token, so access is the vendor's decision, as it is for any id.
 *   The kit does not treat the value as trusted. It is never added to the
 *   cached list, never shown by the list tool, and never becomes the site
 *   chosen without asking. It must look like an id (`isSiteId`). Whatever
 *   `isSiteId` allows, the kit refuses whitespace, control characters (a
 *   header break) and dot segments, and percent-encodes it in a path.
 * - `listTool`: the list tool's name, for hints and createListSitesTool.
 *
 * Four more, also opt-in:
 *
 * - `pickOnlySite: false`: a caller who names no site is asked to choose
 *   even when the list holds one, rather than given it without asking.
 * - `header.optional`: a header-only op whose caller named no site is sent
 *   without the header, and no site is chosen or listed for it.
 * - `contextDescription`: the description of the context field, in place of
 *   the kit's, so a server keeps its own wording.
 * - `listToolDescription`: the list tool's description.
 *
 * Two more, also opt-in:
 *
 * - `passThroughWithoutList`: with `unlisted: "pass-through"`, a value that
 *   looks like an id goes to the vendor as the id without listing the
 *   caller's sites first, so a call naming its company by id costs one
 *   request. A name or URL still lists. A listed id is sent as itself either
 *   way, so only the extra request goes. It needs the server's own
 *   `isSiteId`, one no name satisfies (Procore: digits), or a name would be
 *   sent as an id.
 * - `aliases`: other spellings of the key (`companyId` beside `company_id`).
 *   They choose like the key, never reach the query, and a value in one that
 *   names a different site from another is refused.
 */

export interface Site {
  /** What goes into the path, e.g. an Atlassian cloudId. */
  id: string;
  name?: string | undefined;
  url?: string | undefined;
  /** Anything else the resolver wants to show in list_sites (scopes, avatar…). */
  [extra: string]: unknown;
}

export interface SiteResolverInput {
  auth: TokenSource;
  /** The caller's current access token, already read once. */
  token: string;
}

export interface SiteContextOptions {
  /** The context key a caller chooses with. Default `site`. */
  key?: string;
  /** The path placeholder the chosen site's id fills. Default the key. */
  pathParam?: string;
  /** Lists the sites this caller can reach. */
  resolve: (input: SiteResolverInput) => Promise<readonly Site[]>;
  /** How long a caller's list is kept. Default 5 minutes. */
  ttlMs?: number;
  /** Callers kept at once; the oldest is dropped past it. Default 1,000. */
  maxCallers?: number;
  /** What a site is called in messages. Default "site". */
  label?: string;
  /**
   * Also send the chosen site's id as this request header, on the
   * ops `when` selects (default every op). An op it selects needs a site
   * even when its path names none.
   */
  header?: SiteHeaderPlacement | undefined;
  /**
   * A value that names no site in the caller's list. `"refuse"` (the
   * default) refuses it; `"pass-through"` sends it to the vendor as the id.
   */
  unlisted?: "refuse" | "pass-through";
  /**
   * Whether an unlisted value may be passed through. Default: 1 to
   * 128 letters, digits and `._:~-`, starting with a letter or digit.
   */
  isSiteId?: (value: string) => boolean;
  /** The list tool's name. Default `<prefix>_list_sites`. */
  listTool?: string;
  /**
   * Whether a caller who names no site is given the only one
   * without asking. Default true. False asks the caller to choose even then.
   */
  pickOnlySite?: boolean;
  /** The context field's description. Default the kit's own wording. */
  contextDescription?: string;
  /** The list tool's description. Default the kit's own wording. */
  listToolDescription?: string;
  /**
   * With `unlisted: "pass-through"`, send a value that passes
   * `isSiteId` without listing the caller's sites first. Default false.
   * Ignored without pass-through. Needs `isSiteId`: the default id shape
   * admits names, which would then be sent unlooked-up.
   */
  passThroughWithoutList?: boolean;
  /**
   * Other keys that name the site (`companyId`). Default none.
   * Each is read like the key, removed from the query, and must agree.
   */
  aliases?: readonly string[];
}

export interface SiteHeaderPlacement {
  /** The header name, e.g. `Procore-Company-Id`. */
  name: string;
  /** The ops that carry it. Default every op. */
  when?: (op: CatalogOp) => boolean;
  /**
   * When the caller names no site and the path needs none, send
   * the request without the header instead of choosing one. Default false.
   */
  optional?: boolean;
}

const DEFAULT_SITE_ID = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/;

/**
 * What no `isSiteId` can widen: an unlisted value never carries whitespace or
 * a control character (a header break), and is never a dot segment. A path
 * placement also percent-encodes it, so `/` and `%2F` cannot add a segment.
 */
const safeUnlisted = (value: string): boolean => {
  if (value.length > 256 || /\s/.test(value) || /^\.+$/.test(value)) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
};

/** The site context bound to one caller, as executeOp reads it. */
export interface SiteBinding {
  readonly key: string;
  readonly pathParam: string;
  readonly label: string;
  /** The header placement, when the context has one. */
  readonly header?: SiteHeaderPlacement | undefined;
  /** The other keys that name the site, in the order they are read. */
  readonly aliases?: readonly string[] | undefined;
  sites(): Promise<readonly Site[]>;
  /** The chosen site; refuses an unknown choice, no sites, or an ambiguous one. */
  choose(supplied: readonly string[], prefix: string): Promise<Site>;
}

export interface SiteContext {
  readonly key: string;
  readonly pathParam: string;
  readonly label: string;
  /** The list tool's name, when the server named it. */
  readonly listTool?: string | undefined;
  /** The list tool's description, when the server gave one. */
  readonly listToolDescription?: string | undefined;
  bind(auth: TokenSource): SiteBinding;
  /** The zod field to spread into a VendorProfile's contextSchema. */
  readonly contextSchema: Record<string, z.ZodOptional<z.ZodString>>;
  /** Forget every cached list (after a sign-in, say). */
  clear(): void;
}

/** Sites a value names: by id first, then URL, then name (which may be shared). */
function matching(sites: readonly Site[], value: string): Site[] {
  for (const field of ["id", "url", "name"] as const) {
    const found = sites.filter((s) => s[field] === value);
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * One row per site id, in first-seen order. A resolver may return one row per
 * product for the same site (Atlassian's accessible-resources lists a site
 * once for Jira and once for Confluence, each with its own scopes): the rows
 * merge. A field the first row lacks is taken from a later one, an
 * array field present in both (`scopes`) becomes their union, and any other
 * field keeps its first value.
 */
function clean(sites: readonly Site[]): Site[] {
  const byId = new Map<string, Site>();
  for (const site of sites) {
    if (typeof site?.id !== "string" || site.id === "") continue;
    const kept = byId.get(site.id);
    if (!kept) {
      byId.set(site.id, { ...site });
      continue;
    }
    for (const [field, value] of Object.entries(site)) {
      const had = kept[field];
      if (had === undefined) kept[field] = value;
      else if (Array.isArray(had) && Array.isArray(value))
        kept[field] = [...new Set([...had, ...value])];
    }
  }
  return [...byId.values()];
}

export function createSiteContext(opts: SiteContextOptions): SiteContext {
  const key = opts.key ?? "site";
  const pathParam = opts.pathParam ?? key;
  const label = opts.label ?? "site";
  const passThrough = opts.unlisted === "pass-through";
  const withoutList = passThrough && opts.passThroughWithoutList === true;
  if (opts.passThroughWithoutList === true && !opts.isSiteId) {
    // The default id shape admits names ("Acme"), which would then be sent
    // as ids without being looked up.
    throw new McpKitError(
      "passThroughWithoutList needs the server's own isSiteId.",
      "Pass an isSiteId that no site name can satisfy (Procore: digits only).",
    );
  }
  const aliases = opts.aliases && opts.aliases.length > 0 ? [...opts.aliases] : undefined;
  const pickOnlySite = opts.pickOnlySite ?? true;
  const isSiteId = opts.isSiteId ?? ((value: string) => DEFAULT_SITE_ID.test(value));
  const ttlMs = opts.ttlMs ?? 5 * 60_000;
  const maxCallers = opts.maxCallers ?? 1000;
  const cache = new Map<string, { sites: Site[]; expiresAt: number }>();
  // One resolver call per caller at a time: concurrent requests share it.
  const inflight = new Map<string, Promise<Site[]>>();

  const resolveOnce = async (auth: TokenSource, token: string, id: string): Promise<Site[]> => {
    const sites = clean(await opts.resolve({ auth, token }));
    cache.delete(id);
    if (cache.size >= maxCallers) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(id, { sites, expiresAt: Date.now() + ttlMs });
    return sites;
  };

  const load = async (auth: TokenSource): Promise<Site[]> => {
    const token = await auth.getAccessToken();
    const id = tokenKey(token);
    const hit = cache.get(id);
    if (hit && hit.expiresAt > Date.now()) return hit.sites;
    const pending = inflight.get(id);
    if (pending) return pending;
    const started = resolveOnce(auth, token, id).finally(() => inflight.delete(id));
    inflight.set(id, started);
    return started;
  };

  const bind = (auth: TokenSource): SiteBinding => ({
    key,
    pathParam,
    label,
    ...(opts.header ? { header: opts.header } : {}),
    ...(aliases ? { aliases } : {}),
    sites: () => load(auth),
    async choose(supplied, prefix) {
      const unlistedId = (value: string) => passThrough && safeUnlisted(value) && isSiteId(value);
      // Every value is an id the vendor will decide on, so no list.
      const needsList = !withoutList || supplied.length === 0 || !supplied.every(unlistedId);
      const sites = needsList ? await load(auth) : [];
      const listTool = opts.listTool ?? `${prefix}_list_sites`;
      // Without aliases, the 0.15 wording: the key and the path parameter.
      const keys = aliases
        ? [key, ...(pathParam === key ? [] : [pathParam]), ...aliases]
        : [key, pathParam];
      let chosen: Site | undefined;
      for (const value of supplied) {
        const found = needsList ? matching(sites, value) : [];
        if (found.length > 1) {
          // A name two sites share: refuse rather than pick the first.
          throw new McpKitError(
            `${found.length} ${label}s are named as given in "${key}"; choose one by id.`,
            `Candidates: ${found.map((s) => `${s.id}${s.url ? ` (${s.url})` : ""}`).join(", ")}.`,
          );
        }
        let site = found[0];
        // Pass-through: an id-shaped value goes to the vendor, which decides.
        // A fresh object, never stored, so it cannot be listed or defaulted.
        if (!site && unlistedId(value)) {
          site = { id: value };
        }
        // The value is the caller's, and may be private: name only the key.
        if (!site) {
          throw new McpKitError(
            `The ${label} given in "${key}" is not one this caller can reach.`,
            `Call ${listTool} for the ${label}s this sign-in can use.`,
          );
        }
        if (chosen && chosen.id !== site.id) {
          throw new McpKitError(
            `Conflicting ${label} choices in ${keys.map((k) => `"${k}"`).join(" and ")}.`,
            `Pass one ${label}.`,
          );
        }
        chosen = site;
      }
      if (chosen) return chosen;
      if (sites.length === 1 && pickOnlySite) return sites[0]!;
      if (sites.length === 0) {
        throw new McpKitError(
          `This sign-in has no ${label}s to work in.`,
          `Grant the app access to a ${label}, then sign in again.`,
        );
      }
      if (sites.length === 1) {
        throw new McpKitError(
          `Choose a ${label} with "${key}".`,
          `Call ${listTool} and pass the ${label}'s id, name or URL as ${key}.`,
        );
      }
      throw new McpKitError(
        `This sign-in can reach ${sites.length} ${label}s; choose one with "${key}".`,
        `Call ${listTool} and pass the ${label}'s id, name or URL as ${key}.`,
      );
    },
  });

  return {
    key,
    pathParam,
    label,
    ...(opts.listTool ? { listTool: opts.listTool } : {}),
    ...(opts.listToolDescription ? { listToolDescription: opts.listToolDescription } : {}),
    bind,
    contextSchema: {
      [key]: z
        .string()
        .optional()
        .describe(
          opts.contextDescription ??
            `Which ${label} to work in: its id, name or URL from ${opts.listTool ?? "the list_sites tool"}. Omit when this sign-in has only one.`,
        ),
    },
    clear: () => cache.clear(),
  };
}
