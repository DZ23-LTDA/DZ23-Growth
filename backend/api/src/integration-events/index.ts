/** F7-B5: webhooks de saída com eventos reais (porta pública do módulo). */
export { FACT_PAGE_SIZE, LOW_WATER_MARGIN_MS } from './audit-event-source.js';
export { WEBHOOK_LIMITS, WebhookDispatcher } from './delivery.job.js';
export { PostgresWebhookDeliveryRepository, postgresWebhookCompanies, purgeWebhooks } from './delivery.repository.js';
export { WEBHOOK_AUDIT_ACTIONS, WEBHOOK_EVENT_AREAS, WEBHOOK_EVENT_TYPES, WEBHOOK_SUBSCRIBABLE_EVENTS, canonicalWebhookEvent, webhookAreasFor } from './event-catalog.js';
export { InMemoryWebhookDeliveryRepository } from './in-memory-delivery.repository.js';
export { WEBHOOK_CREDENTIAL_KEY_ID, WEBHOOK_CREDENTIAL_PROVIDER, WEBHOOK_RECORD_TYPE, registeredWebhook, webhookCredentialEnvelope, webhookTimeoutMs } from './legacy-webhooks.import.js';

export type { WebhookLogger, WebhookSender } from './delivery.job.js';
export type { WebhookDeliveryItem, WebhookDeliveryRepository, WebhookDeliveryState, WebhookEndpointState, WebhookScope } from './delivery.repository.js';
export type { WebhookArea, WebhookEventType, WebhookFact } from './event-catalog.js';
