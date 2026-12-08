# Protected execution context

`ExecuteHooks.protectedContextKeys` is an optional declaration. It closes a
shared argument-merging gap: without it, nested arguments could replace the caller's company or project before the vendor's hooks saw it.
One shared rule covers catalog calls, `solve`, compiled shortcuts, and generated
view reads and writes. Provider-specific wrappers would leave some paths exposed.

```ts
const protectedContextKeys = new Set(["company_id", "project_id"]);

const hooks: ExecuteHooks = {
  request: (url, options) => client.request(url, options),
  naming: { prefix: "vendor" },
  protectedContextKeys,
};
```

Keep this declaration stable across a profile's registration and request hooks.
Use `contextKeys` and `contextSchema` for context exposed at the top level of
generated tools. Protected keys not declared there can still be supplied in
nested `args`; compiled tools retain them as optional scalar fields when no
profile schema or plan parameter declares them.

## Contract

- Omission preserves the existing nested-argument precedence. `scopeKeys` still
  controls query filtering; it does not enable this guard.
- A protected value must be a non-empty string, finite number or boolean.
  `undefined` means omitted. Null, objects, arrays and non-finite numbers are
  rejected before flattening can discard them. Vendor-specific ID validation
  remains necessary.
- Duplicate values compare by their serialized strings: `42` and `"42"` agree,
  while `"042"` and `"42"` conflict. No alias resolution or case normalization
  is inferred. Unrelated filter overrides retain their existing behavior.
- `executeById` validates top-level and nested arguments. `executeOp` validates
  its already-flat protected values. `solve` checks the original inputs before
  sampling or compiled lookup can lose them, outside sampling's fallback catch.
- Compiled templates cannot override an explicitly supplied protected value.
  Compiled input schemas retain protected context even when the plan omitted it,
  so SDK validation cannot silently strip the value before comparison. Existing
  plan parameter types and required fields remain in force.
- View cursors are untrusted. A cursor must retain and match every protected
  value explicitly supplied at the top level or in nested `args`. Cursor-only
  continuation remains supported. Unrelated filters still come from the cursor.
- Conflicts fail before the audit actor lookup, audit write or vendor request.
  Errors name the context key without echoing either value.

## Ownership and limits

This is a consistency check, not an authorization decision. A caller can still
choose a different authorized resource in a new call. The provider must validate
IDs and aliases, enforce path/query/header/body agreement, select its trusted
realm and authenticate each request. Custom vendor tools that bypass the catalog
must perform equivalent validation themselves. A flat input cannot reconstruct
context that a caller discarded before invoking the kit.

The host still owns connection eligibility, account selection, view identity,
confirmation and cache access. A cursor is not a credential or permission proof.
MCP Apps visibility does not replace host policy or server-side authorization;
see the [MCP Apps security requirements](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx).
No browser protocol, view layout, SDK version or credential ownership changes.

## Adoption and rollback

Install an exact published kit version containing this contract, then explicitly
declare the provider's protected keys. Run the provider's scope and authentication
tests, including aliases, pagination, compiled calls and view calls. Existing
consumers need no configuration change. There are no token or stored-plan format
migrations. Removing the option restores legacy merging; that also removes the
consistency guarantee, so a provider relying on it must keep its guard during any
rollback. Publication alone does not enable it on a consumer.
