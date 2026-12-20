import { afterEach, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { auditAreasFor, auditContentVisibility, restrictedAuditSummary } from '../api/src/audit-trail/audit-visibility.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { TerminalError, translateTerminalError } from '../api/src/pos/terminals/index.js';
import { PrivacySubjectsService, inMemoryPrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import {
  ANONYMIZED_SIGNER_NAME,
  ServiceOrderError,
  createServiceOrderModule,
  inMemoryServiceOrderBackend,
  serviceOrderContentSha256,
  serviceOrderErrorFromDatabase,
} from '../api/src/service-orders/index.js';
import { buildTestApp } from './helpers/app.js';
import { serviceOrderAcceptanceAnonymizerOwnTransaction } from './helpers/service-order-anonimizador-memoria.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticPng } from './helpers/service-order-sintetico.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * Junção da onda 1 da F5 (FIX-O0, B1, C1, D1, E1 juntos), sem banco:
 *   - os quatro fragmentos de acesso (f5-depositos, f5-compras, f5-pdv-terminais, f5-ordens-servico) entram em
 *     ROUTE_ACCESS_FRAGMENTS, na ordem B1, C1, D1, E1, e o app de teste (app.ts real) registra as rotas deles;
 *   - a trilha dos recursos novos cai na área certa (depósitos → estoque; compras → compras; terminais e turno → PDV;
 *     ordem de serviço → ordens de serviço) e o resumo restrito diz a área;
 *   - a FK composta do depósito (D1 e E1, acrescentada na junção) vira o erro do domínio (422, em português);
 *   - LGPD: o pedido do titular chama o anonimizador ligado da OS — o aceite fica anonimizado e o hash continua conferindo.
 * O caminho do Postgres (mesmo COMMIT) está em f5-guarda-ordem-servico.integration.test.ts.
 */
const SCOPE = { tenantId: 'tenant-juncao-o1', companyId: 'company-juncao-o1' };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

function access(grants: EffectiveAccess['grants']): EffectiveAccess {
  return { profileId: 'teste', profileName: 'Teste', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

describe('junção F5 onda 1: inventário de acesso e rotas no app real', () => {
  it('os quatro fragmentos da onda 1 estão registrados, na ordem B1, C1, D1, E1, logo antes dos quatro da onda 2', () => {
    // Junção O9: as posições contam a partir do fim da onda 6 (f5-os-faturamento); os fragmentos das ondas seguintes vêm depois.
    const allNames = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    const names = allNames.slice(0, allNames.indexOf('f5-os-faturamento') + 1);
    // Junção da onda 2: os quatro fragmentos dela vêm depois (o fim exato da lista é conferido em f5-juncao-o2.test.ts).
    // Junção O3: os 3 fragmentos da onda 3 entram no fim (conferidos em f5-juncao-o3.test.ts).
    // Junção O4/O5: os 4 fragmentos da onda 4 e os 4 da onda 5 entram no fim (conferidos em f5-juncao-o4/o5.test.ts).
    expect(names.slice(-22, -18)).toEqual(['f5-depositos', 'f5-compras', 'f5-pdv-terminais', 'f5-ordens-servico']);
    const routes = (name: string) => Object.keys(ROUTE_ACCESS_FRAGMENTS.find((fragment) => fragment.name === name)!.routes).length;
    // FIX-O8 (P-D7-c): f5-pdv-terminais +2 (GET e PUT /api/pos/v2/settings, Configurações › Caixa).
    // JUNCAO-O11 (FIX-O11C, REQ-F5-081): f5-ordens-servico +1 (PATCH /api/service-orders/checklist-templates/:id).
    expect([routes('f5-depositos'), routes('f5-compras'), routes('f5-pdv-terminais'), routes('f5-ordens-servico')]).toEqual([5, 20, 5, 19]);
  });

  it('o app de teste (app.ts real) registra as rotas de depósitos, compras, terminais e ordens de serviço', async () => {
    const context = await buildTestApp();
    closers.push(() => context.close());
    for (const [method, url] of [
      ['GET', '/api/inventory/v2/locations'], ['PATCH', '/api/inventory/v2/locations/:id'],
      ['GET', '/api/purchases/orders'], ['POST', '/api/purchases/orders/:id/approve'], ['GET', '/api/purchases/quotations/:id/comparison'],
      ['GET', '/api/pos/v2/terminals'], ['PATCH', '/api/pos/v2/terminals/:id'],
      ['GET', '/api/service-orders'], ['POST', '/api/service-orders/:id/acceptance'],
    ] as const) {
      expect(context.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }
  });
});

describe('junção F5 onda 1: área da trilha dos recursos novos', () => {
  it('depósitos → estoque; pedido, cotação e alçada → compras; terminal e turno → PDV; ordem de serviço → ordens de serviço', () => {
    expect(auditAreasFor('inventory_locations')).toEqual(['inventory']);
    for (const resource of ['purchase_orders', 'purchase_quotations', 'purchase_approval_rules']) expect(auditAreasFor(resource), resource).toEqual(['purchases']);
    for (const resource of ['pos_terminals', 'pos_shift_events', 'pos_shift_closing_lines']) expect(auditAreasFor(resource), resource).toEqual(['pos']);
    expect(auditAreasFor('service_orders')).toEqual(['service_orders']);
    expect(restrictedAuditSummary('inventory_locations', 'inventory.location.update')).toBe('Registro de Estoque alterado');
    expect(restrictedAuditSummary('purchase_orders', 'create')).toBe('Registro de Compras criado');
    expect(restrictedAuditSummary('pos_terminals', 'created')).toBe('Registro de PDV criado');
    expect(restrictedAuditSummary('service_orders', 'update')).toBe('Registro de Ordens de serviço alterado');
  });

  it('o conteúdo só sai para quem vê a área inteira (falha fechada para "só os seus" e para outra área)', () => {
    const inventory = auditContentVisibility('estoquista-1', access([{ resource: 'inventory', actions: ['view'], ownOnly: false }]));
    expect(inventory('inventory_locations')).toBe(true);
    expect(inventory('purchase_orders')).toBe(false);
    expect(inventory('pos_terminals')).toBe(false);
    const ownOnly = auditContentVisibility('comprador-1', access([{ resource: 'purchases', actions: ['view'], ownOnly: true }]));
    expect(ownOnly('purchase_orders')).toBe(false);
    const pos = auditContentVisibility('gerente-1', access([{ resource: 'pos', actions: ['view'], ownOnly: false }]));
    expect([pos('pos_terminals'), pos('pos_shift_events'), pos('service_orders')]).toEqual([true, true, false]);
  });
});

describe('junção F5 onda 1: FK composta do depósito vira o erro do domínio', () => {
  it('terminal: depósito padrão de outra empresa ou inexistente → POS_TERMINAL_LOCATION_INVALID (422, em português)', () => {
    const error = translateTerminalError({ code: '23503', constraint: 'pos_terminals_default_location_fkey' });
    expect(error).toBeInstanceOf(TerminalError);
    expect(error).toMatchObject({ code: 'POS_TERMINAL_LOCATION_INVALID', statusCode: 422 });
    expect((error as TerminalError).message).toMatch(/depósito padrão não existe nesta empresa/u);
  });

  it('OS: depósito da peça de outra empresa ou inexistente → SERVICE_ORDER_LOCATION_NOT_FOUND (422); as outras FKs seguem como antes', () => {
    const wrapped = { message: 'falha', cause: { code: '23503', constraint: 'service_order_items_location_fkey' } };
    const error = serviceOrderErrorFromDatabase(wrapped);
    expect(error).toBeInstanceOf(ServiceOrderError);
    expect(error).toMatchObject({ code: 'SERVICE_ORDER_LOCATION_NOT_FOUND', statusCode: 422 });
    expect(serviceOrderErrorFromDatabase({ code: '23503', constraint: 'service_order_items_product_fkey' })?.code).toBe('SERVICE_ORDER_PRODUCT_NOT_FOUND');
    expect(serviceOrderErrorFromDatabase({ code: '23503', constraint: 'service_orders_customer_fkey' })?.code).toBe('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
  });
});

describe('junção F5 onda 1: LGPD do titular anonimiza o aceite da OS', () => {
  it('o pedido do titular chama o anonimizador ligado: nome → rótulo, documento → nulo, hash do aceite igual ao recalculado', async () => {
    const parties = inMemoryPartiesStore();
    const person = await parties.repository.create(undefined, SCOPE, {
      kind: 'pf', roles: ['customer'], name: 'Titular SINTETICO Memória', document: { kind: 'cpf', value: '52998224725' },
    }, 'dono-1');
    const backend = inMemoryServiceOrderBackend();
    backend.repository.addParty(SCOPE, person.id);
    backend.repository.addMember(SCOPE, 'tecnico-1');
    const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
    const module = createServiceOrderModule({ backend, storage: new MemoryServiceOrderStorage(), clock });
    const ctx = serviceOrderContext(SCOPE, 'dono-1', { ownOnly: false });
    const { order } = await module.orders.open(ctx, {
      customerPartyId: person.id, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', description: 'Diagnóstico SINTETICO', qtyMilli: 1000, unitPriceCents: 4000 }],
    }, 'chave-juncao-o1-memoria-0001');
    await module.orders.transition(ctx, order.id, 'em_execucao');
    await module.orders.transition(ctx, order.id, 'aguardando_aceite');
    const preview = await module.acceptance.preview(ctx, order.id);
    await module.acceptance.accept(ctx, order.id, { signerName: 'Titular SINTETICO Memória', signerDocument: '52998224725', signaturePng: syntheticPng(order.id), contentSha256: preview.contentSha256 });

    const events: AuditEvent[] = [];
    const privacyContext: PrivacyContext = { scope: SCOPE, actorId: 'dono-1', authorizeParty: () => undefined, audit: async (event) => { events.push(event); } };
    const privacy = new PrivacySubjectsService(inMemoryPrivacySubjectsStore({ parties: parties.repository }), () => new Date('2026-12-13T15:00:00.000Z'),
      [serviceOrderAcceptanceAnonymizerOwnTransaction(backend, clock)]);
    const { request } = await privacy.open(privacyContext, { requesterName: 'Titular SINTETICO Memória', channel: 'email', type: 'anonimizacao', partyId: person.id });
    const result = await privacy.anonymize(privacyContext, person.id, { requestId: request.id, confirm: true });
    // FIX-F5-O1: a resposta ao titular cita o aceite da OS anonimizado (e o resultado traz a contagem por módulo).
    expect(result.request.response).toContain('Ordens de serviço: 1 aceite(s) do cliente com nome e documento trocados pelo rótulo');
    expect(result.linked).toEqual([{ resource: 'service_orders', anonymized: 1 }]);

    const [acceptance] = await backend.transaction(SCOPE, (tx) => backend.repository.listAcceptances(tx, SCOPE, [order.id]));
    expect(acceptance).toMatchObject({ signerName: ANONYMIZED_SIGNER_NAME, signerDocument: null, contentSha256: preview.contentSha256 });
    expect(acceptance!.anonymizedAt).not.toBeNull();
    const after = await module.acceptance.preview(ctx, order.id);
    expect(after.contentSha256).toBe(preview.contentSha256);
    expect(serviceOrderContentSha256(after.content)).toBe(preview.contentSha256);
    expect(events.map((event) => event.action)).toContain('service_orders.acceptance_anonymized');
    expect(events.map((event) => event.action).at(-1)).toBe('privacy.subject.anonymize');
  });
});
