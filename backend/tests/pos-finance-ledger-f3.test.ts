import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryPosFinanceStore, PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';

import type { PosSalePayment } from '../api/src/pos/pos.types.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-C2: a venda do PDV lança no razão (um título `origin: 'pdv'` por forma de pagamento). Dinheiro,
 * Pix e cartão nascem PAGOS (baixa `source: 'pdv'` no dia) na conta do caixa: `pos_cash_account_id`
 * para dinheiro, `pos_card_account_id` para o resto; sem configuração, a conta padrão da empresa.
 * Fiado e crediário ficam em aberto. A chave de efeito do PDV continua a idempotência; o estorno do
 * PDV estorna as baixas e cancela as parcelas (o caixa da venda volta a zero).
 */
describe('F3-C2: PosFinanceLedgerService no razão (memória)', () => {
  const now = () => new Date('2027-03-12T15:00:00Z');
  const today = '2027-03-12';
  const tx = 'tx-memoria';
  let setup: InMemoryFinanceSetupRepository;
  let ledger: InMemoryFinanceLedgerRepository;
  let store: InMemoryPosFinanceStore;
  let parties: InMemoryFinancePartyReader;
  let pos: PosFinanceLedgerService<unknown>;
  let scope: FinanceScope;
  let actions: string[];

  beforeEach(async () => {
    setup = new InMemoryFinanceSetupRepository({ now });
    ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    parties = new InMemoryFinancePartyReader();
    store = new InMemoryPosFinanceStore();
    actions = [];
    const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({
      ledger, setup, parties, now,
      audit: async (event) => {
        actions.push(event.action);
      },
    }));
    pos = new PosFinanceLedgerService({ ledger: service, repository: ledger, setup, store, provision: (_tx, target) => setup.provisionDefaults(target), now });
    scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await setup.provisionDefaults(scope);
  });

  const defaultAccount = async () => (await setup.listBankAccounts(tx, scope)).find((account) => account.isDefault)!.id;

  function sale(payments: PosSalePayment[], over: { saleId?: string; effectKey?: string; clientId?: string } = {}) {
    const saleId = over.saleId ?? randomUUID();
    return {
      db: tx, ...scope, saleId, effectKey: over.effectKey ?? `pos-sale-effect:${scope.tenantId}:${scope.companyId}:legacy:${saleId}:finance`,
      payments, total: payments.reduce((sum, payment) => sum + payment.amount, 0), actorId: 'operadora-1',
      ...(over.clientId ? { clientId: over.clientId } : {}),
    };
  }

  async function cashOf(accountId: string): Promise<number> {
    const entries = await ledger.listEntries(tx, scope, {});
    return entries.filter((row) => row.basis === 'caixa' && row.bankAccountId === accountId).reduce((sum, row) => sum + row.amountCents, 0);
  }

  async function pdvTitles() {
    return (await ledger.listTitles(tx, scope, { origin: 'pdv' }, { costCenterIds: 'all', bankAccountIds: 'all' })).items;
  }

  it('dinheiro 50,00 + fiado 30,00: baixa de 5000 no caixa e título aberto de 3000; vínculo do PDV com a parcela', async () => {
    const input = sale([{ method: 'dinheiro', amount: 50 }, { method: 'fiado', amount: 30 }]);
    await pos.recordSale(input);

    const titles = await pdvTitles();
    expect(titles).toHaveLength(2);
    const cash = titles.find((row) => row.originRef === `${input.saleId}:0`)!;
    const credit = titles.find((row) => row.originRef === `${input.saleId}:1`)!;
    expect(cash).toMatchObject({ direction: 'receber', amountCents: 5000, paidCents: 5000, status: 'paga', paymentMethod: 'dinheiro', ownerId: 'operadora-1', dueDate: today });
    expect(credit).toMatchObject({ direction: 'receber', amountCents: 3000, paidCents: 0, status: 'aberta', paymentMethod: 'credito_loja', dueDate: today });
    expect(cash.description).toContain(`Venda PDV ${input.saleId.slice(0, 8)}`);

    const caixa = await defaultAccount();
    expect(await cashOf(caixa)).toBe(5000);
    const aggregate = (await ledger.findDocument(tx, scope, cash.documentId))!;
    expect(aggregate.settlements).toEqual([expect.objectContaining({ kind: 'baixa', source: 'pdv', sourceRef: `${input.saleId}:0`, paidOn: today, bankAccountId: caixa,
      method: 'dinheiro', principalCents: 5000, totalCents: 5000 })]);
    const vendas = await setup.categoryBySystemKey(tx, scope, 'vendas_produtos');
    expect(aggregate.allocations).toEqual([expect.objectContaining({ categoryId: vendas.id, amountCents: 5000 })]);
    expect(aggregate.document).toMatchObject({ origin: 'pdv', competenceDate: today, createdBy: 'operadora-1' });

    expect(store.entries(scope).map(({ movementType, paymentIndex, paymentMethod, amount, status, finInstallmentId, workspaceRecordId }) => ({
      movementType, paymentIndex, paymentMethod, amount, status, finInstallmentId, workspaceRecordId,
    }))).toEqual([
      { movementType: 'pos_sale', paymentIndex: 0, paymentMethod: 'dinheiro', amount: 50, status: 'paid', finInstallmentId: cash.installmentId, workspaceRecordId: null },
      { movementType: 'pos_sale', paymentIndex: 1, paymentMethod: 'fiado', amount: 30, status: 'receivable', finInstallmentId: credit.installmentId, workspaceRecordId: null },
    ]);
    expect(actions).toEqual(expect.arrayContaining(['finance.document.create', 'finance.settlement.create']));
  });

  it('contas do PDV configuradas: dinheiro no caixa do PDV, Pix e cartão na conta de cartões; vale, voucher e link também nascem pagos', async () => {
    const caixaPdv = await setup.saveBankAccount(tx, scope, { name: 'Gaveta do PDV', kind: 'caixa', openingDate: '2027-01-01' }, 'dono');
    const cartoes = await setup.saveBankAccount(tx, scope, { name: 'Adquirente', kind: 'corrente', openingDate: '2027-01-01' }, 'dono');
    await setup.saveSettings(tx, scope, { posCashAccountId: caixaPdv.id, posCardAccountId: cartoes.id }, 'dono');

    await pos.recordSale(sale([
      { method: 'dinheiro', amount: 10 }, { method: 'pix', amount: 20 }, { method: 'credito', amount: 30, installments: 3 }, { method: 'debito', amount: 5.5 },
    ]));
    expect(await cashOf(caixaPdv.id)).toBe(1000);
    expect(await cashOf(cartoes.id)).toBe(2000 + 3000 + 550);
    expect(await cashOf(await defaultAccount())).toBe(0);
    const methods = (await pdvTitles()).map((row) => [row.paymentMethod, row.status]).sort();
    expect(methods).toEqual([['cartao_credito', 'paga'], ['cartao_debito', 'paga'], ['dinheiro', 'paga'], ['pix', 'paga']]);
  });

  it('só a conta de dinheiro configurada: Pix vai para a conta padrão', async () => {
    const caixaPdv = await setup.saveBankAccount(tx, scope, { name: 'Gaveta do PDV', kind: 'caixa', openingDate: '2027-01-01' }, 'dono');
    await setup.saveSettings(tx, scope, { posCashAccountId: caixaPdv.id }, 'dono');
    await pos.recordSale(sale([{ method: 'pix', amount: 12.34 }, { method: 'dinheiro', amount: 1 }]));
    expect(await cashOf(await defaultAccount())).toBe(1234);
    expect(await cashOf(caixaPdv.id)).toBe(100);
  });

  it('mesma chave de efeito duas vezes → nada novo', async () => {
    const input = sale([{ method: 'pix', amount: 40 }, { method: 'crediario', amount: 60, installments: 2 }]);
    await pos.recordSale(input);
    await pos.recordSale(input);
    expect(await pdvTitles()).toHaveLength(2);
    expect(store.entries(scope)).toHaveLength(2);
    expect(await cashOf(await defaultAccount())).toBe(4000);
  });

  it('pagamentos que não somam o total → 409 POS_FINANCE_ALLOCATION_MISMATCH e nada é lançado', async () => {
    const input = { ...sale([{ method: 'dinheiro', amount: 9.98 }]), total: 10 };
    await expect(pos.recordSale(input)).rejects.toMatchObject({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(await pdvTitles()).toHaveLength(0);
    expect(store.entries(scope)).toHaveLength(0);
  });

  it('cliente do cadastro de pessoas: título ligado à pessoa; sem cliente, "Consumidor final"; id que não é pessoa, sem vínculo', async () => {
    const partyId = randomUUID();
    parties.add(scope, { id: partyId, kind: 'pf', documentKind: 'cpf' });
    store.addParty(scope, partyId, 'Maria Cliente');
    const withParty = sale([{ method: 'fiado', amount: 25 }], { clientId: partyId });
    await pos.recordSale(withParty);
    const anonymous = sale([{ method: 'pix', amount: 5 }]);
    await pos.recordSale(anonymous);
    const unknown = sale([{ method: 'pix', amount: 7 }], { clientId: randomUUID() });
    await pos.recordSale(unknown);

    const titles = await pdvTitles();
    const fiado = titles.find((row) => row.originRef === `${withParty.saleId}:0`)!;
    expect(fiado.partyId).toBe(partyId);
    expect(fiado.description).toContain('Maria Cliente');
    // Pessoa física: multa padrão limitada a 2 % (CDC).
    expect((await ledger.findDocument(tx, scope, fiado.documentId))!.document.fineBp).toBeLessThanOrEqual(200);
    const semCliente = titles.find((row) => row.originRef === `${anonymous.saleId}:0`)!;
    expect(semCliente.partyId).toBeNull();
    expect(semCliente.description).toContain('Consumidor final');
    const naoLocalizado = titles.find((row) => row.originRef === `${unknown.saleId}:0`)!;
    expect(naoLocalizado.partyId).toBeNull();
    expect(naoLocalizado.description).toContain('Cliente não localizado');
  });

  it('estorno do PDV: estorna as baixas, cancela as parcelas e o caixa da venda volta a zero; repetir não faz nada', async () => {
    const input = sale([{ method: 'dinheiro', amount: 50 }, { method: 'fiado', amount: 30 }]);
    await pos.recordSale(input);
    const caixa = await defaultAccount();
    expect(await cashOf(caixa)).toBe(5000);

    const reversal = { ...input, effectKey: `${input.effectKey}_reversal`, originalEffectKey: input.effectKey, reason: 'cliente desistiu' };
    await pos.reverseSale(reversal);
    await pos.reverseSale(reversal);

    expect(await cashOf(caixa)).toBe(0);
    const titles = await pdvTitles();
    expect(titles.map((row) => row.status)).toEqual(['cancelada', 'cancelada']);
    const cashTitle = titles.find((row) => row.originRef === `${input.saleId}:0`)!;
    const aggregate = (await ledger.findDocument(tx, scope, cashTitle.documentId))!;
    expect(aggregate.document.status).toBe('cancelado');
    expect(aggregate.settlements.map((row) => row.kind).sort()).toEqual(['baixa', 'estorno']);
    expect(aggregate.settlements.find((row) => row.kind === 'estorno')!.reason).toBe('Venda do PDV cancelada: cliente desistiu');
    // Competência também volta a zero (cancelamento estorna a receita das parcelas).
    const competence = (await ledger.listEntries(tx, scope, {})).filter((row) => row.basis === 'competencia').reduce((sum, row) => sum + row.amountCents, 0);
    expect(competence).toBe(0);

    const entries = store.entries(scope);
    expect(entries.filter((row) => row.movementType === 'pos_sale').map((row) => row.status)).toEqual(['reversed', 'reversed']);
    expect(entries.filter((row) => row.movementType === 'pos_reversal').map(({ paymentIndex, amount, status, finInstallmentId }) => ({ paymentIndex, amount, status, finInstallmentId })))
      .toEqual([
        { paymentIndex: 0, amount: -50, status: 'reversed', finInstallmentId: cashTitle.installmentId },
        { paymentIndex: 1, amount: -30, status: 'reversed', finInstallmentId: titles.find((row) => row.originRef === `${input.saleId}:1`)!.installmentId },
      ]);
    expect(actions).toEqual(expect.arrayContaining(['finance.settlement.reverse', 'finance.installment.cancel']));
  });

  it('estorno também desfaz a baixa que o Financeiro deu depois no fiado', async () => {
    const input = sale([{ method: 'fiado', amount: 30 }]);
    await pos.recordSale(input);
    const [title] = await pdvTitles();
    const caixa = await defaultAccount();
    const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: async () => undefined }));
    await service.settle(tx, { actorId: 'financeiro', access: 'system', via: 'api' }, scope, { installmentId: title!.installmentId, paidOn: today, bankAccountId: caixa,
      method: 'pix', principalCents: 1000, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `parcial-${randomUUID()}` });
    expect(await cashOf(caixa)).toBe(1000);

    await pos.reverseSale({ ...input, effectKey: `${input.effectKey}_reversal`, originalEffectKey: input.effectKey, reason: 'devolução' });
    expect(await cashOf(caixa)).toBe(0);
    expect((await pdvTitles())[0]!.status).toBe('cancelada');
  });

  it('F3-C3: venda anterior à C2 sem parcela (título antigo que não migrou): o estorno registra a volta e não mexe no título antigo', async () => {
    const saleId = randomUUID();
    const effectKey = `pos-sale-effect:${scope.tenantId}:${scope.companyId}:legacy:${saleId}:finance`;
    const recordId = randomUUID();
    store.addLegacyEntry(scope, { saleId, effectKey, paymentIndex: 0, paymentMethod: 'pix', amount: 20, status: 'paid', workspaceRecordId: recordId });

    await pos.reverseSale({ db: tx, ...scope, saleId, effectKey: `${effectKey}_reversal`, originalEffectKey: effectKey, payments: [{ method: 'pix', amount: 20 }], total: 20,
      actorId: 'operadora-1', reason: 'antiga' });
    // O adaptador antigo saiu: nenhum caminho grava em workspace_records.
    expect('cancelLegacyRecord' in store).toBe(false);
    expect(store.entries(scope).map((row) => [row.movementType, row.status])).toEqual([['pos_sale', 'reversed'], ['pos_reversal', 'reversed']]);
    expect(await pdvTitles()).toHaveLength(0);
  });

  it('empresa sem os padrões do financeiro: cria os padrões (conta Caixa e categorias) e lança', async () => {
    scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await pos.recordSale(sale([{ method: 'dinheiro', amount: 3 }]));
    expect(await cashOf(await defaultAccount())).toBe(300);
  });
});
