import { expect, it } from "vitest";
import { RequestTokenSource } from "../src/auth/tokenSource.js";
import { clientRequestHooks, executeOp, op, type CatalogOp } from "../src/catalog/index.js";
import { VendorClient } from "../src/client/vendorClient.js";
import { readBody } from "../src/primitives/index.js";
import { fakeFetch, type FakeFetchCall } from "../src/testing/server.js";

/*
 * A DELETE that declares a body sends it. Jira's
 * DELETE /rest/api/3/webhook takes { webhookIds: [...] } in the body; 0.9
 * dropped it. A DELETE with no body param behaves as before.
 */

const withBody: CatalogOp = op({
  id: "jira.webhooks.delete",
  group: "jira.webhooks",
  title: "Delete webhooks",
  method: "DELETE",
  path: "/rest/api/3/webhook",
  writes: true,
  extraParams: [
    {
      name: "webhookIds",
      in: "body",
      required: true,
      type: "string",
      describe: "JSON array of ids.",
    },
  ],
});
const noBody: CatalogOp = op({
  id: "jira.issues.delete",
  group: "jira.issues",
  title: "Delete issue",
  method: "DELETE",
  path: "/rest/api/3/issue/{issueIdOrKey}",
  writes: true,
});

function hooks(calls: FakeFetchCall[]) {
  const client = new VendorClient({
    vendorLabel: "Atlassian",
    baseUrl: "https://api.atlassian.com",
    auth: new RequestTokenSource("tok"),
    fetchImpl: fakeFetch({ "/": () => new Response(null, { status: 204 }) }, calls),
  });
  return { ...clientRequestHooks(client), naming: { prefix: "atl" } };
}

it("sends the body of a DELETE that declares one", async () => {
  const calls: FakeFetchCall[] = [];
  await executeOp(withBody, {}, hooks(calls), { webhookIds: [1, 2] });
  expect(calls[0]!.init?.method).toBe("DELETE");
  expect(calls[0]!.init?.body).toBe(JSON.stringify({ webhookIds: [1, 2] }));
  expect(readBody(withBody, { webhookIds: [1] }, undefined, "atl")).toEqual({ webhookIds: [1] });
});

it("a DELETE with no body param still sends none", async () => {
  const calls: FakeFetchCall[] = [];
  await executeOp(noBody, { issueIdOrKey: "A-1" }, hooks(calls), { stray: true });
  expect(calls[0]!.init?.body).toBeUndefined();
  expect(() => readBody(noBody, { stray: true }, undefined, "atl")).toThrow(/takes no body/);
});
