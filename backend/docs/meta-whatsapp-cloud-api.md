# Meta WhatsApp Cloud API

## Endpoints

- Callback URL: `https://api.dz23.com.br/api/webhooks/meta/whatsapp`
- Verify endpoint: `GET /api/webhooks/meta/whatsapp`
- Event endpoint: `POST /api/webhooks/meta/whatsapp`

## Environment

Configure these values only in Coolify/runtime secrets. Do not commit real values.

```env
WHATSAPP_ACCESS_TOKEN=replace-with-rotated-permanent-token
WHATSAPP_PHONE_NUMBER_ID=replace-with-meta-phone-number-id
WHATSAPP_BUSINESS_ACCOUNT_ID=replace-with-whatsapp-business-account-id
WHATSAPP_API_VERSION=v23.0
WHATSAPP_VERIFY_TOKEN=replace-with-random-verify-token
WHATSAPP_APP_SECRET=replace-with-meta-app-secret
```

## Token Rotation

1. Generate a new permanent access token in Meta Business Manager with WhatsApp permissions.
2. Replace `WHATSAPP_ACCESS_TOKEN` in Coolify.
3. Redeploy or restart the API so runtime env is refreshed.
4. Test `GET /api/health`, `GET /api/ready`, then send one controlled outbound message.
5. Revoke the old token in Meta.

Any token pasted in chat or logs must be treated as compromised and rotated before go-live.

## Webhook Verification

In Meta, configure:

- Callback URL: `https://api.dz23.com.br/api/webhooks/meta/whatsapp`
- Verify Token: the exact value stored in `WHATSAPP_VERIFY_TOKEN`
- Webhook field: `messages`

The GET handshake returns the raw `hub.challenge` when `hub.mode=subscribe` and the verify token matches.

## Signature Validation

When `WHATSAPP_APP_SECRET` is configured, inbound POST requests must include `X-Hub-Signature-256`.
The API validates the HMAC-SHA256 signature against the exact raw request body and rejects invalid signatures with `401`.

External authorization happens in the DZ23 API before any pipeline dispatch:

`Meta/Evolution -> DZ23 API validation -> SofiaChannelGateway -> Sofia Enterprise Native`

The public Meta webhook uses the native Sofia path directly.

## Outbound Sending

The backend `MetaWhatsAppClient` supports:

- text messages
- audio messages
- image messages
- document messages
- approved template messages
- marking inbound messages as read

All outbound methods fail closed when `WHATSAPP_ACCESS_TOKEN` or `WHATSAPP_PHONE_NUMBER_ID` is missing.

## Sofia Pipeline

Inbound Meta events are normalized into a safe internal shape and dispatched to the Sofia WhatsApp pipeline:

`Meta -> DZ23 webhook -> signature validation -> normalized event -> SofiaChannelGateway -> Sofia Enterprise Native -> outbound response`

The public Meta webhook uses the native backend gateway directly.

The dispatcher sends only normalized fields and the raw payload hash. It does not forward raw headers, access tokens, cookies, or secrets.
If no LLM provider is configured, Sofia remains initialized and answers text
through the native deterministic fallback after route, license and duplicate
checks.

## Production Checks

For a real Meta inbound/outbound smoke:

1. Confirm `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` and `WHATSAPP_API_VERSION` exist in runtime.
2. Confirm Meta subscribed app fields include `messages`.
3. Confirm `channel_routing.provider = meta_whatsapp` and `channel_routing.channel_key = WHATSAPP_PHONE_NUMBER_ID`.
4. Send one real WhatsApp message to the official number.
5. Check `sofia_conversation_log` and the Admin Master WhatsApp inbox for the inbound/outbound thread.
6. Confirm Graph outbound returns a message id and does not expose token, phone number secrets, or raw payload in logs.

## Layered Pipeline Rebuild

The WhatsApp pipeline in the backend (`SofiaChannelGateway`) must be rebuilt one layer at a time:

1. Normalize provider input into `{ provider, channelKey, contactWaId, contactName, messageId, type, text, media }`.
2. Dedupe by `provider + channelKey + messageId`.
3. Resolve route only through backend-mediated endpoints, never from values embedded in the payload.
4. Queue human handoff for an explicit human request, irreversible sensitive action, unknown route, unsupported input or failed delivery. Low-confidence text receives a clarifying Sofia reply.
5. Add Sofia text-to-text persona.
6. Multimodal audio/media support stays out of v1 (Sofia v1 reads text only).

Every layer must return a controlled response and must be smoke-tested before the next layer is added.

## Multimodal Scope

Prepared message modes:

- text to text
- audio to text
- text to audio
- audio to audio
- mixed media conversation context

Sofia in v1 uses DeepSeek and Ollama Cloud only and answers text only; there is no third-party voice provider, so the audio modes above stay disabled.
