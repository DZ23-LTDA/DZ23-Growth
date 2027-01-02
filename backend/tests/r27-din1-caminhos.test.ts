import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ledgerCardFinance } from '../api/src/card-reconciliation/card-finance.js';
import { LedgerCommissionPayables } from '../api/src/commissions/ledger-commission-payables.adapter.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryPosFinanceStore, PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { startPartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { COMPANY_CNPJ, ddaWorld } from './helpers/dda-fixtures.js';
import { buildWebhookHarness, goodHeaders, webhookBody } from './helpers/payment-webhooks-fixtures.js';

import type { PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * R27 DIN-1: os caminhos que gravam no financeiro sem passar pela tela dele (caixa da loja, cartão, comissão, aviso de cobrança e DDA), com o
 * mês do fato já fechado. Em todos: o mês fechado não muda, o valor entra no mês aberto, há uma pendência por fato e desfazer a encerra.
 */
const NOV = '2026-11-30';
const sums = (ledger: InMemoryFinanceLedgerRepository, scope: FinanceScope, basis: 'caixa' | 'competencia') => ledger.listEntries('tx', scope, {}).then((rows) => {
  const months: Record<string, number> = {};
  for (const row of rows.filter((entry) => entry.basis === basis)) months[row.entryDate.slice(0, 7)] = (months[row.entryDate.slice(0, 7)] ?? 0) + row.amountCents;
  return months;
});
const open = (ledger: InMemoryFinanceLedgerRepository, scope: FinanceScope) => ledger.lateFacts(scope).filter((fact) => fact.status === 'aberta')
  .map((fact) => [fact.subjectKind, fact.amountCents, fact.factDate, fact.postedOn]).sort();

describe('R27 DIN-1: caixa da loja, cartão e comissão com o mês fechado', () => {
  let day: string;
  const now = () => new Date(`${day}T15:00:00.000Z`);
  let setup: InMemoryFinanceSetupRepository;
  let ledger: InMemoryFinanceLedgerRepository;
  let service: FinanceLedgerService<unknown>;
  let scope: FinanceScope;
  beforeEach(async () => {
    day = '2026-11-28';
    setup = new InMemoryFinanceSetupRepository({ now });
    ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, now, audit: async () => undefined }));
    scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await setup.provisionDefaults(scope);
  });
  const provision = (_tx: unknown, target: FinanceScope) => setup.provisionDefaults(target);

  it('venda do caixa de novembro cancelada em dezembro: novembro fica com a venda e dezembro recebe a volta, no caixa e na competência', async () => {
    const pos = new PosFinanceLedgerService<unknown>({ ledger: service, repository: ledger, setup, store: new InMemoryPosFinanceStore(), provision, now });
    const saleId = randomUUID();
    const sale = { db: 'tx', ...scope, saleId, effectKey: `venda:${saleId}`, payments: [{ method: 'dinheiro' as const, amount: 50.01 }, { method: 'fiado' as const, amount: 30 }], total: 80.01, actorId: 'operadora' };
    await pos.recordSale(sale);
    ledger.setClosedThrough(scope, NOV);
    day = '2026-12-03';
    const back = { ...sale, effectKey: `volta:${saleId}`, originalEffectKey: sale.effectKey, reason: 'Cliente desistiu' };
    await pos.reverseSale(back);
    await pos.reverseSale(back);
    expect(await sums(ledger, scope, 'caixa')).toEqual({ '2026-11': 5_001, '2026-12': -5_001 });
    expect(await sums(ledger, scope, 'competencia')).toEqual({ '2026-11': 8_001, '2026-12': -8_001 });
    expect(open(ledger, scope)).toEqual([]);
  });

  it('repasse do cartão de novembro conciliado em dezembro: taxa e transferência entram em dezembro, uma pendência para cada; desfazer encerra as duas', async () => {
    const card = ledgerCardFinance<unknown>({ ledger: service, ledgerRepository: ledger, setup, provision } as never);
    const bank = await setup.saveBankAccount(null, scope, { name: 'Banco', kind: 'corrente', openingDate: '2026-01-01' }, 'dono');
    const cardAccountId = await card.cardAccountId('tx', scope);
    ledger.setClosedThrough(scope, NOV);
    day = '2026-12-03';
    const matchId = randomUUID();
    const effects = await card.apply('tx', scope, { matchId, description: 'Cartão SINTETICO', paidOn: '2026-11-29', expenseCents: 199, netCents: 9_802, cardAccountId, bankAccountId: bank.id, actorId: 'gestora' });
    expect(open(ledger, scope)).toEqual([['titulo', 199, '2026-11-29', '2026-12-03'], ['transferencia', 9_802, '2026-11-29', '2026-12-03']]);
    expect(await sums(ledger, scope, 'competencia')).toEqual({ '2026-12': -199 });
    await card.reverse('tx', scope, { ...effects, matchId, reason: 'Errado', actorId: 'gestora' });
    expect(open(ledger, scope)).toEqual([]);
    expect(await sums(ledger, scope, 'caixa')).toEqual({ '2026-12': 0 });
  });

  it('comissão de novembro paga em dezembro: entra em dezembro com pendência; cancelar o pagamento encerra', async () => {
    const payables = new LedgerCommissionPayables<unknown>({ ledger: service, repository: ledger, setup, provision });
    ledger.setClosedThrough(scope, NOV);
    day = '2026-12-03';
    const { recordId } = await payables.createForPayout('tx', scope, { payoutId: randomUUID(), salespersonId: randomUUID(), salespersonName: 'Vendedora SINTETICO', periodFrom: '2026-11-01', periodTo: '2026-11-30',
      dueDate: '2026-12-10', totalCents: 12_345, ownerId: 'vendedora', actorId: 'gestora' });
    expect(open(ledger, scope)).toEqual([['titulo', 12_345, '2026-11-30', '2026-12-03']]);
    expect(await sums(ledger, scope, 'competencia')).toEqual({ '2026-12': -12_345 });
    await payables.cancel('tx', scope, recordId, { reason: 'Errado', actorId: 'gestora' });
    expect(open(ledger, scope)).toEqual([]);
    expect(await sums(ledger, scope, 'competencia')).toEqual({ '2026-12': 0 });
  });
});

describe('R27 DIN-1: aviso de cobrança e DDA com o mês fechado', () => {
  let simulator: PartnerSimulator;
  beforeAll(async () => { simulator = await startPartnerSimulator(); });
  afterAll(async () => { await simulator.close(); });

  it('aviso de pagamento de novembro que chega em dezembro: uma baixa em dezembro, com a tarifa; repetir o aviso não muda nada', async () => {
    const h = await buildWebhookHarness();
    const scope = h.scopes.a;
    const [installmentId] = await h.receivable(scope, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(scope, installmentId!);
    h.ledgerRepository.setClosedThrough(scope, NOV);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 40_000, netCents: 39_801, paidAt: '2026-11-29T14:00:00.000Z' });
    const body = webhookBody([{ eventId: 'evt_din1', type: 'charge.paid', providerChargeId: charge.providerChargeId, paidCents: 40_000, paidAt: '2026-11-29T14:00:00.000Z' }], { payment: { id: charge.providerChargeId } });
    expect((await h.service.handle('parceiro', body, goodHeaders)).status).toBe('processado');
    const facts = open(h.ledgerRepository, scope);
    expect(facts).toEqual([['baixa', 40_000, '2026-11-29', '2026-12-03'], ['titulo', 199, '2026-11-29', '2026-12-03']]);
    expect(await sums(h.ledgerRepository, scope, 'caixa')).toEqual({ '2026-12': 39_801 });
    expect((await h.service.handle('parceiro', body, goodHeaders)).status).toBe('duplicado');
    expect(open(h.ledgerRepository, scope)).toEqual(facts);
    expect(await h.settlements(scope, installmentId!)).toHaveLength(1);
  });

  it('boleto do DDA com competência de mês fechado: a pessoa que escolhe a data recebe a recusa; sem escolher, entra no mês aberto com pendência', async () => {
    const world = await ddaWorld({ simulator });
    const [boleto] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await world.service.sync(world.context());
    const item = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((row) => row.providerBoletoId === boleto!.providerBoletoId)!;
    world.ledger.setClosedThrough(world.scope, NOV);
    const base = { categoryId: world.category, costCenterId: world.centerA };
    await expect(world.service.launch(world.context(), item.id, { ...base, competenceDate: '2026-11-20' })).rejects.toMatchObject({ code: 'FINANCE_PERIOD_CLOSED' });
    expect(await world.payablesCount()).toBe(0);
    const launched = await world.service.launch(world.context(), item.id, base);
    const expected = item.dueDate <= NOV ? [['titulo', item.amountCents, item.dueDate, '2026-12-03']] : [];
    expect(open(world.ledger, world.scope)).toEqual(expected);
    const [entry] = (await world.ledger.listEntries('tx', world.scope, {})).filter((row) => row.basis === 'competencia');
    expect([launched.replayed, entry!.entryDate > NOV]).toEqual([false, true]);
  });
});