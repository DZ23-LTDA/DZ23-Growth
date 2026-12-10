import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { reconciliationRouteAccess } from '../api/src/access-control/route-inventory/f3-conciliacao.js';
import { ROUTE_ACCESS_FRAGMENTS, mergeRouteAccessFragments } from '../api/src/access-control/route-inventory/index.js';
import { actorId, buildReconciliationFixture, scopeA } from './helpers/reconciliation-api-fixture.js';

import type { AuditSink } from '../api/src/audit-trail/index.js';

/*
 * F3-D5: API de conciliação (sem banco; o Postgres está em reconciliation-api.integration.test.ts).
 *   GET  /api/finance/reconciliation?bankAccountId&status&from&to&page&pageSize   linhas + sugestões + trilha
 *   GET  /api/finance/reconciliation/summary?bankAccountId                         pendências e saldos
 *   POST /api/finance/reconciliation/{confirm,create-title,transfer,ignore,batch}
 *   POST /api/finance/reconciliations/:id/undo { reason }                          reconciliation.approve
 * Perfis: financeiro (reconciliation ALL), contador (só ver), vendedor (sem reconciliation), perfil
 * vazio e "só a conta B" (escopo de conta: a linha da conta A não existe para ele → 404).
 */
type Fixture = Awaited<ReturnType<typeof buildReconciliationFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.app.close();
});
async function fixture(options: { audit?: AuditSink } = {}): Promise<Fixture> {
  const built = await buildReconciliationFixture(options);
  fixtures.push(built);
  return built;
}
const key = () => `k-${randomUUID()}`;

const LIST = '/api/finance/reconciliation';
const SUMMARY = '/api/finance/reconciliation/summary';

describe('F3-D5: inventário e permissão', () => {
  it('as rotas registradas são exatamente as do fragmento f3-conciliacao, todas com decisão de perfil', async () => {
    const { routes } = await fixture();
    expect([...routes].sort()).toEqual(Object.keys(reconciliationRouteAccess.routes).sort());
    expect(reconciliationRouteAccess.name).toBe('f3-conciliacao');
    for (const decision of Object.values(reconciliationRouteAccess.routes)) expect(decision.kind).toBe('profile');
  });

  it('o fragmento não colide com nenhuma rota do inventário (antes ou depois da junção)', () => {
    const joined = ROUTE_ACCESS_FRAGMENTS.some((fragment) => fragment.name === reconciliationRouteAccess.name);
    const base = joined
      ? Object.fromEntries(Object.entries(ROUTE_ACCESS_INVENTORY).filter(([route]) => !(route in reconciliationRouteAccess.routes)))
      : { ...ROUTE_ACCESS_INVENTORY };
    expect(() => mergeRouteAccessFragments(base, [reconciliationRouteAccess])).not.toThrow();
  });

  it('vendedor e perfil vazio → 403 em toda rota (antes do corpo); sem sessão → 401', async () => {
    const { request, accountA } = await fixture();
    const calls: Array<['GET' | 'POST' | 'PATCH', string]> = Object.keys(reconciliationRouteAccess.routes).map((route) => {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH', string];
      return [method, path.replace(':id', randomUUID())];
    });
    for (const [method, url] of calls) {
      const withAccount = url === SUMMARY ? `${url}?bankAccountId=${accountA.id}` : url;
      for (const actor of ['vendedor', 'vazio'] as const) {
        const response = await request(actor, method, withAccount, method === 'GET' ? undefined : { campo: 'desconhecido' });
        expect(response.status, `${actor} ${method} ${url}`).toBe(403);
        expect(response.body.error?.code, `${actor} ${method} ${url}`).toMatch(/^ACCESS_/u);
      }
      expect((await request(null, method, withAccount, method === 'GET' ? undefined : {})).status, `${method} ${url}`).toBe(401);
    }
  });

  it('contador (só ver) lê a lista e o resumo, mas não concilia, não ignora nem desfaz (403)', async () => {
    const { request, accountA, addLine } = await fixture();
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1590, description: 'TARIFA PACOTE' });
    expect((await request('contador', 'GET', LIST)).status).toBe(200);
    expect((await request('contador', 'GET', `${SUMMARY}?bankAccountId=${accountA.id}`)).status).toBe(200);
    expect((await request('contador', 'POST', `${LIST}/ignore`, { transactionId: line, reason: 'não é nosso' })).status).toBe(403);
    expect((await request('contador', 'POST', `${LIST}/batch`, { items: [{ transactionId: line, suggestionIndex: 0 }] })).status).toBe(403);
    expect((await request('contador', 'POST', `/api/finance/reconciliations/${randomUUID()}/undo`, { reason: 'lançado errado' })).status).toBe(403);
  });
});

describe('F3-D5: escopo de conta', () => {
  it('perfil sem a conta: a linha da conta A não existe (404) em toda ação, e não aparece na lista', async () => {
    const { request, accountA, accountB, addLine, tarifas } = await fixture();
    const lineA = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1590, description: 'TARIFA PACOTE' });
    const lineB = addLine({ bankAccountId: accountB.id, postedOn: '2027-04-11', amountCents: -990, description: 'TARIFA DOC' });

    const list = await request('contaB', 'GET', LIST);
    expect(list.status).toBe(200);
    expect(list.body.data.items.map((item: { id: string }) => item.id)).toEqual([lineB]);
    expect(list.body.data.total).toBe(1);

    const filtered = await request('contaB', 'GET', `${LIST}?bankAccountId=${accountA.id}`);
    expect(filtered.status).toBe(404);
    expect(filtered.body.error?.code).toBe('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    expect((await request('contaB', 'GET', `${SUMMARY}?bankAccountId=${accountA.id}`)).status).toBe(404);

    const attempts = [
      request('contaB', 'POST', `${LIST}/ignore`, { transactionId: lineA, reason: 'não é nosso' }),
      request('contaB', 'POST', `${LIST}/create-title`, { transactionId: lineA, categoryId: tarifas.id, description: 'Tarifa', idempotencyKey: key() }),
      request('contaB', 'POST', `${LIST}/confirm`, { transactionId: lineA, kind: 'baixa_existente', settlementIds: [randomUUID()], idempotencyKey: key() }),
      request('contaB', 'POST', `${LIST}/transfer`, { transactionId: lineB, counterpartTransactionId: lineA, idempotencyKey: key() }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(404);
      expect(response.body.error?.code).toBe('RECONCILIATION_TRANSACTION_NOT_FOUND');
    }
    const batch = await request('contaB', 'POST', `${LIST}/batch`, { items: [{ transactionId: lineA, suggestionIndex: 0 }] });
    expect(batch.status).toBe(200);
    expect(batch.body.data.results).toEqual([{ transactionId: lineA, ok: false, code: 'RECONCILIATION_TRANSACTION_NOT_FOUND' }]);
  });

  it('desfazer uma conciliação da conta A por quem só vê a conta B → 404', async () => {
    const { request, accountA, addLine, tarifas } = await fixture();
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1590, description: 'TARIFA PACOTE' });
    const done = await request('financeiro', 'POST', `${LIST}/create-title`, { transactionId: line, categoryId: tarifas.id, description: 'Tarifa', idempotencyKey: key() });
    expect(done.status).toBe(201);
    const undo = await request('contaB', 'POST', `/api/finance/reconciliations/${done.body.data.reconciliation.id}/undo`, { reason: 'lançado errado' });
    expect(undo.status).toBe(404);
    expect(undo.body.error?.code).toBe('RECONCILIATION_NOT_FOUND');
  });
});

describe('F3-D5: lista, conciliar, desfazer e trilha', () => {
  it('lista as pendentes com sugestões; a baixa que já existe vira baixa_existente e, confirmada, a linha some das pendentes', async () => {
    const { request, accountA, addLine, settledTitle } = await fixture();
    const settlementId = await settledTitle({ direction: 'receber', amountCents: 40_827, paidOn: '2027-04-12', bankAccountId: accountA.id });
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-13', amountCents: 40_827, description: 'PIX RECEBIDO ACME' });

    const list = await request('financeiro', 'GET', `${LIST}?bankAccountId=${accountA.id}&status=pendente`);
    expect(list.status).toBe(200);
    const [item] = list.body.data.items;
    expect(item).toMatchObject({ id: line, status: 'pendente', amountCents: 40_827, trail: [] });
    expect(item.suggestions[0]).toMatchObject({ kind: 'baixa_existente', settlementIds: [settlementId] });
    expect(item.suggestions[0].confidence).toBeGreaterThanOrEqual(90);

    const body = { transactionId: line, kind: 'baixa_existente', settlementIds: [settlementId], idempotencyKey: key() };
    const confirmed = await request('financeiro', 'POST', `${LIST}/confirm`, body);
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data.reconciliation).toMatchObject({ kind: 'baixa_existente', bankTransactionId: line, createdBy: actorId('financeiro') });
    const again = await request('financeiro', 'POST', `${LIST}/confirm`, body);
    expect(again.status).toBe(200);
    expect(again.body.data.reconciliation.id).toBe(confirmed.body.data.reconciliation.id);

    const pending = await request('financeiro', 'GET', `${LIST}?bankAccountId=${accountA.id}&status=pendente`);
    expect(pending.body.data.total).toBe(0);
    const reconciled = await request('financeiro', 'GET', `${LIST}?status=conciliada`);
    expect(reconciled.body.data.items[0]).toMatchObject({ id: line, status: 'conciliada', suggestions: [] });
    expect(reconciled.body.data.items[0].trail[0]).toMatchObject({ kind: 'baixa_existente', auto: false, by: actorId('financeiro'), undone: null,
      items: [{ line: 1, settlementId, transferId: null, documentId: null }] });
    expect(typeof reconciled.body.data.items[0].trail[0].at).toBe('string');
  });

  it('baixa nova da parcela em aberto pela sugestão (multa/juros/desconto opcionais valem 0)', async () => {
    const { request, accountA, addLine, openTitle } = await fixture();
    const installmentId = await openTitle({ direction: 'pagar', amountCents: 25_000, dueDate: '2027-04-14' });
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-14', amountCents: -25_000, description: 'PAGTO FORNECEDOR' });
    const list = await request('financeiro', 'GET', `${LIST}?status=pendente`);
    expect(list.body.data.items[0].suggestions[0]).toMatchObject({ kind: 'baixa_nova', installments: [{ installmentId, principalCents: 25_000 }] });
    const confirmed = await request('financeiro', 'POST', `${LIST}/confirm`, { transactionId: line, kind: 'baixa_nova', idempotencyKey: key(),
      installments: [{ installmentId, principalCents: 25_000 }] });
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data.reconciliation.kind).toBe('baixa_nova');
    expect(confirmed.body.data.reconciliation.items[0].settlementId).toEqual(expect.any(String));
  });

  it('soma diferente do valor da linha → 422 RECONCILIATION_AMOUNT_MISMATCH com a diferença', async () => {
    const { request, accountA, addLine, settledTitle } = await fixture();
    const settlementId = await settledTitle({ direction: 'receber', amountCents: 40_000, paidOn: '2027-04-12', bankAccountId: accountA.id });
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-12', amountCents: 40_827, description: 'PIX RECEBIDO' });
    const response = await request('financeiro', 'POST', `${LIST}/confirm`, { transactionId: line, kind: 'baixa_existente', settlementIds: [settlementId], idempotencyKey: key() });
    expect(response.status).toBe(422);
    expect(response.body.error).toMatchObject({ code: 'RECONCILIATION_AMOUNT_MISMATCH', details: { expectedCents: 40_827, informedCents: 40_000, differenceCents: 827 } });
  });

  it('criar título e conciliar; desfazer sem motivo ou com motivo curto → 422; com motivo → a linha volta a pendente e a trilha guarda quem e por quê', async () => {
    const { request, accountA, addLine, tarifas, auditStore } = await fixture();
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1590, description: 'TARIFA PACOTE 04/2027' });
    const created = await request('financeiro', 'POST', `${LIST}/create-title`, { transactionId: line, categoryId: tarifas.id, description: 'Tarifa do pacote',
      learnRule: true, idempotencyKey: key() });
    expect(created.status).toBe(201);
    const id = created.body.data.reconciliation.id as string;
    expect(created.body.data.reconciliation).toMatchObject({ kind: 'titulo_novo', bankTransactionId: line });

    const undoUrl = `/api/finance/reconciliations/${id}/undo`;
    const noReason = await request('financeiro', 'POST', undoUrl, {});
    expect(noReason.status).toBe(422);
    expect(noReason.body.error?.code).toBe('RECONCILIATION_UNDO_REASON_REQUIRED');
    expect((await request('financeiro', 'POST', undoUrl, { reason: 'abc' })).status).toBe(422);
    expect((await request('financeiro', 'POST', undoUrl, { reason: 'x'.repeat(501) })).status).toBe(422);

    const undone = await request('financeiro', 'POST', undoUrl, { reason: 'Tarifa estornada pelo banco' });
    expect(undone.status).toBe(200);
    expect(undone.body.data.reconciliation.undone).toMatchObject({ reason: 'Tarifa estornada pelo banco', undoneBy: actorId('financeiro') });
    expect((await request('financeiro', 'POST', undoUrl, { reason: 'de novo, por engano' })).body.error?.code).toBe('RECONCILIATION_ALREADY_UNDONE');

    const list = await request('financeiro', 'GET', `${LIST}?bankAccountId=${accountA.id}`);
    const [item] = list.body.data.items;
    expect(item.status).toBe('pendente');
    expect(item.trail[0]).toMatchObject({ id, kind: 'titulo_novo', undone: { reason: 'Tarifa estornada pelo banco', by: actorId('financeiro') } });
    // A regra aprendida volta a sugerir o título para a mesma linha.
    expect(item.suggestions[0]).toMatchObject({ kind: 'titulo_novo_por_regra' });
    const undoEvent = auditStore.rows.find((row) => row.action === 'reconciliation.undo');
    expect(undoEvent).toMatchObject({ actorId: actorId('financeiro'), summary: expect.stringContaining('Tarifa estornada pelo banco') });
  });

  it('transferência entre as duas contas e ignorar com motivo', async () => {
    const { request, accountA, accountB, addLine } = await fixture();
    const out = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-15', amountCents: -50_000, description: 'TED ENVIADA' });
    const into = addLine({ bankAccountId: accountB.id, postedOn: '2027-04-15', amountCents: 50_000, description: 'TED RECEBIDA' });
    const transfer = await request('financeiro', 'POST', `${LIST}/transfer`, { transactionId: out, counterpartTransactionId: into, idempotencyKey: key() });
    expect(transfer.status).toBe(201);
    expect(transfer.body.data.reconciliation.kind).toBe('transferencia');
    const reconciled = await request('financeiro', 'GET', `${LIST}?status=conciliada`);
    expect(reconciled.body.data.items.map((item: { id: string }) => item.id).sort()).toEqual([out, into].sort());

    const noise = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-16', amountCents: 1, description: 'TESTE DE CONTA' });
    expect((await request('financeiro', 'POST', `${LIST}/ignore`, { transactionId: noise })).status).toBe(400);
    const ignored = await request('financeiro', 'POST', `${LIST}/ignore`, { transactionId: noise, reason: 'Centavo de validação da conta' });
    expect(ignored.status).toBe(201);
    expect(ignored.body.data.reconciliation).toMatchObject({ kind: 'ignorada', note: 'Centavo de validação da conta' });
    expect((await request('financeiro', 'POST', `${LIST}/ignore`, { transactionId: noise, reason: 'de novo' })).body.error?.code).toBe('RECONCILIATION_ALREADY_RECONCILED');
  });

  it('lote: cada item volta com o seu resultado; o inválido não impede os outros', async () => {
    const { request, accountA, addLine, settledTitle } = await fixture();
    await settledTitle({ direction: 'receber', amountCents: 12_000, paidOn: '2027-04-12', bankAccountId: accountA.id });
    await settledTitle({ direction: 'receber', amountCents: 13_000, paidOn: '2027-04-12', bankAccountId: accountA.id });
    const first = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-12', amountCents: 12_000, description: 'PIX A' });
    const second = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-12', amountCents: 13_000, description: 'PIX B' });
    const orphan = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-12', amountCents: 77_777, description: 'SEM PAR' });
    const missing = randomUUID();
    const response = await request('financeiro', 'POST', `${LIST}/batch`, { items: [
      { transactionId: first, suggestionIndex: 0 },
      { transactionId: missing, suggestionIndex: 0 },
      { transactionId: orphan, suggestionIndex: 0 },
      { transactionId: second, suggestionIndex: 0 },
    ] });
    expect(response.status).toBe(200);
    expect(response.body.data.results).toEqual([
      { transactionId: first, ok: true },
      { transactionId: missing, ok: false, code: 'RECONCILIATION_TRANSACTION_NOT_FOUND' },
      { transactionId: orphan, ok: false, code: 'RECONCILIATION_SUGGESTION_NOT_FOUND' },
      { transactionId: second, ok: true },
    ]);
    expect(response.body.data).toMatchObject({ okCount: 2, failedCount: 2 });
    expect((await request('financeiro', 'POST', `${LIST}/batch`, { items: [] })).status).toBe(400);
  });

  it('paginação: pageSize até 100; filtro de período pela data do lançamento', async () => {
    const { request, accountA, addLine } = await fixture();
    for (let day = 1; day <= 5; day += 1) addLine({ bankAccountId: accountA.id, postedOn: `2027-04-0${day}`, amountCents: -(100 + day), description: `TARIFA ${day}` });
    const page = await request('financeiro', 'GET', `${LIST}?pageSize=2&page=2`);
    expect(page.body.data).toMatchObject({ total: 5, page: 2, pageSize: 2 });
    expect(page.body.data.items.map((item: { postedOn: string }) => item.postedOn)).toEqual(['2027-04-03', '2027-04-02']);
    const range = await request('financeiro', 'GET', `${LIST}?from=2027-04-02&to=2027-04-03`);
    expect(range.body.data.total).toBe(2);
    expect((await request('financeiro', 'GET', `${LIST}?pageSize=101`)).status).toBe(400);
    expect((await request('financeiro', 'GET', `${LIST}?from=2027-02-30`)).status).toBe(400);
  });

  it('auditoria fora do ar → 503 AUDIT_WRITE_FAILED', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('fora'); }, recordInTransaction: async () => { throw new Error('fora'); } };
    const { request, accountA, addLine } = await fixture({ audit: failing });
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: 1, description: 'TESTE' });
    const response = await request('financeiro', 'POST', `${LIST}/ignore`, { transactionId: line, reason: 'Centavo de teste' });
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
  });
});

describe('F3-D5: resumo da conta', () => {
  it('sem saldo do extrato: statementBalanceCents e differenceCents null; pendências somadas por sentido', async () => {
    const { request, accountA, addLine } = await fixture();
    addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1590, description: 'TARIFA' });
    addLine({ bankAccountId: accountA.id, postedOn: '2027-04-11', amountCents: 2_500, description: 'PIX' });
    const response = await request('financeiro', 'GET', `${SUMMARY}?bankAccountId=${accountA.id}`);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ bankAccountId: accountA.id, pendingCount: 2, pendingInCents: 2_500, pendingOutCents: 1_590,
      statementBalanceCents: null, statementBalanceOn: null, ledgerBalanceCents: 100_000, differenceCents: null });
    expect((await request('financeiro', 'GET', SUMMARY)).status).toBe(400);
    expect((await request('financeiro', 'GET', `${SUMMARY}?bankAccountId=${randomUUID()}`)).status).toBe(404);
  });

  it('extrato batendo com o razão → differenceCents = 0 (depois de conciliar a tarifa)', async () => {
    const { request, accountA, addLine, tarifas, backend } = await fixture();
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1_590, description: 'TARIFA PACOTE' });
    backend.putStatementBalance(scopeA, accountA.id, { cents: 98_410, on: '2027-04-10' });

    const before = await request('financeiro', 'GET', `${SUMMARY}?bankAccountId=${accountA.id}`);
    expect(before.body.data).toMatchObject({ pendingCount: 1, pendingOutCents: 1_590, statementBalanceCents: 98_410, statementBalanceOn: '2027-04-10',
      ledgerBalanceCents: 100_000, ledgerBalanceOn: '2027-04-10', differenceCents: -1_590 });

    expect((await request('financeiro', 'POST', `${LIST}/create-title`, { transactionId: line, categoryId: tarifas.id, description: 'Tarifa', idempotencyKey: key() })).status).toBe(201);
    const after = await request('financeiro', 'GET', `${SUMMARY}?bankAccountId=${accountA.id}`);
    expect(after.body.data).toMatchObject({ pendingCount: 0, pendingInCents: 0, pendingOutCents: 0, statementBalanceCents: 98_410, ledgerBalanceCents: 98_410, differenceCents: 0 });
  });

  it('o saldo do extrato é o MAIS RECENTE (importação ou saldo na linha do Open Finance)', async () => {
    const { request, accountA, backend } = await fixture();
    backend.putStatementBalance(scopeA, accountA.id, { cents: 90_000, on: '2027-04-05' });
    backend.putTransaction(scopeA, { id: randomUUID(), bankAccountId: accountA.id, postedOn: '2027-04-08', amountCents: 10_000, description: 'PIX',
      counterpartyName: null, counterpartyDocument: null, duplicateOf: null, status: 'ignorada' }, { balanceAfterCents: 100_000, source: 'open_finance' });
    const response = await request('financeiro', 'GET', `${SUMMARY}?bankAccountId=${accountA.id}`);
    expect(response.body.data).toMatchObject({ statementBalanceCents: 100_000, statementBalanceOn: '2027-04-08', ledgerBalanceCents: 100_000, differenceCents: 0 });
  });
});
