import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { FinanceLedgerService, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { ledgerSettlementPort } from '../api/src/payments/webhooks/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPaymentWebhookRoutes } from '../api/src/plugins/payment-webhooks.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { WebhookHarness } from './helpers/payment-webhooks-fixtures.js';
import '../api/src/plugins/auth.js';

/*
 * F3-E5: rotas dos webhooks de pagamento e dos pagamentos sem título (sem banco, sem rede).
 *   - públicas: corpo bruto ≤ 256 KB; assinatura inválida → 400 sem detalhe e nada gravado; token do Pix
 *     desconhecido → 404; repetido → 200 duplicado; rota do simulador só quando ligada;
 *   - internas: sessão → perfil (finance_receivables.approve / finance_setup.edit) antes do corpo.
 */
type ActorKey = 'dono' | 'financeiro' | 'contador' | 'vendedor';
const actors: Record<ActorKey, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-fin', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { simulatorRoute?: boolean } = {}) {
  const h = await buildWebhookHarness();
  const scope = h.scopes.a;
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scope);
  for (const actor of Object.values(actors)) {
    access.addMember(scope, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: presets[actor.preset] });
  }
  const auditStore = new InMemoryAuditTrailStore();
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name as ActorKey] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: scope.tenantId, companyId: scope.companyId,
      companyIds: [scope.companyId] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: scope.tenantId, companyId: scope.companyId,
      tenantMembership: { tenantId: scope.tenantId, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: scope.tenantId, companyId: scope.companyId, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active', allowedCompanyIds: [scope.companyId], allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push(`${method} ${route.url}`);
  });
  await registerErrorHandlerPlugin(app);
  await registerPaymentWebhookRoutes(app, {
    backend: { repository: h.repository, owners: h.repository, transaction: (_scope, work) => h.repository.atomically(() => work(undefined)) },
    events: h.events,
    ledger: (audit) => ledgerSettlementPort({
      service: new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger: h.ledgerRepository, setup: h.setup, parties: h.parties, audit, now: () => WEBHOOK_NOW })),
      ledger: h.ledgerRepository, setup: h.setup,
    }),
    providers: h.providers,
    audit: new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    publicBaseUrl: 'https://app.dz23.test',
    simulatorRoute: options.simulatorRoute ?? false,
    now: () => WEBHOOK_NOW,
  });
  await app.ready();
  return { app, h, auditStore, routes };
}

async function webhook(app: FastifyInstance, url: string, payload: Buffer, headers: Record<string, string> = goodHeaders) {
  const response = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, payload });
  return { status: response.statusCode, body: response.body ? response.json() : {} };
}

const paid = (providerChargeId: string, eventId = 'evt_rota_1'): PaymentWebhookEvent => ({ eventId, type: 'charge.paid', providerChargeId, paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z' });

async function chargeFixture(h: WebhookHarness) {
  const [installmentId, otherId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }, { dueDate: '2027-01-10', amountCents: 40_000 }]);
  const charge = h.charge(h.scopes.a, installmentId!);
  h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z' });
  return { installmentId: installmentId!, otherId: otherId!, charge };
}

describe('F3-E5: rotas públicas dos webhooks de pagamento', () => {
  it('registra as rotas do inventário', async () => {
    const { routes } = await buildFixture();
    expect(routes.sort()).toEqual([
      'GET /api/finance/payment-notices/stopped',
      'GET /api/finance/unapplied-payments',
      'POST /api/finance/payment-notices/:chargeId/retry',
      'POST /api/finance/pix/webhook',
      'POST /api/finance/refund-notices/:noticeId/retry',
      'POST /api/finance/unapplied-payments/:id/resolve',
      'POST /api/webhooks/payments/:provider',
      'POST /api/webhooks/pix/:hookToken',
      'POST /api/webhooks/pix/:hookToken/:kind',
    ]);
  });

  it('aviso válido → 200 processado e baixa; repetido 3 vezes → uma baixa; trilha como sistema:cobranca na empresa', async () => {
    const { app, h, auditStore } = await buildFixture();
    const { installmentId, charge } = await chargeFixture(h);
    const body = webhookBody([paid(charge.providerChargeId)], { payment: { id: charge.providerChargeId } });
    const statuses = [];
    for (let round = 0; round < 3; round += 1) statuses.push((await webhook(app, '/api/webhooks/payments/parceiro', body)).body.data.status);
    expect(statuses).toEqual(['processado', 'duplicado', 'duplicado']);
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(1);
    const paidRow = auditStore.rows.find((row) => row.action === 'charge.paid')!;
    expect(paidRow).toMatchObject({ actorKind: 'system', actorId: 'sistema:cobranca', tenantId: h.scopes.a.tenantId, companyId: h.scopes.a.companyId });
    expect(auditStore.rows.some((row) => row.action === 'finance.settlement.create' && row.actorKind === 'system')).toBe(true);
  });

  it('assinatura inválida → 400 sem detalhe e nada gravado; maior que 256 KB → 413; provedor desconhecido → 404', async () => {
    const { app, h } = await buildFixture();
    const { installmentId, charge } = await chargeFixture(h);
    const invalid = await webhook(app, '/api/webhooks/payments/parceiro', webhookBody([paid(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), { 'x-fake-token': 'errado' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toMatchObject({ code: 'PAYMENT_WEBHOOK_SIGNATURE_INVALID', message: 'Aviso recusado.' });
    expect(Object.keys(invalid.body.error.details ?? {})).toEqual([]);
    expect(invalid.body.error.message).not.toMatch(/token|assinatura/iu);
    const big = await webhook(app, '/api/webhooks/payments/parceiro', Buffer.alloc(256 * 1024 + 10, 0x20));
    expect(big.status).toBe(413);
    expect((await webhook(app, '/api/webhooks/payments/provedor-desconhecido', webhookBody([]))).status).toBe(404);
    expect(h.events.events.size).toBe(0);
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(0);
  });

  it('a rota do simulador só existe ligada (fora de produção, parceiro no simulador)', async () => {
    const off = await buildFixture({ simulatorRoute: false });
    expect((await webhook(off.app, '/api/webhooks/payments/simulador', webhookBody([]))).status).toBe(404);
    const on = await buildFixture({ simulatorRoute: true });
    const { charge } = await chargeFixture(on.h);
    const result = await webhook(on.app, '/api/webhooks/payments/simulador', webhookBody([paid(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }));
    expect(result.body.data.status).toBe('processado');
  });

  it('Pix: token desconhecido → 404 sem detalhe (igual a rota inexistente); token certo com o sufixo /pix do BCB → processado', async () => {
    const { app, h } = await buildFixture();
    const configured = await app.inject({ method: 'POST', url: '/api/finance/pix/webhook', headers: { 'x-test-actor': 'financeiro' } });
    expect(configured.statusCode).toBe(200);
    expect(configured.body).not.toMatch(/api\/webhooks\/pix\//u);
    const token = h.provider.configuredUrls.at(-1)!.split('/').at(-1)!;
    const unknown = await webhook(app, `/api/webhooks/pix/${'B'.repeat(43)}/pix`, webhookBody([]));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe('Route not found.');
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-11', amountCents: 25_000 }]);
    const pixCharge = h.charge(h.scopes.a, installmentId!, { provider: 'pix_bcb', providerChargeId: 'txidRotaPix00000000000000001', kind: 'pix', amountCents: 25_000 });
    h.provider.remote.set(pixCharge.providerChargeId, { providerChargeId: pixCharge.providerChargeId, status: 'paga', paidCents: 25_000 });
    const result = await webhook(app, `/api/webhooks/pix/${token}/pix`, webhookBody([{ ...paid(pixCharge.providerChargeId, 'e2e-rota'), paidCents: 25_000 }]));
    expect(result).toMatchObject({ status: 200, body: { data: { status: 'processado' } } });
    expect((await h.installment(h.scopes.a, installmentId!)).status).toBe('paga');
  });
});

describe('F3-E5: pagamentos sem título (rotas internas)', () => {
  async function withPending() {
    const fixture = await buildFixture();
    const { h, app } = fixture;
    const { installmentId, otherId, charge } = await chargeFixture(h);
    await h.ledger.settle('tx-memoria', { actorId: 'user-dono', access: 'system', via: 'api' }, h.scopes.a, { installmentId, paidOn: '2026-12-03',
      bankAccountId: defaultBankAccountId(h.scopes.a), method: 'pix', source: 'manual', idempotencyKey: 'baixa-manual-rota' });
    await webhook(app, '/api/webhooks/payments/parceiro', webhookBody([paid(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }));
    return { ...fixture, otherId, pending: h.repository.allUnapplied()[0]! };
  }

  it('lista: sem sessão 401; contador e vendedor 403 (perfil antes do corpo); financeiro vê a pendência', async () => {
    const { app, pending } = await withPending();
    expect((await app.inject({ method: 'GET', url: '/api/finance/unapplied-payments' })).statusCode).toBe(401);
    for (const actor of ['contador', 'vendedor']) {
      const denied = await app.inject({ method: 'GET', url: '/api/finance/unapplied-payments?status=nao-existe', headers: { 'x-test-actor': actor } });
      expect(denied.statusCode, actor).toBe(403);
      expect(denied.json().error.code).toMatch(/^ACCESS_/u);
    }
    const list = await app.inject({ method: 'GET', url: '/api/finance/unapplied-payments?status=pendente', headers: { 'x-test-actor': 'financeiro' } });
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toMatchObject({ total: 1, items: [{ id: pending.id, reason: 'titulo_pago', amountCents: 40_000, status: 'pendente' }] });
  });

  it('dinheiro sem título e aviso parado são da empresa: "só os seus" não lista, não resolve nem tenta de novo', async () => {
    const { app, pending } = await withPending();
    vi.spyOn(app.access, 'forRequest').mockResolvedValue({ profileId: 'custom', profileName: 'Personalizado', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      grants: [{ resource: 'finance_receivables', actions: ['view', 'edit', 'approve'], ownOnly: true }] });
    for (const request of [{ method: 'GET' as const, url: '/api/finance/unapplied-payments' }, { method: 'POST' as const, url: `/api/finance/unapplied-payments/${pending.id}/resolve`, payload: { resolution: 'devolvido_ao_cliente' } },
      { method: 'GET' as const, url: '/api/finance/payment-notices/stopped' }, { method: 'POST' as const, url: '/api/finance/payment-notices/99999999-9999-4999-8999-999999999999/retry', payload: {} }]) {
      const response = await app.inject({ ...request, headers: { 'x-test-actor': 'financeiro' } });
      expect([response.statusCode, response.json().error.code]).toEqual([403, 'ACCESS_OWN_ONLY']);
    }
  });

  it('resolver: aplicar em outra parcela dá baixa nela; de novo → 409; corpo inválido → 400; vendedor → 403 antes do corpo', async () => {
    const { app, h, otherId, pending, auditStore } = await withPending();
    const url = `/api/finance/unapplied-payments/${pending.id}/resolve`;
    expect((await app.inject({ method: 'POST', url, headers: { 'x-test-actor': 'vendedor' }, payload: { qualquer: 1 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: { 'x-test-actor': 'financeiro' }, payload: { resolution: 'sumir' } })).statusCode).toBe(400);
    const done = await app.inject({ method: 'POST', url, headers: { 'x-test-actor': 'financeiro' }, payload: { resolution: 'aplicar_em_outra_parcela', installmentId: otherId } });
    expect(done.statusCode).toBe(200);
    expect(done.json().data.unappliedPayment).toMatchObject({ status: 'resolvido', resolution: 'aplicar_em_outra_parcela', resolvedBy: 'user-fin' });
    expect(await h.settlements(h.scopes.a, otherId)).toEqual([expect.objectContaining({ source: 'cobranca', sourceRef: `sem-titulo:${pending.id}` })]);
    expect(auditStore.rows.some((row) => row.action === 'charge.unapplied.resolve' && row.actorId === 'user-fin')).toBe(true);
    const again = await app.inject({ method: 'POST', url, headers: { 'x-test-actor': 'financeiro' }, payload: { resolution: 'devolvido_ao_cliente' } });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('UNAPPLIED_PAYMENT_ALREADY_RESOLVED');
  });

  it('REQ-F3-020: avisos parados — só quem aprova recebimentos vê e manda tentar; corpo com campo → 400; de fora → 404; trilha com a pessoa', async () => {
    const { app, h, auditStore } = await buildFixture();
    const { installmentId, charge } = await chargeFixture(h);
    await h.repository.scheduleRecheck(undefined, h.scopes.a, { chargeId: charge.id, provider: charge.provider, providerChargeId: charge.providerChargeId,
      at: '2026-11-01T12:00:00.000Z', nextCheckAt: '2026-11-01T12:05:00.000Z', actorId: 'sistema:cobranca' });
    await h.repository.updateRecheck(undefined, h.scopes.a, charge.id, { resolvedAt: '2026-12-02T12:00:00.000Z', resolution: 'prazo_esgotado', lastProviderStatus: 'sem_resposta', actorId: 'sistema:cobranca' });
    const url = `/api/finance/payment-notices/${charge.id}/retry`;
    const call = (method: 'GET' | 'POST', target: string, actor?: ActorKey, payload?: object) =>
      app.inject({ method, url: target, ...(actor ? { headers: { 'x-test-actor': actor } } : {}), ...(payload ? { payload } : {}) });
    expect((await call('GET', '/api/finance/payment-notices/stopped')).statusCode).toBe(401);
    for (const actor of ['contador', 'vendedor'] as const) {
      expect((await call('GET', '/api/finance/payment-notices/stopped', actor)).statusCode).toBe(403);
      expect((await call('POST', url, actor, { valor: 1 })).statusCode).toBe(403);
    }
    expect((await call('GET', '/api/finance/payment-notices/stopped', 'financeiro')).json().data.items).toMatchObject([{ chargeId: charge.id, state: 'parado', reason: 'sem_resposta' }]);
    expect((await call('POST', url, 'financeiro', { valor: 1 })).statusCode).toBe(400);
    expect((await call('POST', '/api/finance/payment-notices/99999999-9999-4999-8999-999999999999/retry', 'financeiro', {})).statusCode).toBe(404);
    const done = await call('POST', url, 'financeiro', {});
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().data).toEqual({ state: 'pago', reason: null });
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(1);
    expect(auditStore.rows.filter((row) => row.action === 'charge.payment_recheck_retried')).toMatchObject([{ actorId: 'user-fin', recordId: charge.id }]);
    expect((await call('GET', '/api/finance/payment-notices/stopped', 'financeiro')).json().data.items).toEqual([]);
  });

  it('REQ-F3-020: estorno avisado sem registro — na mesma lista; só quem aprova recebimentos manda registrar; de fora → 404; trilha com a pessoa', async () => {
    const { app, h, auditStore } = await buildFixture();
    const { charge } = await chargeFixture(h);
    const noticeId = '77777777-7777-4777-8777-777777777777';
    await h.repository.keepRefundNotice(undefined, h.scopes.a, { id: noticeId, chargeId: charge.id, provider: charge.provider, providerChargeId: charge.providerChargeId, eventId: 'evt_e',
      payloadSha256: 'a'.repeat(64), refundTotalCents: 1_000, totalUnknown: false, feeRefundedCents: null, occurredAt: '2026-12-02T12:00:00.000Z', occurredOn: '2026-12-02',
      receivedAt: '2026-12-02T12:00:00.000Z', nextAttemptAt: '2026-12-02T12:15:00.000Z', createdBy: 'sistema:cobranca' });
    const url = `/api/finance/refund-notices/${noticeId}/retry`;
    const call = (method: 'GET' | 'POST', target: string, actor?: ActorKey, payload?: object) =>
      app.inject({ method, url: target, ...(actor ? { headers: { 'x-test-actor': actor } } : {}), ...(payload ? { payload } : {}) });
    const listed = async () => (await call('GET', '/api/finance/payment-notices/stopped', 'financeiro')).json().data.refunds;
    expect(await listed()).toMatchObject([{ id: noticeId, chargeId: charge.id, amountCents: 1_000, reason: 'falha' }]);
    expect((await call('POST', url)).statusCode).toBe(401);
    for (const actor of ['contador', 'vendedor'] as const) expect((await call('POST', url, actor, {})).statusCode).toBe(403);
    expect((await call('POST', url, 'financeiro', { valor: 1 })).statusCode).toBe(400);
    const early = await call('POST', url, 'financeiro', { checked: true });
    expect([early.statusCode, early.json().error.code]).toEqual([409, 'REFUND_NOTICE_TOO_EARLY']);
    expect((await call('POST', '/api/finance/refund-notices/99999999-9999-4999-8999-999999999999/retry', 'financeiro', {})).statusCode).toBe(404);
    for (let round = 0; round < 2; round += 1) expect((await call('POST', url, 'financeiro', {})).json().data).toEqual({ state: 'registrado', reason: null });
    expect(h.repository.allUnapplied()).toMatchObject([{ reason: 'estorno_no_provedor', amountCents: 1_000 }]);
    expect(auditStore.rows.filter((row) => row.action === 'charge.refund_notice_retried')).toMatchObject([{ actorId: 'user-fin', recordId: charge.id }]);
    expect(await listed()).toEqual([]);
  });

  it('ligar o aviso do Pix: contador → 403; financeiro → 200 sem devolver o token', async () => {
    const { app, h } = await buildFixture();
    expect((await app.inject({ method: 'POST', url: '/api/finance/pix/webhook', headers: { 'x-test-actor': 'contador' } })).statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: '/api/finance/pix/webhook', headers: { 'x-test-actor': 'financeiro' } });
    expect(ok.json().data).toEqual({ configuredAt: WEBHOOK_NOW.toISOString() });
    expect(h.repository.activePixHooks(h.scopes.a)).toHaveLength(1);
  });
});
