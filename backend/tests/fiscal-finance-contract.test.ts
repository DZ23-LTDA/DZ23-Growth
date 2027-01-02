import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { returnFinanceEffects } from '../api/src/fiscal/events/returns/index.js';
import {
  InMemorySettlementLinkStore,
  SettlementLinkConsumer,
  SettlementLinkService,
  withSettlementEffects,
} from '../api/src/fiscal/settlement/index.js';
import { FINANCIAL_EFFECT_ENVIRONMENTS, generatesFinancialEffect } from '../api/src/fiscal/issuance/financial-effects.js';
import { noReturnRequests } from './helpers/fiscal-return-harness.js';
import { fiscalFinanceFixture } from './helpers/fiscal-finance-fixture.js';

import type { FiscalAccountingPort, FiscalDocumentFact } from '../api/src/accounting-events/index.js';
import type { FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F4-H4 (ADR-0006): o contrato F3↔F4 do lado do fiscal — na MESMA transação da autorização, cada tributo retido do snapshot
 * (C1) vira retenção no título da venda (repartida pelas parcelas abertas); no cancelamento, a retenção é estornada; o vínculo
 * nota × liquidação é recalculado a cada fato e pelo cursor `fiscal-liquidacao` do log contábil. O fiscal nunca escreve em
 * fin_* e o financeiro nunca calcula imposto. Valores SINTETICOS.
 */
const SALE_STAMP = '2026-12-20';
const noopRecorder: FiscalAccountingPort = {
  onDocumentAuthorized: async () => ({ recorded: true, eventId: null }),
  onDocumentCancelled: async () => ({ recorded: true, eventId: null }),
  onReceivedRegistered: async () => ({ recorded: false, eventId: null }),
};

function snapshot(taxes: Array<{ taxKind: string; amountCents: number; withheld: boolean }>) {
  return { items: [{ taxes: taxes.map((tax) => ({ ...tax, informative: false })) }] };
}

function harness() {
  const fx = fiscalFinanceFixture();
  const store = new InMemorySettlementLinkStore();
  const calculations = new Map<string, unknown>();
  const service = new SettlementLinkService({
    fiscal: store.fiscal, links: store.links, finance: fx.withholding,
    returns: { undoReturn: async () => ({ reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0 }) },
    stock: { undoReturn: async () => ({ undone: 0, pending: 0 }) },
    calculations: { get: async (_tx, _scope, id) => (calculations.has(id) ? { result: calculations.get(id) } : null) },
  });
  const accounting = withSettlementEffects(noopRecorder, service);

  async function note(scope: FinanceScope, input: { installments: number[]; taxes: Array<{ taxKind: string; amountCents: number; withheld: boolean }>;
    total?: number; environment?: FiscalDocumentFact['environment']; saleId?: string }) {
    const sale = await fx.saleTitle(scope, { installments: input.installments, ...(input.saleId ? { saleId: input.saleId } : {}) });
    const id = randomUUID();
    const calculationId = randomUUID();
    calculations.set(calculationId, snapshot(input.taxes));
    const total = input.total ?? input.installments.reduce((sum, value) => sum + value, 0);
    const fact: FiscalDocumentFact = {
      id, establishmentId: randomUUID(), environment: input.environment ?? 'producao', type: 'nfse', purpose: 'normal', origin: { kind: 'venda', id: sale.saleId },
      accessKey: null, factDate: SALE_STAMP, calculationId, totals: { documentCents: total }, referencedDocumentId: null,
    };
    store.addDocument(scope, { id, status: 'autorizada', totalCents: total, factDate: SALE_STAMP, environment: fact.environment, purpose: 'normal',
      calculationId, salesDocumentId: sale.saleId, posSaleId: null });
    return { fact, sale };
  }

  return { fx, store, service, accounting, note, calculations };
}

describe('F4-H4: contrato F3↔F4 na autorização e no cancelamento', () => {
  it('retenção reduz o esperado do título e gera finance.withholding.recorded', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact, sale } = await h.note(scope, { installments: [33_334, 33_333, 33_333], taxes: [
      { taxKind: 'iss', amountCents: 5_000, withheld: true }, { taxKind: 'irrf', amountCents: 1_500, withheld: true }, { taxKind: 'pis', amountCents: 650, withheld: false },
    ] });
    await h.accounting.onDocumentAuthorized(undefined, scope, fact, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    const paid = await Promise.all(sale.installments.map(async (row) => (await h.fx.installment(scope, row.id)).paidCents));
    // ISS 5.000 → 1.667/1.667/1.666; IRRF 1.500 → 500/500/500 (a parcela leva a soma das duas retenções).
    expect(paid).toEqual([2_167, 2_167, 2_166]);
    expect(h.fx.events.all(scope).filter((event) => event.type === 'finance.withholding.recorded')).toHaveLength(6);
    const [link] = await h.service.list(undefined, scope, fact.id);
    expect(link).toMatchObject({ fiscalDocumentId: fact.id, financeDocumentId: sale.document.id, grossCents: 100_000, expectedNetCents: 93_500, settledCents: 0,
      differenceCents: 93_500, state: 'pendente', withheld: { iss: 5_000, irrf: 1_500 }, splitStatus: 'pendente_norma' });
    // Repetir o fato (reconsulta) não retém de novo.
    await h.accounting.onDocumentAuthorized(undefined, scope, fact, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    expect(h.fx.events.all(scope).filter((event) => event.type === 'finance.withholding.recorded')).toHaveLength(6);
  });

  it('retenção maior que o aberto → FINANCE_WITHHOLDING_EXCEEDS_OPEN e nota em conferência', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact, sale } = await h.note(scope, { installments: [10_000], taxes: [{ taxKind: 'iss', amountCents: 2_000, withheld: true }] });
    await h.fx.settle(scope, sale.installments[0]!.id, { principalCents: 9_000 });
    const outcome = await h.service.onAuthorized(undefined, scope, fact);
    expect(outcome).toMatchObject({ withholding: 'pendente_conferencia', code: 'FINANCE_WITHHOLDING_EXCEEDS_OPEN' });
    expect((await h.fx.installment(scope, sale.installments[0]!.id)).paidCents).toBe(9_000);
    const [link] = await h.service.list(undefined, scope, fact.id);
    expect(link).toMatchObject({ state: 'divergente', reason: 'retencao_pendente' });
  });

  it('nota sem título fica com a retenção pendente de conferência, sem chamar o financeiro', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact } = await h.note(scope, { installments: [10_000], taxes: [{ taxKind: 'iss', amountCents: 500, withheld: true }] });
    h.store.addDocument(scope, { id: fact.id, status: 'autorizada', totalCents: 10_000, factDate: SALE_STAMP, environment: 'producao', purpose: 'normal',
      calculationId: fact.calculationId, salesDocumentId: null, posSaleId: null });
    expect(await h.service.onAuthorized(undefined, scope, { ...fact, origin: { kind: 'manual', id: 'manual-SINTETICO' } }))
      .toMatchObject({ withholding: 'pendente_conferencia', code: 'FISCAL_SETTLEMENT_NO_TITLE' });
    expect(h.fx.events.all(scope).filter((event) => event.type === 'finance.withholding.recorded')).toHaveLength(0);
    const [link] = await h.service.list(undefined, scope, fact.id);
    expect(link).toMatchObject({ financeDocumentId: null, state: 'divergente', reason: 'retencao_pendente' });
  });

  it('cancelar a nota reverte a retenção', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact, sale } = await h.note(scope, { installments: [100_000], taxes: [{ taxKind: 'iss', amountCents: 5_000, withheld: true }] });
    await h.accounting.onDocumentAuthorized(undefined, scope, fact, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    h.store.setStatus(scope, fact.id, 'cancelada');
    await h.accounting.onDocumentCancelled(undefined, scope, { ...fact, cancelledAt: '2026-12-21T12:00:00.000Z' }, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    expect((await h.fx.installment(scope, sale.installments[0]!.id)).paidCents).toBe(0);
    expect(h.fx.events.all(scope).filter((event) => event.type === 'finance.withholding.reversed')).toHaveLength(1);
  });

  it('a porta contábil recebe a data do título da venda, com ou sem retenção, para tudo sair no mesmo mês (R-DIN-06)', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const received: unknown[] = [];
    const accounting = withSettlementEffects({ ...noopRecorder, onDocumentCancelled: async (_tx, _scope, document) => { received.push(document.titleDates); return { recorded: true, eventId: null }; } }, h.service);
    for (const amountCents of [0, 5_000]) {
      const { fact } = await h.note(scope, { installments: [100_000], taxes: amountCents > 0 ? [{ taxKind: 'iss', amountCents, withheld: true }] : [] });
      await accounting.onDocumentAuthorized(undefined, scope, fact, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
      await accounting.onDocumentCancelled(undefined, scope, { ...fact, cancelledAt: '2026-12-21T12:00:00.000Z' }, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    }
    expect(received).toEqual([['2026-12-20'], ['2026-12-20']]);
  });

  it('cancelar a nota não cancela o título e deixa o vínculo divergente', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact, sale } = await h.note(scope, { installments: [100_000], taxes: [] });
    await h.accounting.onDocumentAuthorized(undefined, scope, fact, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    h.store.setStatus(scope, fact.id, 'cancelada');
    await h.accounting.onDocumentCancelled(undefined, scope, { ...fact, cancelledAt: '2026-12-21T12:00:00.000Z' }, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    const aggregate = await h.fx.ledgerRepository.findDocument(undefined, scope, sale.document.id);
    expect(aggregate!.document.status).toBe('ativo');
    const [link] = await h.service.list(undefined, scope, fact.id);
    expect(link).toMatchObject({ state: 'divergente', reason: 'nota_cancelada' });
  });

  it('nota de homologação não mexe no financeiro', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact, sale } = await h.note(scope, { installments: [100_000], environment: 'homologacao', taxes: [{ taxKind: 'iss', amountCents: 5_000, withheld: true }] });
    expect(await h.service.onAuthorized(undefined, scope, fact)).toMatchObject({ withholding: 'ignorada' });
    expect((await h.fx.installment(scope, sale.installments[0]!.id)).paidCents).toBe(0);
    expect(await h.service.list(undefined, scope, fact.id)).toEqual([]);
  });

  it('o cursor fiscal-liquidacao recalcula o vínculo a cada baixa e estorno da F3 (uma vez por evento)', async () => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact, sale } = await h.note(scope, { installments: [100_000], taxes: [{ taxKind: 'iss', amountCents: 5_000, withheld: true }] });
    await h.accounting.onDocumentAuthorized(undefined, scope, fact, { actorId: 'pessoa-SINTETICO', actorKind: 'pessoa' });
    const settled = await h.fx.settle(scope, sale.installments[0]!.id, { principalCents: 95_000, paidOn: '2027-01-10' });
    const consumer = new SettlementLinkConsumer({ backend: h.store.consumerBackend(h.fx.events), service: h.service });
    expect(await consumer.run(scope)).toMatchObject({ recomputed: 1 });
    expect((await h.service.list(undefined, scope, fact.id))[0]).toMatchObject({ state: 'conferido', differenceCents: 0, settledCents: 95_000, settledOn: '2027-01-10',
      lastSettlementId: settled.settlement.id });
    expect(await consumer.run(scope)).toMatchObject({ recomputed: 0 });
    await h.fx.ledger.reverseSettlement(undefined, { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' }, scope,
      { settlementId: settled.settlement.id, reason: 'Estorno SINTETICO', idempotencyKey: 'estorno-SINTETICO-1' });
    expect(await consumer.run(scope)).toMatchObject({ recomputed: 1 });
    expect((await h.service.list(undefined, scope, fact.id))[0]).toMatchObject({ state: 'pendente', differenceCents: 95_000 });
  });
});

describe('F4-H4: devolução avisa o financeiro', () => {
  it('devolução autorizada abate a parcela aberta da venda original pela FinanceReturnPort', async () => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const sale = await fx.saleTitle(scope, { installments: [40_000] });
    const original = randomUUID();
    fx.linkTitles(scope, original, [sale.document.id]);
    const effects = returnFinanceEffects(fx.returns, noReturnRequests);
    const devolucao = { id: randomUUID(), origin: { kind: 'devolucao', id: randomUUID() }, referencedDocumentId: original, environment: 'producao',
      totals: { documentCents: 10_000 }, factDate: '2026-12-22' } as unknown as FiscalDocumentV2;
    await effects.onReturnAuthorized(undefined, scope, devolucao);
    await effects.onReturnAuthorized(undefined, scope, devolucao);
    expect((await fx.installment(scope, sale.installments[0]!.id)).paidCents).toBe(10_000);
    await effects.onReturnAuthorized(undefined, scope, { ...devolucao, id: randomUUID(), environment: 'homologacao' } as FiscalDocumentV2);
    expect((await fx.installment(scope, sale.installments[0]!.id)).paidCents).toBe(10_000);
  });
});

describe('FIX-O8 item 3 (ruling R-F4-18): ambiente e efeito financeiro', () => {
  it('a regra única: homologação nunca gera efeito financeiro; simulação e produção geram; ambiente desconhecido não gera', () => {
    expect(FINANCIAL_EFFECT_ENVIRONMENTS).toEqual(['producao', 'simulacao']);
    expect(['producao', 'simulacao', 'homologacao'].map((environment) => generatesFinancialEffect(environment))).toEqual([true, true, false]);
    expect(generatesFinancialEffect('outro')).toBe(false);
    expect(generatesFinancialEffect(null)).toBe(false);
  });

  it.each([['producao', true], ['simulacao', true], ['homologacao', false]] as const)('liquidação (retenção e vínculo) em %s → efeito financeiro: %s', async (environment, effect) => {
    const h = harness();
    const scope = await h.fx.freshScope();
    const { fact, sale } = await h.note(scope, { installments: [100_000], environment, taxes: [{ taxKind: 'iss', amountCents: 5_000, withheld: true }] });
    const outcome = await h.service.onAuthorized(undefined, scope, fact);
    expect(outcome.withholding).toBe(effect ? 'registrada' : 'ignorada');
    expect((await h.fx.installment(scope, sale.installments[0]!.id)).paidCents).toBe(effect ? 5_000 : 0);
    expect(await h.service.recompute(undefined, scope, fact.id)).toBe(effect ? 1 : 0);
    expect(await h.service.list(undefined, scope, fact.id)).toHaveLength(effect ? 1 : 0);
  });

  it.each([['producao', true], ['simulacao', true], ['homologacao', false]] as const)('devolução autorizada em %s → abate no financeiro: %s', async (environment, effect) => {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const sale = await fx.saleTitle(scope, { installments: [40_000] });
    const original = randomUUID();
    fx.linkTitles(scope, original, [sale.document.id]);
    await returnFinanceEffects(fx.returns, noReturnRequests).onReturnAuthorized(undefined, scope, { id: randomUUID(), origin: { kind: 'devolucao', id: randomUUID() },
      referencedDocumentId: original, environment, totals: { documentCents: 10_000 }, factDate: '2026-12-22' } as unknown as FiscalDocumentV2);
    expect((await fx.installment(scope, sale.installments[0]!.id)).paidCents).toBe(effect ? 10_000 : 0);
  });

  it('os três caminhos (devolução, liquidação, conta a pagar da recebida) usam a mesma função, sem comparar o ambiente à mão', () => {
    const root = join(__dirname, '..', 'api', 'src', 'fiscal');
    for (const file of ['events/returns/return-origin.ts', 'settlement/settlement-link.service.ts', 'settlement/settlement-link.repository.ts', 'received/payable-suggestion.service.ts']) {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source, file).toMatch(/generatesFinancialEffect\(/u);
      expect(source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, '').replace(/sql`[\s\S]*?`/gu, ''), file).not.toMatch(/[=!]==\s*'homologacao'/u);
    }
  });
});

describe('F4-H4: dono de cada fato (ADR-0006 §2.1)', () => {
  const root = join(__dirname, '..', 'api', 'src');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : name.endsWith('.ts') ? [path] : [];
  });

  it('nenhum arquivo do fiscal importa o repositório do razão nem escreve em fin_*', () => {
    for (const file of files(join(root, 'fiscal'))) {
      const text = readFileSync(file, 'utf8');
      expect(text, relative(root, file)).not.toMatch(/finance\/ledger\/ledger\.repository/u);
      expect(text, relative(root, file)).not.toMatch(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\.fin_/iu);
    }
  });

  it('nenhum arquivo do financeiro importa o motor tributário', () => {
    for (const file of files(join(root, 'finance'))) expect(readFileSync(file, 'utf8'), relative(root, file)).not.toMatch(/fiscal\/tax-engine/u);
  });
});
