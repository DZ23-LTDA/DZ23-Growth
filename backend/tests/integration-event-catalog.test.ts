import { describe, expect, it } from 'vitest';

import {
  WEBHOOK_AUDIT_ACTIONS, WEBHOOK_EVENT_TYPES, WEBHOOK_SUBSCRIBABLE_EVENTS, canonicalWebhookEvent, factFromAudit, factFromStockMovement, nextAttemptAt, webhookAreasFor, webhookBody,
  webhookEventName,
} from '../api/src/integration-events/event-catalog.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditFactRow, FactLookups } from '../api/src/integration-events/event-catalog.js';

/* F7-B5: o que vira evento, o que o corpo leva e quem pode receber. Dados SINTETICOS. */
const ID = '11111111-1111-4111-8111-111111111111';
const DOC = '22222222-2222-4222-8222-222222222222';
const at = new Date('2027-01-04T12:00:00.000Z');
const lookups: FactLookups = {
  partyRoles: new Map([[ID, ['customer']]]),
  titles: new Map([[DOC, 'receber']]),
  settlements: new Map([[ID, { documentId: DOC, direction: 'pagar' }]]),
};
const row = (action: string, resource: string, changes: AuditFactRow['changes'] = null, recordId: string | null = ID): AuditFactRow => ({ id: 'a1', action, resource, recordId, changes, occurredAt: at });
const type = (input: AuditFactRow, found = lookups) => factFromAudit(input, found)?.type ?? null;

describe('F7-B5: catálogo dos eventos (R-F7-39)', () => {
  it('tem exatamente os fatos da primeira versão', () => {
    expect([...WEBHOOK_EVENT_TYPES].sort()).toEqual(['contact.created', 'contact.updated', 'fiscal_document.authorized', 'fiscal_document.cancelled', 'fiscal_document.rejected',
      'sale.cancelled', 'sale.confirmed', 'service_order.completed', 'stock.low', 'title.created', 'title.paid', 'title.reversed'].sort());
  });

  it.each([
    ['party.create', 'parties', null, 'contact.created'],
    ['party.update', 'parties', null, 'contact.updated'],
    ['party.roles', 'parties', null, 'contact.updated'],
    ['sales.sale.confirm', 'sales_documents', null, 'sale.confirmed'],
    ['sales.sale.cancel', 'sales_documents', null, 'sale.cancelled'],
    ['finance.settlement.create', 'fin_settlements', null, 'title.paid'],
    ['finance.settlement.reverse', 'fin_settlements', null, 'title.reversed'],
    ['fiscal.issue.result', 'fiscal_document', { status: ['enviando', 'autorizada'] }, 'fiscal_document.authorized'],
    ['fiscal.issue.refresh', 'fiscal_document', { status: ['processando', 'autorizada'] }, 'fiscal_document.authorized'],
    ['fiscal.issue.result', 'fiscal_document', { status: ['enviando', 'rejeitada'] }, 'fiscal_document.rejected'],
    ['fiscal.issue.refresh', 'fiscal_document', { status: ['processando', 'denegada'] }, 'fiscal_document.rejected'],
    ['fiscal.cancel.result', 'fiscal_document', { status: ['cancelamento_pendente', 'cancelada'] }, 'fiscal_document.cancelled'],
    ['fiscal.issue.refresh', 'fiscal_document', { status: ['cancelamento_pendente', 'cancelada'] }, 'fiscal_document.cancelled'],
    ['service_orders.status_changed', 'service_orders', { to: [null, 'concluida'] }, 'service_order.completed'],
    ['service_orders.accepted', 'service_orders', { to: [null, 'concluida'] }, 'service_order.completed'],
  ] as const)('%s vira %s', (action, resource, changes, expected) => {
    expect(type(row(action, resource, changes as AuditFactRow['changes']))).toBe(expected);
    expect(WEBHOOK_AUDIT_ACTIONS).toContain(action);
  });

  it.each([
    ['cancelamento recusado devolve a nota a autorizada: não é nova autorização', row('fiscal.cancel.result', 'fiscal_document', { status: ['cancelamento_pendente', 'autorizada'] })],
    ['nota ainda em processamento', row('fiscal.issue.result', 'fiscal_document', { status: ['enviando', 'processando'] })],
    ['reconsulta sem mudança de estado', row('fiscal.issue.refresh', 'fiscal_document', null)],
    ['OS que só mudou de etapa', row('service_orders.status_changed', 'service_orders', { to: [null, 'em_execucao'] })],
    ['ação fora do catálogo', row('sales.document.update', 'sales_documents')],
    ['registro sem id', row('sales.sale.confirm', 'sales_documents', null, null)],
    ['mesma ação em outro recurso', row('sales.sale.confirm', 'parties')],
  ])('não vira evento: %s', (_label, input) => {
    expect(factFromAudit(input, lookups)).toBeNull();
  });

  it('fornecedor não vira evento de cliente', () => {
    expect(type(row('party.create', 'parties'), { ...lookups, partyRoles: new Map([[ID, ['supplier']]]) })).toBeNull();
    expect(type(row('party.create', 'parties'), { ...lookups, partyRoles: new Map() })).toBeNull();
  });

  it('título: o registro é o título, e a área é a do lado dele', () => {
    expect(factFromAudit(row('finance.document.create', 'fin_documents', null, DOC), lookups)).toMatchObject({ type: 'title.created', recordId: DOC, area: 'finance_receivables' });
    expect(factFromAudit(row('finance.settlement.create', 'fin_settlements'), lookups)).toMatchObject({ type: 'title.paid', recordId: DOC, area: 'finance_payables' });
    expect(factFromAudit(row('finance.renegotiation.create', 'fin_renegotiations', { documentId: [null, DOC] }), lookups)).toMatchObject({ type: 'title.created', recordId: DOC, area: 'finance_receivables' });
    expect(factFromAudit(row('finance.document.create', 'fin_documents', null, ID), { ...lookups, titles: new Map() })).toBeNull();
  });

  it('estoque: só o movimento que cruza o mínimo', () => {
    const move = (previous: number, resulting: number, minimum: number | null) => factFromStockMovement({ id: 'm1', productId: ID, previous, resulting, minimum, occurredAt: at });
    expect(move(10, 5, 5)).toMatchObject({ sourceKind: 'estoque', sourceId: 'm1', type: 'stock.low', recordId: ID, area: 'inventory' });
    expect(move(5, 4, 5)).toBeNull();
    expect(move(10, 6, 5)).toBeNull();
    expect(move(4, 5, 5)).toBeNull();
    expect(move(10, 0, null)).toBeNull();
    expect(move(10, 0, 0)).toBeNull();
  });
});

describe('F7-B5: nomes antigos', () => {
  it('quem escolheu o nome antigo continua recebendo com ele', () => {
    expect(canonicalWebhookEvent('sale.created')).toBe('sale.confirmed');
    expect(canonicalWebhookEvent('invoice.created')).toBe('title.created');
    expect(canonicalWebhookEvent('invoice.paid')).toBe('title.paid');
    expect(canonicalWebhookEvent('deal.won')).toBeNull();
    expect(webhookEventName(['deal.won', 'sale.created'], 'sale.confirmed')).toBe('sale.created');
    expect(webhookEventName(['sale.created', 'sale.confirmed'], 'sale.confirmed')).toBe('sale.confirmed');
    expect(webhookEventName(['sale.created'], 'sale.cancelled')).toBeNull();
    for (const name of WEBHOOK_EVENT_TYPES) expect(WEBHOOK_SUBSCRIBABLE_EVENTS).toContain(name);
  });
});

describe('F7-B5: corpo e tentativas', () => {
  it('corpo só com tipo, id do registro, empresa, horário e versão', () => {
    const body = webhookBody({ eventId: 'evt', name: 'sale.confirmed', recordId: ID, companyId: 'empresa', occurredAt: at });
    expect(JSON.parse(body)).toEqual({ id: 'evt', type: 'sale.confirmed', recordId: ID, companyId: 'empresa', occurredAt: '2027-01-04T12:00:00.000Z', version: 1 });
  });

  it('o fato não carrega resumo, valor nem dado da pessoa que a trilha tenha', () => {
    const fact = factFromAudit(row('sales.sale.confirm', 'sales_documents', { totalCents: [null, 987_654], partyName: [null, 'Pessoa SINTETICA'] }), lookups);
    expect(JSON.stringify(fact)).not.toMatch(/987654|SINTETICA|totalCents/u);
  });

  it('tentativas em 1 min, 5 min, 15 min, 1 h, 6 h e 24 h após a anterior; a sétima é a última', () => {
    let when = at;
    const times: string[] = [];
    for (let attempt = 1; attempt < 7; attempt += 1) { when = nextAttemptAt(attempt, when)!; times.push(when.toISOString()); }
    expect(times.slice(0, 2)).toEqual(['2027-01-04T12:01:00.000Z', '2027-01-04T12:06:00.000Z']);
    expect(when.getTime() - at.getTime()).toBe((31 * 60 + 21) * 60_000);
    expect(nextAttemptAt(7, when)).toBeNull();
  });
});

describe('F7-B5: quem cadastrou pode ver?', () => {
  const access = (grants: EffectiveAccess['grants'], scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess =>
    ({ profileId: 'p', profileName: 'p', isOwner: false, grants, scopes });
  it('só a área que a pessoa vê inteira', () => {
    expect([...webhookAreasFor('u', access([{ resource: 'sales', actions: ['view'], ownOnly: false }]))]).toEqual(['sales']);
    expect([...webhookAreasFor('u', access([{ resource: 'sales', actions: ['view'], ownOnly: true }]))]).toEqual([]);
    expect([...webhookAreasFor('u', access([{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }], { bankAccountIds: ['c1'], costCenterIds: 'all' }))]).toEqual([]);
    expect([...webhookAreasFor('u', null)]).toEqual([]);
    expect(webhookAreasFor('u', { ...access([]), isOwner: true }).size).toBe(7);
  });
});
