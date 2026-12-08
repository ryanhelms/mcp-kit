# Coverage, origin freshness and admission budgets

The kit provides mechanisms for host orchestration, not another cache-policy or
account-selection engine. Import the helpers from `@ryanhelms/mcp-kit/client`.

`collectPages(fetchPage, budget)` requires explicit adapter page state (`complete`,
`more`, `truncated`), a caller signal, a whole-pagination deadline, maximum pages
and maximum items. It concatenates rows without business aggregation or deduping.
It reports portable completeness and continuation metadata. Defaults are not used
for budgets: callers must choose them (up to 1,000 pages and 100,000 items).

Missing cursors, cursor cycles and inconsistent totals do not prove completion.
Upstream truncation stops collection and remains explicit. If a page ignores the
requested limit and exceeds remaining capacity, its tail is omitted and no next
cursor is advertised: that cursor would skip the omitted rows. Narrow the request
or increase the budget and restart. At a full page boundary, a safe next cursor is
preserved. Continuation is only as stable as the vendor's paging/snapshot contract;
the kit does not claim consistency across changes at the origin.

Caller cancellation and authorization failures reject the entire collection;
earlier rows are not delivered after them. Deadline, transient structured failure
and exhausted rate budget can yield explicitly partial results. Unknown adapter
exceptions are sanitized as unavailable. An adapter remains responsible for bounded
body parsing and validating the shape of each item; row limits are not byte limits.
Use the request execution deadline and the existing compaction limit where relevant.

`originFreshness(headers, observedAt)` exposes bounded ETag, Last-Modified, Date,
Expires, Age, Cache-Control and Vary evidence without interpreting reuse rights.
Headers too large for the contract are omitted, not truncated into false validators.
Every collected page keeps its own observation and validators. No single page ETag
is promoted to a validator for the combined result. Host rules decide freshness,
visibility, no-store, invalidation and authorization before any reuse.

`fetchWithPolicy` optionally takes `budgetScopes` and `beforeAttempt`. Scopes identify
opaque provider and/or account buckets. The host hook must atomically admit all
applicable buckets before each attempt, including retries, and return false when
exhausted. The kit snapshots/freezes scopes and refuses declared buckets without
an admission hook. Hook waiting is inside the attempt timeout and caller signal.
Host implementations must honor the signal so cancellation does not leave a late
reservation. Existing `rateLimitFrom`/`onRateLimit` hooks capture upstream evidence;
the host associates it with the same budget identities. Distributed state, fairness,
leases, refunds and scheduling remain host-owned. The kit stores no counters
across processes.

## An in-process limiter for one replica

`createTokenBucketLimiter` is one ready `beforeAttempt` for a server whose vendor
publishes a request rate but answers an overrun only with `Retry-After` (Notion:
about 3 requests per second per connection). It paces requests before they are
sent, which is cheaper than learning the limit from a 429.

```ts
import { createTokenBucketLimiter, fetchWithPolicy } from "@ryanhelms/mcp-kit/client";

// One per process, created at startup, never per request.
const limiter = createTokenBucketLimiter({ ratePerSecond: 3, burst: 3, maxWaitMs: 10_000 });

await fetchWithPolicy(req, {
  budgetScopes: [{ kind: "account", key: connectionId }],
  beforeAttempt: limiter.beforeAttempt,
});
```

- **One bucket per scope** (`kind:key`), created full. An attempt that names
  several scopes is admitted only when every bucket has a token, and is charged
  in all of them.
- **Waits, then refuses.** A caller that must wait reserves its token at once
  and sleeps until the bucket covers it, so callers are served in arrival order
  at the configured rate. A wait longer than `maxWaitMs` is refused with
  `false`, which `fetchWithPolicy` reports as `budget-exhausted`, and charges
  nothing. The wait counts against the attempt timeout.
- **Cancellation returns the reservation.** If the caller's signal or the
  attempt timeout fires while it waits, its token goes back to every bucket.
- **Per-scope limits.** `limitFor(scope)` returns a different
  `{ ratePerSecond, burst }`, `undefined` for the default, or `null` to leave a
  scope unlimited.
- **An attempt with no scopes is admitted at once.** Name a provider scope to
  limit a whole vendor.
- **Bounded memory.** Past `maxBuckets` (default 10,000), buckets that have
  refilled completely are dropped; a full bucket is the same as a new one.

It is per process. Two replicas each allow the full rate, so a deployment with
more than one replica against one vendor budget still needs a shared limiter of
its own. Retries are admitted like first attempts, so a retry is paced too.

Retry counts and timer values must be finite safe integers within documented
runtime bounds (0–100 retries, 1–2,147,483,647 ms attempt timeout, 0–2,147,483,647 ms
retry-delay cap). Generated exponential delays now obey the cap too. The portable
error vocabulary adds `budget-exhausted`; it is distinct from a vendor 429.
Consumers adopting these APIs must handle that code. Existing calls without scopes
or hooks retain their behavior under valid retry settings.
