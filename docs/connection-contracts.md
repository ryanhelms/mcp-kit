# Portable connection contracts

`@ryanhelms/mcp-kit/contracts` is an opt-in export. Existing auth,
client, envelope, catalog and tool APIs are unchanged. A server adopts these
contracts explicitly; upgrading the package alone never enables multiple accounts
or cross-user caching.

## Execution and provenance

`ConnectionExecutionContext` holds one TokenSource in a private slot, checks an
AbortSignal before and after token acquisition, and serializes only validated
execution metadata. Never use a context for two authorizations. The transport
still authenticates the inbound request; host ownership and account eligibility
remain host responsibilities. This class is not a credential broker or a
permission check. Request transport integration is in
[request execution](request-execution.md).

Resource identity consists of provider, environment, resource type, external ID
and ordered ancestors (for example company then project). The separate access
path contains connection ID and authorization revision. Two authorized paths may
refer to the same resource; the paths do not create two resources or prove equal
permissions. Do not use email, display labels or tokens as identifiers.

Source metadata includes representation version and explicit complete, partial
or truncated coverage. Counts cannot contradict each other; partial coverage has
a reason and may have a cursor. Never convert a failed account to an empty success.
Connector errors use fixed codes and bounded retry delay, without a free-form
vendor error payload. Legacy McpKitError and Envelope retain their original API;
adapters must explicitly map real vendor results to the new contracts.

## Cache declarations and parameters

Operation contracts declare version, kind, representation version, typed
parameters and cacheability. Writes require `no-store`. A no-store declaration
cannot contain shared-cache options. A cacheable read declares supported
audiences, resource partitions, identity-varying dimensions and invalidation tags.
The host must independently resolve those dimensions, authorize every read,
and prove representation/permission equivalence before cross-user reuse. An empty
list of identity-varying fields does not grant shared access. TTL, rule precedence,
cache storage and authorization policies deliberately stay outside this kit.

`canonicalParameters` handles up to 64 typed fields per object, eight nested
containers and at most 1,000 items per array. Nested filter objects and arrays
are supported with a 10,000-node and one-million-character aggregate budget. Object keys sort deterministically. Missing differs from
explicit null; strings are not coerced to numbers; ordered arrays retain order.
Only arrays explicitly declared as sets are deduplicated and sorted. Unknown
fields, undefined, nonfinite numbers, negative zero, sparse arrays, getters and
undeclared nested fields fail instead of being silently dropped from the key.
CamelCase and bracket-style vendor parameter names retain their exact spelling.
These bounds prevent accidental unbounded key construction. Canonical values can
contain sensitive filters: hash them in a suitably partitioned host key and
never log the serialized string.

All wire schemas reject unknown fields and unsupported versions. Use explicit
schema parsing before emitting metadata; never spread raw request or vendor data
into it. Validators cannot detect a secret deliberately placed into an ID field;
the vendor adapter remains responsible for selecting stable non-secret IDs.

## Ownership and tradeoffs

This extends the existing TokenSource strategy with a portable consumer. It does
not add a provider registry, user database or cache policy engine. Keeping this as
an additive subpath avoids changing legacy result envelopes and lets independently
deployed consumers adopt it through a published version. The cost is an explicit
adapter while old and new contracts coexist, rather than silently reinterpreting
old metadata. Source and access-path separation supports deduplication without
confusing common resource identity with authorization equivalence.

Verify with `npm run typecheck`, `npm test`, `npm run build`, and `npm run lint`.
`test/contracts.test.ts` covers isolated credentials, serialization, cancellation,
unknown fields, legacy APIs, coverage, cache constraints and canonical parameters.
