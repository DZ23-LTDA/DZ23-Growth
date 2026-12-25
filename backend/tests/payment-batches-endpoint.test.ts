import { afterEach, describe, expect, it } from 'vitest';

import { paymentBatchesRouteAccess } from '../api/src/access-control/route-inventory/f3-lotes.js';
import { buildBatchesApp } from './helpers/payment-batches-fixtures.js';

import type { FastifyInstance } from 'fastify';

/*
 * F3-E8: API do pagamento em lote (sem banco; o Postgres está em payment-batches.integration.test.ts).
 * Perfis do preset: dono; financeiro (payment_batches ALL) — três pessoas; contador (só ver); vendedor (nada
 * de lote); perfil vazio; "só a conta reserva" (escopo de conta).
 */
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function fixture(options: Parameters<typeof buildBatchesApp>[0] = {}) {
  const built = await buildBatchesApp(options);
  apps.push(built.app);
  const call = async (actor: string | null, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) => {
    const response = await built.app.inject({ method, url, ...(actor ? { headers: { 'x-test-actor': actor } } : {}), ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: response.statusCode, body: response.json() as Body };
  };
  return { ...built, call };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function eightThousand(fx: Fixture, key = 'lote-api-00001') {
  const items = [
    { installmentId: await fx.payable(300_000), method: 'boleto', target: fx.boleto(300_000) },
    { installmentId: await fx.payable(500_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' },
  ];
  const body = { bankAccountId: fx.account, scheduledFor: '2026-12-10', items, idempotencyKey: key };
  return { ...(await fx.call('financeiro', 'POST', '/api/finance/payment-batches', body)), request: body };
}

describe('F3-E8: rotas do pagamento em lote', () => {
  it('o fragmento de acesso cobre exatamente as rotas registradas', async () => {
    const { routes } = await fixture();
    const registered = routes.filter((route) => /\/api\/finance\/(payment-batches|approval-policies)/u.test(route)).sort();
    expect(registered).toEqual(Object.keys(paymentBatchesRouteAccess.routes).sort());
  });

  it('fluxo completo pela API: monta (201), repete a chave (200), manda, 2 aprovações de pessoas diferentes, envia e repete o envio sem pagar de novo', async () => {
    const fx = await fixture();
    const created = await eightThousand(fx);
    expect(created.status).toBe(201);
    expect(created.body.data.batch).toMatchObject({ status: 'rascunho', totalCents: 800_000, requiredApprovals: 2 });
    const id = created.body.data.batch.id;
    const hash = created.body.data.batch.itemsHash;
    const repeated = await fx.call('financeiro', 'POST', '/api/finance/payment-batches', created.request);
    expect([repeated.status, repeated.body.data.batch.id, repeated.body.data.replayed]).toEqual([200, id, true]);
    const otherBody = await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { ...created.request, scheduledFor: '2026-12-11' });
    expect([otherBody.status, otherBody.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);

    expect((await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/send`, {})).body.error?.code).toBe('PAYMENT_BATCH_NOT_APPROVED');
    expect((await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/submit`, {})).body.data.batch.status).toBe('aguardando_aprovacao');
    const own = await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash });
    expect(own.status).toBe(403);
    expect(own.body.error?.code).toBe('PAYMENT_APPROVER_IS_CREATOR');
    expect((await fx.call('financeiro2', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash })).body.data).toMatchObject({ approvalsCount: 1 });
    const twice = await fx.call('financeiro2', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash });
    expect([twice.status, twice.body.error?.code]).toEqual([409, 'PAYMENT_APPROVAL_DUPLICATE']);
    const approved = await fx.call('dono', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash });
    expect(approved.body.data.batch.status).toBe('aprovado');

    const sent = await fx.call('financeiro3', 'POST', `/api/finance/payment-batches/${id}/send`, {});
    expect(sent.status).toBe(200);
    expect(sent.body.data.summary).toMatchObject({ sent: 2, scheduled: 2 });
    expect((await fx.call('financeiro3', 'POST', `/api/finance/payment-batches/${id}/send`, {})).body.data.summary.sent).toBe(0);
    expect(fx.partner!.calls).toHaveLength(2);
    const trail = await fx.auditStore.listByRecord({ tenantId: fx.scope.tenantId, companyId: fx.scope.companyId }, 'fin_payment_batches', id);
    expect(trail.map((event) => event.action)).toEqual(expect.arrayContaining(['payment.batch.create', 'payment.batch.submit', 'payment.batch.approve', 'payment.batch.send']));
  });

  it('aprovação com hash antigo → 409; trocar item depois de 1 aprovação zera as aprovações', async () => {
    const fx = await fixture();
    const created = await eightThousand(fx);
    const id = created.body.data.batch.id;
    const hash = created.body.data.batch.itemsHash;
    await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/submit`, {});
    await fx.call('financeiro2', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash });
    const items = created.body.data.items.map((item: { installmentId: string; method: string; target: string }) => ({ installmentId: item.installmentId, method: item.method, target: item.target }));
    items[1].target = 'nova-chave@exemplo.test';
    const edited = await fx.call('financeiro', 'PATCH', `/api/finance/payment-batches/${id}/items`, { items });
    expect(edited.body.data).toMatchObject({ approvalsCount: 0, batch: { revision: 2, status: 'aguardando_aprovacao' } });
    const stale = await fx.call('dono', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: hash });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'PAYMENT_APPROVAL_STALE']);
  });

  it('linha digitável com valor diferente do título → 422 com o erro do item; mesma parcela em dois lotes → 409', async () => {
    const fx = await fixture();
    const installmentId = await fx.payable(300_000);
    const wrong = await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { bankAccountId: fx.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-api-errado',
      items: [{ installmentId, method: 'boleto', target: fx.boleto(299_999) }] });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error).toMatchObject({ code: 'PAYMENT_BATCH_ITEMS_INVALID', details: { items: [{ line: 1, code: 'PAYMENT_TARGET_AMOUNT_MISMATCH' }] } });
    const ok = { bankAccountId: fx.account, scheduledFor: '2026-12-10', items: [{ installmentId, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] };
    expect((await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { ...ok, idempotencyKey: 'lote-api-certo-1' })).status).toBe(201);
    const again = await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { ...ok, idempotencyKey: 'lote-api-certo-2' });
    expect([again.status, again.body.error?.code]).toEqual([409, 'PAYMENT_BATCH_INSTALLMENT_IN_OTHER_BATCH']);
  });

  it('perfil vazio e vendedor → 403 antes do corpo; sem sessão → 401; contador vê e não monta nem aprova; campo desconhecido → 400', async () => {
    const fx = await fixture();
    expect((await fx.call('vazio', 'POST', '/api/finance/payment-batches', { lixo: true })).status).toBe(403);
    expect((await fx.call('vendedor', 'GET', '/api/finance/payment-batches')).status).toBe(403);
    expect((await fx.call(null, 'GET', '/api/finance/payment-batches')).status).toBe(401);
    expect((await fx.call('contador', 'GET', '/api/finance/payment-batches')).status).toBe(200);
    const created = await eightThousand(fx);
    expect((await fx.call('contador', 'POST', '/api/finance/payment-batches', { lixo: true })).status).toBe(403);
    expect((await fx.call('contador', 'POST', `/api/finance/payment-batches/${created.body.data.batch.id}/approve`, { itemsHash: created.body.data.batch.itemsHash })).status).toBe(403);
    expect((await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { bankAccountId: fx.account, scheduledFor: '2026-12-10', items: [], idempotencyKey: 'x', extra: 1 })).status).toBe(400);
  });

  it('escopo de conta: lote de outra conta não existe (404) e some da lista', async () => {
    const fx = await fixture();
    const created = await eightThousand(fx);
    expect((await fx.call('contaReserva', 'GET', `/api/finance/payment-batches/${created.body.data.batch.id}`)).status).toBe(404);
    expect((await fx.call('contaReserva', 'GET', '/api/finance/payment-batches')).body.data.items).toHaveLength(0);
    expect((await fx.call('financeiro', 'GET', '/api/finance/payment-batches')).body.data.items).toHaveLength(1);
  });

  it('sem parceiro → 503 "Pronto, aguardando credencial" e o lote continua aprovado', async () => {
    const fx = await fixture({ partner: null });
    const created = await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { bankAccountId: fx.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-api-sem-parc',
      items: [{ installmentId: await fx.payable(100_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    const id = created.body.data.batch.id;
    await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/submit`, {});
    await fx.call('dono', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: created.body.data.batch.itemsHash });
    const sent = await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/send`, {});
    expect(sent.status).toBe(503);
    expect(sent.body.error).toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED', message: expect.stringMatching(/^Pronto, aguardando credencial/u) });
    expect((await fx.call('financeiro', 'GET', `/api/finance/payment-batches/${id}`)).body.data.batch.status).toBe('aprovado');
  });

  it('alçadas: padrão visível; troca pelo financeiro com finance_setup; sobreposição → 422; contador não troca', async () => {
    const fx = await fixture();
    const before = await fx.call('financeiro', 'GET', '/api/finance/approval-policies');
    expect(before.body.data).toMatchObject({ isDefault: true, policies: [{ requiredApprovals: 1 }, { requiredApprovals: 2 }] });
    const bad = await fx.call('financeiro', 'PUT', '/api/finance/approval-policies', { policies: [{ minCents: 0, maxCents: 100, requiredApprovals: 1 }, { minCents: 50, maxCents: null, requiredApprovals: 2 }] });
    expect([bad.status, bad.body.error?.code]).toEqual([422, 'APPROVAL_POLICY_INVALID']);
    const good = await fx.call('financeiro', 'PUT', '/api/finance/approval-policies', { policies: [{ minCents: 0, maxCents: null, requiredApprovals: 2 }] });
    expect(good.body.data).toMatchObject({ isDefault: false, policies: [{ minCents: 0, maxCents: null, requiredApprovals: 2 }] });
    // FIX-REV-E: a segunda pessoa, com a tela de antes, não apaga a alçada da primeira.
    const stale = await fx.call('dono', 'PUT', '/api/finance/approval-policies', { policies: [{ minCents: 0, maxCents: null, requiredApprovals: 1 }], version: before.body.data.version });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'APPROVAL_POLICY_CHANGED']);
    expect(stale.body.error?.details).toMatchObject({ changedBy: 'outra_pessoa', current: { version: good.body.data.version, policies: [{ requiredApprovals: 2 }] } });
    expect((await fx.call('contador', 'PUT', '/api/finance/approval-policies', { policies: [] })).status).toBe(403);
  });

  it('item a conferir: o lote para e a rota de resolver exige aprovar', async () => {
    const fx = await fixture();
    const created = await fx.call('financeiro', 'POST', '/api/finance/payment-batches', { bankAccountId: fx.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-api-conferir',
      items: [{ installmentId: await fx.payable(100_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    const id = created.body.data.batch.id;
    await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/submit`, {});
    await fx.call('dono', 'POST', `/api/finance/payment-batches/${id}/approve`, { itemsHash: created.body.data.batch.itemsHash });
    fx.partner!.failFor(created.body.data.items[0].id, 'PAYMENT_CANCEL_UNCONFIRMED', 'O parceiro não confirmou o cancelamento.');
    const sent = await fx.call('financeiro', 'POST', `/api/finance/payment-batches/${id}/send`, {});
    expect(sent.body.data.batch.status).toBe('interrompido');
    expect(sent.body.data.summary.attention).toContain('não confirmou');
    expect((await fx.call('contador', 'POST', `/api/finance/payment-batches/${id}/items/1/resolve`, { outcome: 'nao_pago', reason: 'conferido' })).status).toBe(403);
    const resolved = await fx.call('dono', 'POST', `/api/finance/payment-batches/${id}/items/1/resolve`, { outcome: 'nao_pago', reason: 'Conferido: cancelado no parceiro.' });
    expect(resolved.body.data.batch.status).toBe('parcial');
  });
});
