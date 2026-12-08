import { readFileSync } from "node:fs";
import { noAnimationCss } from "@ryanhelms/mcp-kit/apps";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { defineConfig } from "vitest/config";

// The dev host page (dev/host.html) loads the BUILT view, read fresh from
// dist/ on every load, so a rebuild shows on the next reload. Vite's own HTML
// handling would inject its client script into the view, which the view's
// CSP refuses; this hands the file over untouched.
function builtView(): Plugin {
  return {
    name: "built-view",
    configureServer(server) {
      server.middlewares.use("/__view.html", (_req, res) => {
        try {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(readFileSync("dist/index.html"));
        } catch {
          res.statusCode = 404;
          res.end("dist/index.html is missing: run npm run build first.");
        }
      });
    },
  };
}

// One view, one HTML file: every script and style is inlined, so the view
// runs under the host's default CSP (inline only, no origins) and its
// resource needs no _meta.ui.csp. The server reads dist/index.html once at
// startup and serves it at ui://<prefix>/<view>/v<major>.
export default defineConfig({
  plugins: [react(), viteSingleFile(), builtView()],
  // The kit's design rules ban looping animation, and its no-animation check
  // reads the built HTML. A component library's spinner would fail it, so
  // every stylesheet the build reads loses its @keyframes and animation
  // declarations. Keep the view's own
  // styles still: scripts/check-animation.mjs reads them before this strip.
  css: { postcss: { plugins: [noAnimationCss()] } },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    // A source map would be inlined too, and travel with every resources/read.
    sourcemap: false,
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
