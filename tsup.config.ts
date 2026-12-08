import { copyFileSync, mkdirSync } from "node:fs";
import { build, defineConfig } from "tsup";

// A library, not a server: declaration files on, no shebang, ESM only.
// Each subpath export in package.json has its entry here, keyed by output
// path so the index.ts files cannot collide in dist/.
//
// view/index, view/react and testing/host run in the browser. Every
// dependency is external (tsup externalises dependencies and peers), so
// nothing Node-only can be bundled into them. test/view-bundle.test.ts walks
// their source imports: no node: module, and no zod of the kit's own. zod/v4
// and the SDK reach a view through ext-apps, from the project's own copies.
//
// React is neither a dependency nor a peer (some registries drop
// peerDependenciesMeta, so an optional peer would install everywhere), so tsup
// would bundle it. It is named external here: a view must run its project's
// one React, or every hook throws. test/view-dist.test.ts reads the build.
export default defineConfig({
  entry: {
    index: "src/index.ts",
    "contracts/index": "src/contracts/index.ts",
    "transport/index": "src/transport/index.ts",
    "auth/index": "src/auth/index.ts",
    "client/index": "src/client/index.ts",
    "util/index": "src/util/index.ts",
    "config/index": "src/config/index.ts",
    "dev/index": "src/dev/index.ts",
    "bin/mcp-kit-config": "src/bin/mcp-kit-config.ts",
    "catalog/index": "src/catalog/index.ts",
    "richtext/index": "src/richtext/index.ts",
    "compaction/index": "src/compaction/index.ts",
    "learning/index": "src/learning/index.ts",
    "primitives/index": "src/primitives/index.ts",
    "server/index": "src/server/index.ts",
    "apps/index": "src/apps/index.ts",
    "apps/contract/index": "src/apps/contract/index.ts",
    "testing/index": "src/testing/index.ts",
    "testing/host": "src/testing/host.ts",
    "view/index": "src/view/index.ts",
    "view/react": "src/view/react.ts",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  external: ["react", "react-dom", /^react\//, /^react-dom\//],
  sourcemap: true,
  clean: true,
  // The browser entries need DOM types for their declarations, and Bundler
  // resolution to follow ext-apps' extensionless type imports (see
  // tsconfig.view.json). tsc still checks the Node entries under NodeNext.
  dts: {
    compilerOptions: {
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      module: "ESNext",
      moduleResolution: "Bundler",
    },
  },
  onSuccess: async () => {
    // The tokens stylesheet is CSS, which tsup does not emit for an import it
    // never sees; it is copied as-is for @ryanhelms/mcp-kit/view/tokens.css.
    mkdirSync("dist/view", { recursive: true });
    copyFileSync("src/view/tokens.css", "dist/view/tokens.css");
    // A host takes apps/contract and must get nothing else with it. Code
    // splitting above turns that entry into a re-export of a chunk the apps
    // and view entries share, so it is built again on its own, unsplit, over
    // the split copy. Its declaration file from the build above already
    // imports nothing. test/contract-dist.test.ts reads the result.
    await build({
      config: false,
      entry: { "apps/contract/index": "src/apps/contract/index.ts" },
      format: ["esm"],
      target: "es2022",
      platform: "neutral",
      splitting: false,
      sourcemap: true,
      clean: false,
      dts: false,
      outDir: "dist",
      silent: true,
    });
  },
});
