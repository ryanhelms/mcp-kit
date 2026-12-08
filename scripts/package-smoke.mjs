import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import process from "node:process";
import { log } from "node:console";

// All temporary artifacts stay in this repository. No sibling checkout is used.
const root = process.cwd();
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const published = process.argv[2];
if (published && !/^\d+\.\d+\.\d+$/.test(published))
  throw new Error("Expected exact published version");
const expected = published ?? manifest.version;
const tempRoot = join(root, ".package-smoke");
mkdirSync(tempRoot, { recursive: true });
const temp = mkdtempSync(join(tempRoot, "consumer-"));
const run = (args, cwd = temp) =>
  execFileSync("npm", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
try {
  let dependency = `${manifest.name}@${expected}`;
  if (!published) {
    const packed = JSON.parse(run(["pack", "--json", "--pack-destination", temp], root));
    dependency = resolve(temp, packed[0].filename);
  }
  // react is an optional peer that ./view/react imports, so the consumer
  // installs it as a view would.
  const dependencies = Object.fromEntries(
    ["@modelcontextprotocol/sdk", "zod", "typescript", "@types/node", "react"].map((name) => [
      name,
      lock.packages[`node_modules/${name}`].version,
    ]),
  );
  writeFileSync(
    join(temp, "package.json"),
    JSON.stringify({ name: "kit-install-check", private: true, type: "module", dependencies }),
  );
  run(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", dependency]);
  const installed = JSON.parse(
    readFileSync(join(temp, "node_modules/@ryanhelms/mcp-kit/package.json"), "utf8"),
  );
  if (installed.version !== expected) throw new Error("Installed version mismatch");
  const smoke = `
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = realpathSync(process.cwd()) + '/node_modules/';
for (const subpath of ${JSON.stringify(Object.keys(manifest.exports))}) {
  const name = '@ryanhelms/mcp-kit' + (subpath === '.' ? '' : subpath.slice(1));
  const file = realpathSync(fileURLToPath(import.meta.resolve(name)));
  assert(file.startsWith(root));
  // A stylesheet export (./view/tokens.css) is for a view's bundler, not for
  // Node: resolving it to a real file is the check.
  if (file.endsWith('.css')) continue;
  await import(name);
}
// apps/contract is what a host takes; check it is the contract it names.
const contract = await import('@ryanhelms/mcp-kit/apps/contract');
assert.equal(contract.CALLING_VIEW_ARG_META_KEY, 'ai.helms/callingViewArg');
const { tokenSourceForRequest, RequestTokenSource } = await import('@ryanhelms/mcp-kit/auth');
const { ConnectionExecutionContext } = await import('@ryanhelms/mcp-kit/contracts');
const { executeConnectionRequest, collectPages } = await import('@ryanhelms/mcp-kit/client');
const { applyBudget, listEnvelope } = await import('@ryanhelms/mcp-kit/compaction');
const { collectArgs } = await import('@ryanhelms/mcp-kit/catalog');
const protectedKeys = new Set(['project_id']);
assert.deepEqual(collectArgs({project_id:'1'}, {project_id:'2'}), {project_id:'2'});
assert.throws(() => collectArgs({project_id:'1'}, {project_id:'2'}, protectedKeys), /protected context/);
assert.deepEqual(collectArgs({project_id:'1'}, {project_id:1}, protectedKeys), {project_id:'1'});
const operator = new RequestTokenSource('operator');
await assert.rejects(tokenSourceForRequest('bearer', undefined, operator).getAccessToken());
const ctx = new ConnectionExecutionContext({ version:1, requestId:'check', provider:'acme', environment:'production', accessPath:{connectionId:'grant',authorizationRevision:'1'} }, new RequestTokenSource('request'), new AbortController().signal);
const result = await executeConnectionRequest(ctx, {url:'https://example.invalid'}, r => r.json(), {deadlineMs:1000, fetchImpl: async (_url, init) => { assert.equal(new Headers(init.headers).get('authorization'), 'Bearer request'); return new Response('{"ok":true}'); }});
assert.deepEqual(result, {ok:true});
const pages = await collectPages(async () => ({items:[1],state:'complete'}), {maxPages:1,maxItems:2,deadlineMs:1000,signal:new AbortController().signal});
assert.equal(pages.completeness.state, 'complete');
assert.equal(applyBudget(listEnvelope([1])).count, 1);
// The in-process limiter and the non-expiring grant sentinel.
const { createTokenBucketLimiter } = await import('@ryanhelms/mcp-kit/client');
const { NON_EXPIRING_AT, grantExpiresAt } = await import('@ryanhelms/mcp-kit/auth');
const limiter = createTokenBucketLimiter({ratePerSecond:3,burst:1,maxWaitMs:0});
const scope = [{kind:'account',key:'conn'}];
assert.equal(await limiter.beforeAttempt({attempt:0,scopes:scope,signal:new AbortController().signal}), true);
assert.equal(await limiter.beforeAttempt({attempt:0,scopes:scope,signal:new AbortController().signal}), false);
assert.equal(grantExpiresAt(undefined), NON_EXPIRING_AT);
// The loader runs from the installed package, on env alone.
const { loadServiceConfig, defineSettings } = await import('@ryanhelms/mcp-kit/config');
const cfg = await loadServiceConfig({ service: 'smoke', env: {}, manifest: defineSettings([{ name: 'SMOKE_X', type: 'string', default: 'd', required: false, secret: false }]) });
assert.equal(cfg.source, 'env');
assert.equal(cfg.values.SMOKE_X, 'd');
console.log('Installed package exports and legacy/new execution smoke passed');
`;
  writeFileSync(join(temp, "smoke.mjs"), smoke);
  // The permission boundary prevents a missing dependency being rescued from
  // the parent repository's node_modules. All dependency reads must be local.
  log(
    execFileSync(
      process.execPath,
      [
        process.allowedNodeEnvironmentFlags.has("--permission")
          ? "--permission"
          : "--experimental-permission",
        `--allow-fs-read=${temp}`,
        join(temp, "smoke.mjs"),
      ],
      { cwd: temp, encoding: "utf8", timeout: 30_000 },
    ).trim(),
  );
  // The mcp-kit-config bin is installed and runs; with no command it exits 2.
  const bin = join(temp, "node_modules", ".bin", "mcp-kit-config");
  let binStatus;
  try {
    execFileSync(bin, [], { cwd: temp, stdio: "pipe", timeout: 30_000 });
    binStatus = 0;
  } catch (e) {
    binStatus = e.status;
  }
  if (binStatus !== 2) throw new Error(`mcp-kit-config with no command exited ${binStatus}, not 2`);
  writeFileSync(
    join(temp, "consumer.ts"),
    `
import type { TokenSource } from '@ryanhelms/mcp-kit/auth';
import type { ExecuteHooks, CatalogOp } from '@ryanhelms/mcp-kit/catalog';
import type { VendorProfile, KitToolContext, RegisteredTool } from '@ryanhelms/mcp-kit/primitives';
import type { LearningConfig } from '@ryanhelms/mcp-kit/learning';
import type { ConnectionRequestOptions, ResultPage, PageBudget } from '@ryanhelms/mcp-kit/client';
export type ConsumerSurface = [TokenSource, ExecuteHooks, CatalogOp, VendorProfile<KitToolContext>, RegisteredTool, LearningConfig, ConnectionRequestOptions, ResultPage<unknown>, PageBudget];
import { requestOAuthToken, type OAuthGrantResponse, type OAuthTokenResponse } from '@ryanhelms/mcp-kit/auth';
export const formGrant: () => Promise<number> = async () => (await requestOAuthToken('https://x.invalid', {}, 'id', 's')).expires_in;
export const jsonGrant: () => Promise<OAuthGrantResponse> = () => requestOAuthToken('https://x.invalid', {}, 'id', 's', undefined, undefined, {body:'json'});
export type LegacyGrant = OAuthTokenResponse;
export const guardedHooks: ExecuteHooks = {request: async () => [], naming: {prefix:'acme'}, protectedContextKeys: new Set(['project_id'])};
`,
  );
  execFileSync(
    process.execPath,
    [
      join(temp, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--target",
      "ES2022",
      "consumer.ts",
    ],
    { cwd: temp, stdio: "pipe", timeout: 30_000 },
  );
  log(`Package ${installed.name}@${expected}: installation and consumer declarations verified`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
