import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/*
 * Where a view's built HTML lives. Node-only: it reads the file system.
 */

export interface ViewHtmlUrlOptions {
  /** Directories to climb from `from` before giving up. Default 4. */
  maxDepth?: number;
  /** The view folder under each candidate. Default `views`. */
  viewsDir?: string;
}

/**
 * The built HTML of view `view`: `<viewsDir>/<view>/dist/index.html`, found
 * by walking up from `from` (pass `import.meta.url`) to the first directory
 * that holds it. So the path is right from `src/views/` (tsx, vitest) and
 * from `dist/index.js` (a bundle) alike. A missing build throws, naming every
 * place it looked: the kit reads the file once at startup, and a server
 * without its view should fail to start, not serve an empty frame.
 */
export function viewHtmlUrl(view: string, from: string | URL, opts: ViewHtmlUrlOptions = {}): URL {
  const viewsDir = opts.viewsDir ?? "views";
  const looked: string[] = [];
  let dir = dirname(fileURLToPath(from));
  for (let depth = 0; depth < (opts.maxDepth ?? 4); depth++) {
    const candidate = join(dir, viewsDir, view, "dist", "index.html");
    if (existsSync(candidate)) return pathToFileURL(candidate);
    looked.push(candidate);
    dir = dirname(dir);
  }
  throw new Error(
    `The ${view} view is not built: none of ${looked.join(", ")} exists. ` +
      `Run \`npm run build -w ${viewsDir}/${view}\`.`,
  );
}
