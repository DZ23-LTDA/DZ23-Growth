# Scheduler leases

The automatic automation sweep uses the PostgreSQL `scheduler_leases` table. A claim is atomic and only succeeds when the key is absent or its lease has expired. Every takeover increments a fencing token; release and renewal require the same key, holder and token, so a stale replica cannot release or renew a newer owner's lease.

The default lease is 20 minutes and is renewed every third of that interval. The scheduler also checkpoints before each scope or candidate, and stop fail-closed when renewal proves that ownership was lost. Checkpoints share a `nextRenewAt` threshold, so a large sweep does not write to PostgreSQL for every candidate. After an event-loop pause the monotonic wall clock crosses that threshold and the next checkpoint forces an ownership renewal before more work starts. This prevents an expired worker from starting further effects after another replica takes over.

A process pause longer than the full lease can still overlap an external request already in flight at the instant of takeover. Scheduler actions therefore retain their domain idempotency keys as the final duplicate-effect barrier. Operations must keep the sweep interval and lease duration above the observed p99 provider-call latency; changes to either value require the concurrent-replica and reclaim tests to remain green.

Manual automation events retain their existing per-event idempotency controls and do not invoke the global sweep.
