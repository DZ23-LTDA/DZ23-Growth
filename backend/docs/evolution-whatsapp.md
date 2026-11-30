# Evolution WhatsApp

## Objective

Evolution is a parallel WhatsApp provider for tenants that use their own WhatsApp number. It must use the same Sofia brain as Meta WhatsApp, not a duplicated bot path.

Current official flow:

`Evolution -> DZ23 webhook -> provider secret validation -> normalized event -> SofiaChannelGateway -> Sofia Enterprise Native -> Evolution outbound adapter`

Replies use the native Sofia path.
If Ollama or another LLM provider is disabled/unavailable, Sofia still uses the
native deterministic fallback after route, license and duplicate checks.

## Endpoint

- Inbound webhook: `POST /api/webhooks/evolution/whatsapp`

## Runtime Environment

Configure only in Coolify/runtime secrets. Do not commit real values.

```env
EVOLUTION_URL=https://evolution.example
EVOLUTION_API_KEY=replace-with-runtime-secret
EVOLUTION_WEBHOOK_SECRET=replace-with-runtime-secret
EVOLUTION_INSTANCE_DEFAULT=dz23-default
```

## Routing Contract

Evolution uses the same `channel_routing` table as other Sofia channels:

- `provider`: `evolution`
- `channel_key`: Evolution `instance_name`
- `tenant_id`: tenant that owns the instance
- `company_id`: company/workspace that owns the instance
- `auto_reply_enabled`: must be true for Sofia to reply automatically

Unknown instances must not crash. They should produce a controlled skipped/queue state and be visible for operational follow-up.

## Admin Master Inbox

When the route resolves and Sofia processes the message, inbound and outbound messages are synced to the Admin Master WhatsApp inbox through `workspace_records` resource `whatsapp`, record type `inbox_thread`.

If messages do not appear in the panel, check in this order:

1. Evolution instance is `open`, not `close` or `connecting`.
2. Runtime `EVOLUTION_WEBHOOK_SECRET` matches the provider webhook header.
3. `channel_routing` has `provider=evolution` and `channel_key=<instance_name>`.
4. The license allows `sofia.ai` and WhatsApp features for the tenant/company.
5. `EVOLUTION_URL` and `EVOLUTION_API_KEY` are present for outbound.
6. `sofia_conversation_log` has the inbound message id and no duplicate was skipped.
7. Async API logs include `SOFIA_ASYNC_CHANNEL_DISPATCH_COMPLETED` with only sanitized provider, masked channel key, status and counts.

## Current Production Blocker

The instance `dz23-default` was observed as not open while the QR pairing was pending. Real outbound delivery through Evolution is blocked until the QR is scanned and the instance state becomes `open`.

## Safe Smoke After QR Pairing

1. Pair the QR for `dz23-default`.
2. Confirm Evolution reports the instance as `open`.
3. Send one WhatsApp text message to that instance.
4. Confirm the API webhook returns 200.
5. Confirm `sofia_conversation_log` records the inbound message.
6. Confirm `workspace_records` shows the Admin Master inbox thread.
7. Confirm Evolution outbound adapter sends the Sofia reply through `/message/sendText/{instance}`.
8. Confirm outbound audit uses the Evolution response `key.id` when returned.

No token, API key, or raw payload should be printed in logs or reports.
