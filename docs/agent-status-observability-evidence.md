# DZ23 Status Observability Evidence

Date: 2026-07-15

Scope: initialize and validate `status.dz23.com.br` without exposing credentials, deleting volumes, or changing DZ23 application, Billing, Auth, or Sofia code.

## Summary

`status.dz23.com.br` was initialized with Uptime Kuma and now exposes a public DZ23 status page.

Before this block, the domain redirected to `/setup-database`, meaning Uptime Kuma was installed but not initialized.

Final public state:

- `https://status.dz23.com.br` redirects to `/status/dz23`
- `https://status.dz23.com.br/status/dz23` returns HTTP 200
- status page API returns title `DZ23 Status`
- one public group is configured
- five monitors are configured and returning HTTP 200

## Server Audit

Container:

- name: `uptime-kuma-hcp9qvjq2lcpcqsjf2ytlcjf`
- image: `louislam/uptime-kuma:2`
- runtime state: healthy
- data volume: `hcp9qvjq2lcpcqsjf2ytlcjf_uptime-kuma-data`

Initial finding:

- `data/db-config.json` was missing
- Uptime Kuma was waiting for database setup
- public `/` returned HTTP 302 to `/setup-database`
- `/setup-database` returned HTTP 200

## Actions Performed

1. Initialized Uptime Kuma database with SQLite through the official setup endpoint.
2. Created the initial owner through the official Socket.IO `setup` event.
3. Stored the owner password in a restricted operational file on the server, without printing it.
4. Created five HTTP monitors through the official Socket.IO `add` event.
5. Created and published the `DZ23 Status` status page through the official Socket.IO status page events.
6. Set the Uptime Kuma entry page to `statusPage-dz23`.

No volume was deleted.
No existing application container was changed.
No Billing/Auth/Sofia code was changed.
No password, token, cookie, API key, or secret was printed.

## Public URLs

- Status root: `https://status.dz23.com.br`
- Status page: `https://status.dz23.com.br/status/dz23`
- Status API: `https://status.dz23.com.br/api/status-page/dz23`

## Monitors

Configured monitors:

- `DZ23 App` -> `https://dz23.com.br`
- `DZ23 API Health` -> `https://api.dz23.com.br/api/health`
- `DZ23 API Live` -> `https://api.dz23.com.br/api/live`
- `DZ23 API Ready` -> `https://api.dz23.com.br/api/ready`
- `DZ23 API Version` -> `https://api.dz23.com.br/api/version`

Latest heartbeat validation:

| Monitor | Status |
| --- | --- |
| DZ23 App | `200 - OK` |
| DZ23 API Health | `200 - OK` |
| DZ23 API Live | `200 - OK` |
| DZ23 API Ready | `200 - OK` |
| DZ23 API Version | `200 - OK` |

## Validation Evidence

Public HTTP:

- `GET https://status.dz23.com.br` -> HTTP 302, `Location: /status/dz23`
- `GET https://status.dz23.com.br/status/dz23` -> HTTP 200
- `GET https://status.dz23.com.br/api/status-page/dz23` -> OK, `groups=1`, `monitors=5`

Database state:

- monitor count: `5`
- status page slug: `dz23`
- status page title: `DZ23 Status`
- public group: `Servicos principais`
- monitor group relations: `5`
- entry page setting: `statusPage-dz23`

## Remaining Work

Status observability is initialized and operational.

Recommended follow-up:

- add notification channels only after choosing a secure alert destination
- periodically verify the restricted owner credential file is backed up through the operations secret process

