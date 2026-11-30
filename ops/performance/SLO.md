# DZ23 technical SLO and controlled performance policy

Status: initial engineering policy. These are technical objectives, not contractual promises.

## Service-level objectives

The first 30-day measurement window starts only when the metric source is continuously available. Missing telemetry is `NO_DATA`, never success.

| Capability | SLI | Initial SLO | Alerting windows |
| --- | --- | --- | --- |
| Public site and authenticated shell | successful synthetic navigation | 99.9% monthly | page after 5 min continuous failure; ticket after 30 min degraded |
| API liveness and readiness | successful external probes | 99.9% monthly | page after 5 min readiness failure |
| Login and session refresh | non-4xx/5xx responses excluding valid user rejection | 99.5% monthly; p95 ≤ 750 ms | page if 5-minute error rate ≥ 5%; ticket if p95 > 1.5 s for 15 min |
| Core reads: contacts, CRM, dashboard | successful responses and server latency | 99.5% monthly; p95 ≤ 1.5 s | ticket if 15-minute error rate ≥ 2% or p95 > 2 s |
| Core writes: contact, task, sale, payment state | confirmed durable/idempotent outcome | 99.5% monthly; p95 ≤ 1 s excluding provider time | page if confirmed failure rate ≥ 2% for 5 min |
| Webhooks and background jobs | terminal success before deadline | 99.0% within 5 min; failed/DLQ age < 15 min | page on oldest critical item ≥ 15 min or sustained DLQ growth |
| WhatsApp/provider delivery | provider-accepted messages with provider ID | 99.0% excluding provider-declared outage; p95 acceptance ≤ 10 s | ticket on 15-minute acceptance < 95%; page if all providers unavailable |
| Sofia text response | completed non-fallback response | 99.0%; p95 ≤ 15 s | ticket on 15-minute failure ≥ 5%; page if no configured route works |
| Backup and recovery | valid scheduled set plus restore evidence | RPO ≤ 24 h; operational RTO target ≤ 60 min | page when latest required backup > 26 h or validation fails |

The availability error budget is `1 - SLO`. Planned maintenance is counted unless an approved maintenance policy explicitly excludes it. Valid authentication/authorization denials and client validation errors are not server failures. Provider exclusions require provider evidence; they cannot be inferred from an application error.

## Required metrics and labels

- Request count, duration histogram and server-error count by normalized route, method and status class. Never put IDs, email, phone, token or raw URL in labels.
- Active requests, event-loop delay, process memory, CPU, database pool active/waiting, Redis connectivity and queue/DLQ age.
- Jobs and webhooks by bounded operation/provider/status, including retry count and oldest pending age.
- Sofia latency/failure/fallback/tool approval and provider routing.
- Payment and message lifecycle counters must distinguish local acceptance from provider acceptance and final reconciliation/delivery.
- Every critical log/event must carry timestamp, severity, request ID or operation ID and tenant/company only where access and retention are safe.

## Performance test policy

`load-harness.mjs` performs GET-only, bounded and explicitly rate-paced tests. It defaults to loopback and permanently rejects DZ23 production domains and any address listed in `DZ23_PRODUCTION_IPS`. It also resolves an allowed QA hostname before execution and refuses it if it aliases a production address (from `DZ23_PRODUCTION_IPS` or resolved from the production hostnames). A non-loopback QA target needs both `DZ23_PERF_ALLOW_QA=true` and an exact hostname in `DZ23_PERF_QA_HOSTS`. This switch does not override the production denylist.

Modes:

- `load`: steady expected traffic; default 30 seconds, concurrency 5 and 5 requests/s; hard caps 5 minutes, 25 concurrent and 100 requests/s.
- `stress`: controlled limit discovery in disposable/local QA; default 60 seconds, concurrency 15 and 50 requests/s; hard caps 10 minutes, 50 concurrent and 500 requests/s.
- `soak`: leak/connection/queue observation; default 15 minutes, concurrency 5 and 2 requests/s; hard caps 4 hours, 20 concurrent and 50 requests/s.

`--concurrency` limits in-flight work; `--rps` controls arrival rate. The harness never converts a steady-load run into an unbounded saturation loop.

Examples (local only):

```powershell
node --test ops/performance/load-harness.test.mjs
node ops/performance/load-harness.mjs --mode load --target http://127.0.0.1:3333 --paths /api/health,/api/ready --duration 30 --concurrency 5 --rps 5
node ops/performance/load-harness.mjs --mode stress --target http://127.0.0.1:3333 --paths /api/health --duration 60 --concurrency 15 --rps 50
node ops/performance/load-harness.mjs --mode soak --target http://127.0.0.1:3333 --paths /api/health,/api/ready --duration 900 --concurrency 5 --rps 2
```

For QA, use a dedicated tenant and read-only endpoints unless the test plan includes idempotent cleanup. Capture the JSON result together with server CPU/RAM, database pool, queue depth and logs. Stop immediately on readiness failure, error rate above 5%, resource exhaustion, unexpected writes or impact outside the test tenant. This harness must never be aimed at production.
