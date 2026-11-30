// Consultas e leitura de opções da evidência de go-live, separadas do script para serem testáveis
// sem banco (o script principal conecta no Postgres ao ser importado).

export type EvidenceScope = 'all' | 'billing' | 'whatsapp';

export type WebhookEventsQuery = { text: string; params: unknown[] };

const EVIDENCE_SCOPES: readonly EvidenceScope[] = ['all', 'billing', 'whatsapp'];

// O webhook da Stripe não guarda o id da Checkout Session em webhook_events; o vínculo fica no
// evento de cobrança (billing_events.metadata) gravado pelo StripeWebhookService.
export function buildWebhookEventsQuery(options: { sinceMinutes: number; checkoutSessionId?: string }): WebhookEventsQuery {
  const params: unknown[] = [options.sinceMinutes];
  const filters = ['created_at >= now() - ($1::int * interval \'1 minute\')'];
  if (options.checkoutSessionId) {
    params.push(options.checkoutSessionId);
    filters.push(`stripe_event_id IN (
      SELECT metadata ->> 'stripeEventId'
      FROM billing_events
      WHERE metadata ->> 'checkoutSessionId' = $${params.length}
        AND event_type IN ('webhook_processed', 'webhook_failed', 'webhook_duplicate')
    )`);
  }

  return {
    text: `
    SELECT stripe_event_id, event_type, status, payload_hash, error_code, processed_at, created_at
    FROM webhook_events
    WHERE stripe_event_id LIKE 'evt\\_%'
      AND ${filters.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT 20
  `,
    params,
  };
}

// Escopo desconhecido é recusado: cair em 'all' em silêncio escondia erro de digitação no go-live.
export function readEvidenceScope(value: string | undefined): EvidenceScope {
  const scope = value?.trim();
  if (!scope) return 'all';
  if ((EVIDENCE_SCOPES as readonly string[]).includes(scope)) return scope as EvidenceScope;
  throw Object.assign(new Error('EVIDENCE_SCOPE must be all, billing or whatsapp.'), { code: 'EVIDENCE_SCOPE_INVALID' });
}
