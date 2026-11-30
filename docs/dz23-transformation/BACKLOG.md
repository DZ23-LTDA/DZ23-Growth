# Backlog ledger

Current authoritative repository state: `047f42b2` on `release/dz23-nichos-field-20260815` (functional runtime `047f42b2`).

This ledger reconciles the published checkpoint history with the remaining
operational backlog. Completed items stay documented in `PROGRESS.md` and
`DEPLOYMENT_STATUS.md`; the list below only tracks what is still genuinely
incomplete.

## Authoritative completed-checkpoint guard

The following checkpoints are explicitly excluded from the pending queue and
must not re-enter it through stale text:

`tasks`, `calendar`, `work-orders`, `projects`, `inventory`, `POS`, `fiscal
import by BU`, `purchases`, `workshop-inspections`, `clinic-encounters`,
`restaurant tables/orders/deliveries`, `gas-water container stocks /
custodies / deliveries / fiscal presets`, `gym-checkins`,
`beauty-treatment-records`, `employee-punches`, `tracking/field`,
`marketplace lifecycle`, `industry packs`.

Any reference to one of the checkpoints above in a "next", "pending",
"to do", or "remaining" context is stale unless the ledger also records a new
regression and a fresh gap analysis for that exact checkpoint.

## Completed checkpoints

| Area | Functional commit | Evidence commit | State |
|---|---|---|---|
| tasks | `ac586218` | `08bc2006` | production-proven |
| calendar | `078b4c37` | `f7b61673` | production-proven |
| projects | `63626b01` | `f9ff48b4` | production-proven |
| inventory | `0cb37395` | `ce13bb43` | production-proven |
| POS | `03cfcb56` | `03cfcb56` follow-up docs | production-proven |
| fiscal import by BU | `5a0034bf` | `5a0034bf` follow-up docs | production-proven |
| purchases | `d6760f29` | `a9897225` | production-proven |
| workshop-inspections | `cca1d448` | `2e3cb96b` | production-proven |
| tracking/field | `08bf16d3` | `0fc93801` | production-proven |
| industry packs | `fdbe4236` | `fdbe4236` follow-up docs | production-proven |
| Sofia | `3cef1578` | `047f42b2` | production-proven |

## Remaining genuinely incomplete P0/P1 items

| Priority | Item | Why it remains |
|---|---|---|
| — | — | none remain after Sofia production proof |

## Current next checkpoint

No remaining P0/P1 product checkpoint is open. The next safe checkpoint is the
independent final audit and closeout of the mission ledger.
