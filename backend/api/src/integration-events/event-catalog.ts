import { auditContentVisibility } from '../audit-trail/audit-visibility.js';

import type { EffectiveAccess } from '../access-control/access.types.js';

/**
 * F7-B5 (R-F7-39): o que vira evento de webhook. O fato vem da trilha, gravada na mesma transação da mudança; o estoque abaixo do mínimo,
 * que a trilha não grava, vem do razão de estoque. Daqui só saem tipo, id do registro, área e horário: nada do conteúdo da trilha.
 */
export const WEBHOOK_EVENT_TYPES = [
  'contact.created', 'contact.updated', 'sale.confirmed', 'sale.cancelled', 'title.created', 'title.paid', 'title.reversed',
  'fiscal_document.authorized', 'fiscal_document.rejected', 'fiscal_document.cancelled', 'stock.low', 'service_order.completed',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export type WebhookArea = 'customers' | 'sales' | 'finance_receivables' | 'finance_payables' | 'fiscal' | 'inventory' | 'service_orders';

/** As áreas que cada tipo pode ter (o título é de um dos dois lados). */
export const WEBHOOK_EVENT_AREAS: Readonly<Record<WebhookEventType, readonly WebhookArea[]>> = {
  'contact.created': ['customers'], 'contact.updated': ['customers'],
  'sale.confirmed': ['sales'], 'sale.cancelled': ['sales'],
  'title.created': ['finance_receivables', 'finance_payables'], 'title.paid': ['finance_receivables', 'finance_payables'], 'title.reversed': ['finance_receivables', 'finance_payables'],
  'fiscal_document.authorized': ['fiscal'], 'fiscal_document.rejected': ['fiscal'], 'fiscal_document.cancelled': ['fiscal'],
  'stock.low': ['inventory'], 'service_order.completed': ['service_orders'],
};
const ALL_AREAS = [...new Set(Object.values(WEBHOOK_EVENT_AREAS).flat())];

/** Nomes que o portal já aceitava. Os que têm fato equivalente continuam chegando com o nome antigo; os outros só saem no teste manual. */
const LEGACY_EVENTS = [
  'contact.created', 'contact.updated', 'contact.deleted', 'product.created', 'product.updated', 'product.deleted', 'deal.created', 'deal.updated', 'deal.won', 'deal.lost',
  'task.created', 'task.completed', 'invoice.created', 'invoice.paid', 'sale.created', 'stock.low', 'appointment.created', 'whatsapp.message.received', 'whatsapp.message.sent',
  'document.signed', 'sofia.insight.created', 'module.activated', 'module.deactivated',
] as const;
const LEGACY_TO_CURRENT: ReadonlyMap<string, WebhookEventType> = new Map([['sale.created', 'sale.confirmed'], ['invoice.created', 'title.created'], ['invoice.paid', 'title.paid']]);

export type WebhookSubscribableEvent = WebhookEventType | (typeof LEGACY_EVENTS)[number];
export const WEBHOOK_SUBSCRIBABLE_EVENTS: readonly [WebhookSubscribableEvent, ...WebhookSubscribableEvent[]] = [
  WEBHOOK_EVENT_TYPES[0], ...[...WEBHOOK_EVENT_TYPES.slice(1), ...LEGACY_EVENTS].filter((name, index, all) => name !== WEBHOOK_EVENT_TYPES[0] && all.indexOf(name) === index),
];

const isEventType = (name: string): name is WebhookEventType => (WEBHOOK_EVENT_TYPES as readonly string[]).includes(name);

export function canonicalWebhookEvent(name: string): WebhookEventType | null {
  return isEventType(name) ? name : LEGACY_TO_CURRENT.get(name) ?? null;
}

/** O nome com que o destino recebe este tipo (o atual ganha do antigo), ou `null` se ele não o escolheu. */
export function webhookEventName(subscribed: readonly string[], type: WebhookEventType): string | null {
  return subscribed.includes(type) ? type : subscribed.find((name) => canonicalWebhookEvent(name) === type) ?? null;
}

export interface WebhookFact {
  sourceKind: 'trilha' | 'estoque';
  sourceId: string;
  type: WebhookEventType;
  area: WebhookArea;
  recordId: string;
  occurredAt: Date;
}

export interface AuditFactRow {
  id: string;
  action: string;
  resource: string;
  recordId: string | null;
  /** `{ campo: [antes, depois] }`, só com o que mudou. */
  changes: Record<string, unknown> | null;
  occurredAt: Date;
}

/** O que a linha da trilha não diz, lido do próprio registro. */
export interface FactLookups {
  partyRoles: ReadonlyMap<string, readonly string[]>;
  /** Título → 'receber' | 'pagar'. */
  titles: ReadonlyMap<string, string>;
  /** Baixa ou estorno → título. */
  settlements: ReadonlyMap<string, { documentId: string; direction: string }>;
}

type Rule = { resource: string; fact(row: AuditFactRow & { recordId: string }, lookups: FactLookups): Pick<WebhookFact, 'type' | 'area' | 'recordId'> | null };

export function auditChange(changes: AuditFactRow['changes'], field: string): readonly [unknown, unknown] {
  const pair = changes?.[field];
  return Array.isArray(pair) ? [pair[0], pair[1]] : [undefined, undefined];
}

const titleArea = (direction: string | undefined): WebhookArea | null => (direction === 'receber' ? 'finance_receivables' : direction === 'pagar' ? 'finance_payables' : null);
const plain = (resource: string, type: WebhookEventType, area: WebhookArea): Rule => ({ resource, fact: (row) => ({ type, area, recordId: row.recordId }) });
const contact = (type: WebhookEventType): Rule => ({
  resource: 'parties', fact: (row, lookups) => (lookups.partyRoles.get(row.recordId)?.includes('customer') ? { type, area: 'customers', recordId: row.recordId } : null),
});
const title = (documentId: unknown, lookups: FactLookups): ReturnType<Rule['fact']> => {
  const area = typeof documentId === 'string' ? titleArea(lookups.titles.get(documentId)) : null;
  return area && typeof documentId === 'string' ? { type: 'title.created', area, recordId: documentId } : null;
};
const settlement = (type: WebhookEventType): Rule => ({
  resource: 'fin_settlements',
  fact: (row, lookups) => {
    const found = lookups.settlements.get(row.recordId);
    const area = titleArea(found?.direction);
    return found && area ? { type, area, recordId: found.documentId } : null;
  },
});
const fiscal: Rule = {
  resource: 'fiscal_document',
  fact: (row) => {
    const [before, after] = auditChange(row.changes, 'status');
    if (before === after) return null;
    const type = after === 'cancelada' ? 'fiscal_document.cancelled'
      : after === 'rejeitada' || after === 'denegada' ? 'fiscal_document.rejected'
        // Cancelamento recusado devolve a nota a "autorizada": ela já tinha sido avisada.
        : after === 'autorizada' && before !== 'cancelamento_pendente' ? 'fiscal_document.authorized' : null;
    return type ? { type, area: 'fiscal', recordId: row.recordId } : null;
  },
};
const orderCompleted: Rule = {
  resource: 'service_orders', fact: (row) => (auditChange(row.changes, 'to')[1] === 'concluida' ? { type: 'service_order.completed', area: 'service_orders', recordId: row.recordId } : null),
};

const RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['party.create', contact('contact.created')],
  ['party.update', contact('contact.updated')],
  ['party.roles', contact('contact.updated')],
  ['sales.sale.confirm', plain('sales_documents', 'sale.confirmed', 'sales')],
  ['sales.sale.cancel', plain('sales_documents', 'sale.cancelled', 'sales')],
  ['finance.document.create', { resource: 'fin_documents', fact: (row, lookups) => title(row.recordId, lookups) }],
  // A renegociação cria um título novo sem gravar `finance.document.create`.
  ['finance.renegotiation.create', { resource: 'fin_renegotiations', fact: (row, lookups) => title(auditChange(row.changes, 'documentId')[1], lookups) }],
  ['finance.settlement.create', settlement('title.paid')],
  ['finance.settlement.reverse', settlement('title.reversed')],
  ['fiscal.issue.result', fiscal],
  ['fiscal.issue.refresh', fiscal],
  ['fiscal.issue.recheck_alert', fiscal],
  ['fiscal.cancel.result', fiscal],
  ['service_orders.status_changed', orderCompleted],
  ['service_orders.accepted', orderCompleted],
]);
export const WEBHOOK_AUDIT_ACTIONS: readonly string[] = [...RULES.keys()];

export function factFromAudit(row: AuditFactRow, lookups: FactLookups): WebhookFact | null {
  const rule = RULES.get(row.action);
  if (!rule || rule.resource !== row.resource || !row.recordId) return null;
  const fact = rule.fact({ ...row, recordId: row.recordId }, lookups);
  return fact && { sourceKind: 'trilha', sourceId: row.id, ...fact, occurredAt: row.occurredAt };
}

export function factFromStockMovement(row: { id: string; productId: string; previous: number; resulting: number; minimum: number | null; occurredAt: Date }): WebhookFact | null {
  if (row.minimum === null || row.minimum <= 0 || row.previous <= row.minimum || row.resulting > row.minimum) return null;
  return { sourceKind: 'estoque', sourceId: row.id, type: 'stock.low', area: 'inventory', recordId: row.productId, occurredAt: row.occurredAt };
}

/** As áreas em que a pessoa vê TUDO (o mesmo critério do conteúdo da trilha): "só os seus" ou parte das contas não basta. */
export function webhookAreasFor(userId: string, access: EffectiveAccess | null): ReadonlySet<WebhookArea> {
  const visible = auditContentVisibility(userId, access ?? undefined);
  return new Set(ALL_AREAS.filter(visible));
}

export const WEBHOOK_BODY_VERSION = 1;

/** O corpo assinado. Quem recebe busca o registro na API: nada de dado pessoal nem valor aqui. */
export function webhookBody(input: { eventId: string; name: string; recordId: string; companyId: string; occurredAt: Date }): string {
  return JSON.stringify({ id: input.eventId, type: input.name, recordId: input.recordId, companyId: input.companyId, occurredAt: input.occurredAt.toISOString(), version: WEBHOOK_BODY_VERSION });
}

const MINUTE = 60_000;
const DELAYS = [1, 5, 15, 60, 360, 1_440].map((minutes) => minutes * MINUTE);
export const WEBHOOK_MAX_ATTEMPTS = DELAYS.length + 1;

/** Quando tentar de novo depois da tentativa `attempt` (contada de 1); `null` depois da última. */
export function nextAttemptAt(attempt: number, from: Date): Date | null {
  const delay = DELAYS[attempt - 1];
  return delay === undefined ? null : new Date(from.getTime() + delay);
}
