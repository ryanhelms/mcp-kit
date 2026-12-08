import type { TokenSource } from "../auth/tokenSource.js";
import type { SiteContext } from "../catalog/site.js";
import { z } from "zod";
import { listEnvelope } from "../compaction/envelope.js";
import { compactUnknown } from "../compaction/generic.js";
import { defineTool, type KitToolContext, type RegisteredTool } from "./types.js";

export interface ListSitesToolOptions<Ctx extends KitToolContext> {
  prefix: string;
  site: SiteContext;
  /** The caller's credential. Default `ctx.auth`. */
  authOf?: (ctx: Ctx) => TokenSource;
  /** The tool's name. Default the site's `listTool`, else `<prefix>_list_sites`. */
  name?: string;
  /** The tool's description. Default the site's `listToolDescription`, else the kit's. */
  description?: string;
  /**
   * List one page from the vendor instead of the cached list. The
   * tool then takes `page` (1-based) and `per_page`, and answers with the
   * page's rows, compacted, plus its `total`, `nextCursor`, `hint` and the
   * server's own `discovery` block. The rows are the server's as it returns
   * them (Procore's numeric ids stay numbers); a choice is still checked
   * against the site context, never against this page. Default: no paging.
   */
  page?: (input: SiteListPageInput, ctx: Ctx) => Promise<SiteListPage>;
  /** The page inputs' bounds. Default 20 a page, at most 100, pages up to 1,000,000. */
  paging?: SiteListPaging;
}

/** The page the list tool asks for, defaults applied. */
export interface SiteListPageInput {
  page: number;
  perPage: number;
}

/** One page of sites, as the server read it. */
export interface SiteListPage {
  rows: readonly unknown[];
  total?: number | undefined;
  nextCursor?: string | undefined;
  hint?: string | undefined;
  /** The server's discovery metadata (environment, paging state), passed through as is. */
  discovery?: unknown;
}

export interface SiteListPaging {
  defaultPerPage?: number;
  maxPerPage?: number;
  maxPage?: number;
}

function pagingSchema(paging: SiteListPaging = {}) {
  const defaultPerPage = paging.defaultPerPage ?? 20;
  const maxPerPage = paging.maxPerPage ?? 100;
  return {
    defaultPerPage,
    schema: {
      page: z
        .number()
        .int()
        .min(1)
        .max(paging.maxPage ?? 1_000_000)
        .optional()
        .describe("One-based page number; follow nextCursor when supplied."),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(maxPerPage)
        .optional()
        .describe(
          `Requested page size, from 1 to ${maxPerPage} (default ${defaultPerPage}). Responses remain byte-budgeted.`,
        ),
    },
  };
}

/**
 * `<prefix>_list_sites`: the sites this caller's sign-in can
 * reach, from the server's resolver through the kit's per-caller cache — the
 * same list a `site` choice is checked against. Named by
 * `opts.name`, else the site context's `listTool`.
 */
export function createListSitesTool<Ctx extends KitToolContext>(
  opts: ListSitesToolOptions<Ctx>,
): RegisteredTool<Ctx> {
  const { site, prefix } = opts;
  const name = opts.name ?? site.listTool ?? `${prefix}_list_sites`;
  const title = `List ${site.label}s`;
  const description =
    opts.description ??
    site.listToolDescription ??
    `Lists the ${site.label}s this sign-in can reach: id, name and URL. With one, every ` +
      `${prefix} call uses it without asking. With several, pass the chosen one's id, name or URL ` +
      `as "${site.key}" on each call.`;
  const listPage = opts.page;
  if (listPage) {
    const { schema, defaultPerPage } = pagingSchema(opts.paging);
    return defineTool<Ctx, typeof schema>({
      name,
      title,
      description,
      inputSchema: schema,
      handler: async (args, ctx) => {
        const read = await listPage(
          { page: args.page ?? 1, perPage: args.per_page ?? defaultPerPage },
          ctx,
        );
        return {
          ...compactUnknown([...read.rows]),
          ...(read.total === undefined ? {} : { total: read.total }),
          ...(read.nextCursor === undefined ? {} : { nextCursor: read.nextCursor }),
          ...(read.hint === undefined ? {} : { hint: read.hint }),
          ...(read.discovery === undefined ? {} : { discovery: read.discovery }),
        };
      },
    });
  }
  return defineTool<Ctx, Record<string, never>>({
    name,
    title,
    description,
    inputSchema: {},
    handler: async (_args, ctx) => {
      const sites = await site.bind(opts.authOf ? opts.authOf(ctx) : ctx.auth).sites();
      const hint =
        sites.length === 0
          ? `No ${site.label}s: grant the app access to one, then sign in again.`
          : sites.length === 1
            ? `One ${site.label}: it is used without asking.`
            : `${sites.length} ${site.label}s: pass ${site.key} on each call to choose one.`;
      return listEnvelope([...sites], { total: sites.length, hint });
    },
  });
}
