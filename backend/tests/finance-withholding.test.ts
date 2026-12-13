import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { validateSettlement } from '../api/src/finance/ledger/index.js';
import { defaultBankAccountId } from '../api/src/finance/setup/index.js';
import { FINANCE_SYSTEM_CATEGORIES, withholdingSettlementId } from '../api/src/finance/withholding/index.js';
import { API_ACTOR, fiscalFinanceFixture } from './helpers/fiscal-finance-fixture.js';

/*
 * F4-H4 (ADR-0006 §2.2/§2.4): o lado da F3 do contrato — a retenção na fonte vira BAIXA SEM CAIXA (fonte `retencao`, sem
 * conta) que quita principal da parcela e lança só competência em "Impostos retidos na fonte"; a devolução abate a parcela
 * aberta da venda (fonte `devolucao`) e o que sobra vira crédito do cliente (título a pagar, origem `nota_fiscal`).
 * Valores SINTETICOS (alíquotas de configuração de teste, não lei).
 */
const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code ?? String(error));

describe('F4-H4: retenção na fonte como baixa sem caixa (F3)', () => {
  it('retenção reduz o esperado do título e gera finance.withholding.recorded', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const { document, installments: [parcela] } = await fx.saleTitle(scope, { installments: [100_000] });
    const fiscalDocumentId = randomUUID();
    const iss = await fx.withholding.recordWithholding(undefined, scope, {
      fiscalDocumentId, installmentId: parcela!.id, kind: 'iss', amountCents: 5_000, factDate: '2026-12-20', fiscalEnvironment: 'producao',
    });
    expect(iss).toEqual({ settlementId: withholdingSettlementId(scope, fiscalDocumentId, parcela!.id, 'iss'), replayed: false });
    await fx.withholding.recordWithholding(undefined, scope, {
      fiscalDocumentId, installmentId: parcela!.id, kind: 'irrf', amountCents: 1_500, factDate: '2026-12-20', fiscalEnvironment: 'producao',
    });
    const after = await fx.installment(scope, parcela!.id);
    expect(after).toMatchObject({ paidCents: 6_500, openCents: 93_500, status: 'parcial' });

    const withheld = (await fx.entries(scope, document.id)).filter((row) => row.sourceKind === 'retencao');
    expect(withheld.map((row) => [row.basis, row.amountCents, row.bankAccountId])).toEqual([['competencia', -5_000, null], ['competencia', -1_500, null]]);
    const category = await fx.setup.categoryBySystemKey(undefined, scope, FINANCE_SYSTEM_CATEGORIES.withholding.key);
    expect(category).toMatchObject({ name: 'Impostos retidos na fonte', kind: 'despesa', dreGroup: 'deducoes' });
    expect(withheld.every((row) => row.categoryId === category.id)).toBe(true);

    const recorded = fx.events.all(scope).filter((event) => event.type === 'finance.withholding.recorded');
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toMatchObject({ direction: 'receber', totalCents: -5_000, refs: { fiscalDocumentId, taxKind: 'iss', documentId: document.id, fiscalEnvironment: 'producao' } });
    expect(recorded[0]!.lines).toEqual([expect.objectContaining({ role: 'retencao', taxKind: 'iss', basis: 'competencia', bankAccountId: null, amountCents: -5_000 })]);
  });

  it('repetir recordWithholding devolve replayed e grava um evento só', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const { installments: [parcela] } = await fx.saleTitle(scope, { installments: [100_000] });
    const input = { fiscalDocumentId: randomUUID(), installmentId: parcela!.id, kind: 'iss' as const, amountCents: 5_000, factDate: '2026-12-20', fiscalEnvironment: 'producao' as const };
    await fx.withholding.recordWithholding(undefined, scope, input);
    const again = await fx.withholding.recordWithholding(undefined, scope, input);
    expect(again.replayed).toBe(true);
    expect((await fx.installment(scope, parcela!.id)).paidCents).toBe(5_000);
    expect(fx.events.all(scope).filter((event) => event.type === 'finance.withholding.recorded')).toHaveLength(1);
    expect(await codeOf(fx.withholding.recordWithholding(undefined, scope, { ...input, amountCents: 4_000 }))).toBe('FINANCE_WITHHOLDING_CONFLICT');
  });

  it('retenção maior que o aberto → FINANCE_WITHHOLDING_EXCEEDS_OPEN e nada é gravado', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const { installments: [parcela] } = await fx.saleTitle(scope, { installments: [10_000] });
    await fx.settle(scope, parcela!.id, { principalCents: 9_000 });
    const fiscalDocumentId = randomUUID();
    const base = { fiscalDocumentId, installmentId: parcela!.id, factDate: '2026-12-20', fiscalEnvironment: 'producao' as const };
    expect(await codeOf(fx.withholding.recordWithholdings(undefined, scope, [{ ...base, kind: 'iss', amountCents: 600 }, { ...base, kind: 'irrf', amountCents: 500 }])))
      .toBe('FINANCE_WITHHOLDING_EXCEEDS_OPEN');
    expect((await fx.installment(scope, parcela!.id)).paidCents).toBe(9_000);
    expect(fx.events.all(scope).filter((event) => event.type === 'finance.withholding.recorded')).toHaveLength(0);
  });

  it('retenção não mexe no saldo da conta nem no fluxo de caixa realizado', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const { document, installments: [parcela] } = await fx.saleTitle(scope, { installments: [100_000] });
    const before = await fx.probe.cashSummary(undefined, scope, defaultBankAccountId(scope));
    await fx.withholding.recordWithholding(undefined, scope, {
      fiscalDocumentId: randomUUID(), installmentId: parcela!.id, kind: 'iss', amountCents: 5_000, factDate: '2026-12-20', fiscalEnvironment: 'producao',
    });
    expect(await fx.probe.cashSummary(undefined, scope, defaultBankAccountId(scope))).toEqual(before);
    expect((await fx.entries(scope, document.id)).filter((row) => row.basis === 'caixa')).toEqual([]);
    // Pago o líquido, competência e caixa fecham no mesmo valor (bruto − retido).
    await fx.settle(scope, parcela!.id, { principalCents: 95_000 });
    const all = await fx.entries(scope, document.id);
    const sum = (basis: 'competencia' | 'caixa') => all.filter((row) => row.basis === basis).reduce((total, row) => total + row.amountCents, 0);
    expect(sum('competencia')).toBe(95_000);
    expect(sum('caixa')).toBe(95_000);
  });

  it('cancelar a nota reverte a retenção (estorno espelhado e finance.withholding.reversed)', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const { document, installments: [parcela] } = await fx.saleTitle(scope, { installments: [100_000] });
    const fiscalDocumentId = randomUUID();
    await fx.withholding.recordWithholding(undefined, scope, {
      fiscalDocumentId, installmentId: parcela!.id, kind: 'iss', amountCents: 5_000, factDate: '2026-12-20', fiscalEnvironment: 'producao',
    });
    expect(await fx.withholding.reverseWithholding(undefined, scope, { fiscalDocumentId, reason: 'Nota cancelada SINTETICO' })).toEqual({ reversed: 1 });
    expect(await fx.withholding.reverseWithholding(undefined, scope, { fiscalDocumentId, reason: 'Nota cancelada SINTETICO' })).toEqual({ reversed: 0 });
    expect(await fx.installment(scope, parcela!.id)).toMatchObject({ paidCents: 0, openCents: 100_000, status: 'aberta' });
    const competence = (await fx.entries(scope, document.id)).filter((row) => row.sourceKind.endsWith('retencao')).reduce((total, row) => total + row.amountCents, 0);
    expect(competence).toBe(0);
    const [recorded] = fx.events.all(scope).filter((event) => event.type === 'finance.withholding.recorded');
    const reversed = fx.events.all(scope).filter((event) => event.type === 'finance.withholding.reversed');
    expect(reversed).toHaveLength(1);
    expect(reversed[0]).toMatchObject({ reversalOf: recorded!.id, totalCents: 5_000, refs: { taxKind: 'iss', fiscalDocumentId } });
  });

  it('openInstallments lista só as parcelas abertas com o aberto', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const { document, installments } = await fx.saleTitle(scope, { installments: [33_334, 33_333, 33_333] });
    await fx.settle(scope, installments[0]!.id, { principalCents: 33_334 });
    expect(await fx.withholding.openInstallments(undefined, scope, { financeDocumentId: document.id }))
      .toEqual([{ installmentId: installments[1]!.id, openCents: 33_333, dueDate: '2027-02-10' }, { installmentId: installments[2]!.id, openCents: 33_333, dueDate: '2027-03-10' }]);
  });

  it('baixa sem caixa não tem conta nem encargos; baixa manual não usa a fonte da retenção', async () => {
    const base = { id: randomUUID(), installmentId: randomUUID(), kind: 'baixa' as const, reversalOf: null, paidOn: '2026-12-20', principalCents: 100, fineCents: 0,
      interestCents: 0, discountCents: 0, totalCents: 100, method: 'outro' as const, sourceRef: null, idempotencyKey: null, reason: null, createdBy: 'teste' };
    expect(() => validateSettlement({ ...base, source: 'retencao', bankAccountId: randomUUID() })).toThrow(/não tem conta bancária/u);
    expect(() => validateSettlement({ ...base, source: 'manual', bankAccountId: null })).toThrow(/Conta/u);
    expect(() => validateSettlement({ ...base, source: 'retencao', bankAccountId: null })).not.toThrow();

    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const { installments: [parcela] } = await fx.saleTitle(scope, { installments: [10_000] });
    expect(await codeOf(fx.ledger.settle(undefined, API_ACTOR, scope, {
      installmentId: parcela!.id, paidOn: '2026-12-20', bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents: 100, source: 'retencao', idempotencyKey: 'baixa-SINTETICO-1',
    }))).toBe('FINANCE_INPUT_INVALID');
  });

  it('origens do fiscal (nota_fiscal, nota_recebida) só nascem pelo fiscal', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    for (const origin of ['nota_fiscal', 'nota_recebida'] as const) {
      expect(await codeOf(fx.ledger.createDocument(undefined, API_ACTOR, scope, {
        direction: 'pagar', description: 'SINTETICO', competenceDate: '2026-12-20', origin, ownerId: 'pessoa', allocations: [{ categoryId: randomUUID(), amountCents: 100 }],
        installments: [{ dueDate: '2026-12-30', amountCents: 100 }], idempotencyKey: `origem-${origin}-SINTETICO`,
      }))).toBe('FINANCE_ORIGIN_RESERVED');
    }
  });
});

describe('F4-H4: devolução no financeiro (F3, proposta R-F4-03)', () => {
  it('devolução com parcela aberta abate; sem parcela vira crédito', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const partyId = randomUUID();
    fx.parties.add(scope, { id: partyId, kind: 'pj', documentKind: 'cnpj' });
    // Aberta: abate.
    const original = randomUUID();
    const open = await fx.saleTitle(scope, { installments: [50_000, 50_000], partyId });
    fx.linkTitles(scope, original, [open.document.id]);
    const devolucao = randomUUID();
    expect(await fx.returns.recordReturn(undefined, scope, { fiscalDocumentId: devolucao, originalDocumentId: original, amountCents: 20_000, factDate: '2026-12-20' }))
      .toEqual({ outcome: 'abatimento', replayed: false });
    const [first, second] = await Promise.all(open.installments.map((row) => fx.installment(scope, row.id)));
    expect(first!.paidCents + second!.paidCents).toBe(20_000);
    expect([first!.paidCents, second!.paidCents]).toEqual([10_000, 10_000]);
    const deduction = (await fx.entries(scope, open.document.id)).filter((row) => row.sourceKind === 'devolucao');
    expect(deduction.reduce((total, row) => total + row.amountCents, 0)).toBe(-20_000);
    expect(deduction.every((row) => row.basis === 'competencia' && row.bankAccountId === null)).toBe(true);

    // Paga: vira crédito do cliente (título a pagar, origem nota_fiscal).
    const paidOriginal = randomUUID();
    const paid = await fx.saleTitle(scope, { installments: [30_000], partyId });
    await fx.settle(scope, paid.installments[0]!.id, { principalCents: 30_000 });
    fx.linkTitles(scope, paidOriginal, [paid.document.id]);
    const credit = randomUUID();
    expect(await fx.returns.recordReturn(undefined, scope, { fiscalDocumentId: credit, originalDocumentId: paidOriginal, amountCents: 30_000, factDate: '2026-12-21' }))
      .toEqual({ outcome: 'credito_cliente', replayed: false });
    const titles = await fx.ledgerRepository.listTitles(undefined, scope, { direction: 'pagar', origin: 'nota_fiscal' }, { costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titles.items).toHaveLength(1);
    expect(titles.items[0]).toMatchObject({ partyId, amountCents: 30_000, openCents: 30_000, originRef: credit, dueDate: '2026-12-21' });
  });

  it('devolução maior que o aberto é mista: abate o aberto e o resto vira crédito', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const original = randomUUID();
    const sale = await fx.saleTitle(scope, { installments: [10_000] });
    fx.linkTitles(scope, original, [sale.document.id]);
    expect(await fx.returns.recordReturn(undefined, scope, { fiscalDocumentId: randomUUID(), originalDocumentId: original, amountCents: 15_000, factDate: '2026-12-20' }))
      .toEqual({ outcome: 'misto', replayed: false });
    expect((await fx.installment(scope, sale.installments[0]!.id)).status).toBe('paga');
    const titles = await fx.ledgerRepository.listTitles(undefined, scope, { direction: 'pagar', origin: 'nota_fiscal' }, { costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titles.items.map((row) => row.amountCents)).toEqual([5_000]);
  });

  it('crédito de devolução não mexe no saldo da conta; repetir não lança de novo', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const before = await fx.probe.cashSummary(undefined, scope, defaultBankAccountId(scope));
    const input = { fiscalDocumentId: randomUUID(), originalDocumentId: randomUUID(), amountCents: 7_000, factDate: '2026-12-20' };
    expect(await fx.returns.recordReturn(undefined, scope, input)).toEqual({ outcome: 'credito_cliente', replayed: false });
    expect(await fx.returns.recordReturn(undefined, scope, input)).toEqual({ outcome: 'credito_cliente', replayed: true });
    expect(await fx.probe.cashSummary(undefined, scope, defaultBankAccountId(scope))).toEqual(before);
    const titles = await fx.ledgerRepository.listTitles(undefined, scope, { direction: 'pagar', origin: 'nota_fiscal' }, { costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titles.items).toHaveLength(1);
  });
});
