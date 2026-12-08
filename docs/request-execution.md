# Request credentials and failure handling

This extends the [portable execution contracts](connection-contracts.md). Servers select credentials
with `tokenSourceForRequest(config.httpAuth, perRequest.bearerToken, operator)`.
The configured mode is authoritative: missing bearer authorization produces a
source that refuses credential acquisition, never an operator fallback. Open
initialization/discovery can still construct a server without using credentials.
Request tokens occupy private immutable slots and JSON contains only origin,
expiry and scope metadata. Local mode retains its existing persistent store.

Create one `ConnectionExecutionContext` per authorized call, with the SDK call's
cancellation signal and verified metadata. `executeConnectionRequest` (client
subpath) takes that context, a request without authorization headers, a decoder
and a required whole-operation `deadlineMs`. It acquires only that context's token,
snapshots headers and bounds acquisition, attempts, retry waits and decoding.
The decoder must finish consuming the response inside the scope; returning a lazy
stream would put consumption outside the deadline. No shared mutable vendor client
credential, operator fallback or default Authorization header is used.

Cancellation wins over late success. The signal reaches fetch and the decoder;
non-cooperative injected dependencies can finish internally but their late result
is discarded. Retries check the same signal before every attempt. Default waits
are cancellable; injected waits should also release their own resources. An
abort does not undo an upstream write that already happened. Callers must retain
existing write approval/idempotency policy.

`ConnectorFailure.toJSON()` is the structured safe contract. Default mappings:
401 reconnect-required; 403 forbidden; 404 not-found; 429 rate-limited with bounded
Retry-After; 408/5xx unavailable; other unsuccessful responses invalid-request.
Network failures become unavailable. Missing credentials, cancellation and timeout
remain distinct. Vendor status/header mapping is an explicit `mapFailure` hook;
a decoder can throw a `ConnectorFailure` for vendor-specific body errors. Neither
raw bodies, URLs, arbitrary abort reasons nor raw causes enter the wire failure.
Only confirmed account-wide invalid authorization should map to reconnect-required;
a resource denial must not revoke an account. Hosted requests do not retry 429.

The existing `fetchWithPolicy` API stays available and preserves its default error
behavior. Its optional request signal adds cancellation. The new execution helper
opts into returning final 429 responses for structured mapping. Adoption belongs
to consumer tasks; this change does not publish a package, grant permissions or
activate host routing. The server's trusted configuration must choose mode,
vendor URL and connection metadata; none comes unchecked from model arguments.

Tests exercise interleaved accounts, no operator fallback, private serialization,
conflicting headers, error categories, vendor overrides and late cancellation
through acquisition/fetch/retry/decode, alongside existing HTTP bearer isolation.
