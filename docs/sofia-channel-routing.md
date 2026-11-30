# Sofia Channel Routing

Sofia inbound channels use the native backend as the source of truth for tenant routing.

## Required contracts

- `channel_routing` must contain one active route for each inbound channel key.
- Meta WhatsApp resolves routes by `provider = 'meta_whatsapp'` and `channel_key = phone_number_id`.
- Evolution resolves routes by `provider = 'evolution'` and `channel_key = instance`.
- Resolved routes provide `tenant_id`, `company_id`, `project`, `qdrant_collection` and `auto_reply_enabled`.
- `sofia_conversation_log` records inbound and outbound messages after a route is resolved.
- `workspace_records` with `resource = 'whatsapp'` stores the tenant/company inbox thread consumed by the WhatsApp panel.

## Runtime behavior

- Native Sofia is the required fallback path for WhatsApp/Meta/Evolution inbound.
- Missing channel routes are controlled skips, not successful queued dispatches.
- Ollama is selected only through `SOFIA_LLM_PROVIDER=ollama` or `SOFIA_LLM_PROVIDER=auto` with `OLLAMA_URL` configured.
- Reserve `ia.dz23.com.br` as the canonical public DNS name for a future
  dedicated IA/Ollama server. It must terminate TLS on that dedicated server or
  a controlled proxy and must not expose the raw Ollama API publicly.
- Do not use `cerebrosofia.dz23.com.br` in runtime-critical configuration while
  its DNS/TLS state is inconsistent. If it is kept, treat it as a future alias
  only after DNS, TLS and routing are proven healthy.
- Runtime Sofia must keep using `OLLAMA_URL` for provider wiring. Do not
  hardcode public brain domains in backend/frontend channel logic.

## Safe WhatsApp/Sofia smoke

Use `sofia:whatsapp:smoke` after a real customer-origin message. The smoke is
read-only for database evidence and does not print tokens, full phone numbers,
message body or raw provider payload.

Evolution:

```powershell
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --since-minutes 120
```

Meta official:

```powershell
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --message-id <provider-message-id> --since-minutes 120
```

Optional runtime status enrichment, when an authenticated API status token is
available in the secure shell:

```powershell
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --api-url https://api.dz23.com.br --since-minutes 120
```

For Meta signature guard validation, run only the explicit unsigned-webhook
check. A healthy signed-webhook setup rejects it with HTTP 401 when
`WHATSAPP_APP_SECRET` is configured:

```powershell
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --api-url https://api.dz23.com.br --check-meta-unsigned --since-minutes 15
```

Interpretation:

- `checks.route.ok=false`: fix `channel_routing` for the exact provider and
  channel key; it must be active, company-scoped and `auto_reply_enabled=true`.
- `checks.providerInbound.ok=false` for Meta: inspect Meta app subscription,
  official number status, code/name verification and provider webhook delivery.
- `checks.providerInbound.ok=false` for Evolution: inspect Evolution webhook URL,
  webhook secret, instance name and whether the customer message is external
  rather than `fromMe`.
- `checks.sofiaOutbound.ok=false` with `deliveryFailureReasons`: inspect the
  sanitized reason code first, for example recipient unsupported, provider
  HTTP failure, timeout or missing outbound configuration.
- `checks.inboxPanel.ok=false` while inbound/outbound are OK: inspect
  `workspace_records` company scope and admin panel query/filtering.
