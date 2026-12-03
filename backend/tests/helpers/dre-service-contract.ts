import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { DEFAULT_DRE_LAYOUT_NAME, DEFAULT_DRE_LINES, defaultDreLayoutId } from '../../api/src/finance/dre/default-layout.js';
import { defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { apiActor, codeOf, receivable, serviceActorId, serviceFixture } from './finance-ledger-service-contract.js';

import type { DreService } from '../../api/src/finance/dre/dre.service.js';
import type { DreLineDraft, DreReport, DreVisibility } from '../../api/src/finance/dre/dre.types.js';
import type { FinanceScope } from '../../api/src/finance/setup/index.js';
import type { FinanceLedgerServiceHarness, ServiceFixture } from './finance-ledger-service-contract.js';

/*
 * F3-B7: contrato do DreService, rodado em memória (dre-service.test.ts) e no Postgres como dz23_app
 * (dre.integration.test.ts). O DRE lê SÓ o razão lançado pelo serviço da B3 e tem de bater ao centavo.
 * Cenário fixo da J2 (março/2027): a receber de 1200,00 em 3 × 400,00 (1ª paga em 12/03, 2 dias de atraso:
 * 408,27 = 400 + multa 8,00 + juros 0,27) e despesa de aluguel de 350,00 paga em 15/03.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- a transação é a do armazenamento testado */
export type DreHarness = FinanceLedgerServiceHarness & {
  dre: DreService<any>;
  /** Contexto de escrita do DRE (autor + trilha na transação). */
  context(scope: FinanceScope): { scope: FinanceScope; actorId: string; audit: (event: any, tx: any) => Promise<void> };
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export const ALL: DreVisibility = { costCenterIds: 'all', bankAccountIds: 'all' };

const totals = (report: DreReport) => Object.fromEntries(report.lines.map((line) => [line.key, line.totalCents]));

/** Monta o cenário fixo da J2 numa empresa nova; devolve o fixture e os ids da baixa e da despesa. */
export async function j2Scenario(h: DreHarness): Promise<{ fx: ServiceFixture; settlementId: string; receivableId: string }> {
  const fx = await serviceFixture(h);
  const titulo = await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, receivable(fx)));
  const settled = await h.run(fx.scope, (tx) => h.service.settle(tx, apiActor, fx.scope, {
    installmentId: titulo.installments[0]!.id, paidOn: '2027-03-12', bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}`,
  }));
  expect(settled.settlement.totalCents).toBe(40_827);
  await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, {
    direction: 'pagar', partyId: fx.companyPj, description: 'Aluguel de março', competenceDate: '2027-03-01', origin: 'manual', ownerId: serviceActorId,
    allocations: [{ categoryId: fx.expense, costCenterId: fx.centerA, amountCents: 35_000 }],
    installments: [{ dueDate: '2027-03-15', amountCents: 35_000 }],
    settleNow: { paidOn: '2027-03-15', bankAccountId: fx.accountX, method: 'pix' },
    idempotencyKey: `despesa-${randomUUID()}`,
  }));
  return { fx, settlementId: settled.settlement.id, receivableId: titulo.document.id };
}

const custom = (fx: ServiceFixture, over: Partial<DreLineDraft>[] = []): DreLineDraft[] => [
  { key: 'receita', label: 'Receitas', kind: 'grupos', dreGroups: ['receita_bruta', 'receitas_financeiras'], categoryIds: null, formula: null, showPercent: true },
  { key: 'aluguel', label: 'Aluguel', kind: 'categorias', dreGroups: null, categoryIds: [fx.expense], formula: null, showPercent: false },
  { key: 'lucro_liquido', label: '= Resultado', kind: 'formula', dreGroups: null, categoryIds: null,
    formula: { op: 'soma', terms: [{ key: 'receita', sign: 1 }, { key: 'aluguel', sign: 1 }] }, showPercent: true },
  ...over.map((line) => ({ key: 'x', label: 'x', kind: 'titulo' as const, dreGroups: null, categoryIds: null, formula: null, showPercent: false, ...line })),
];

export function dreServiceContract(harness: () => DreHarness): void {
  it('cenário fixo da J2 por competência: receita bruta 120000, despesa operacional −35000, financeiras +827, lucro líquido 85827; confere', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    const report = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(totals(report)).toMatchObject({ receita_bruta: 120_000, despesas_operacionais: -35_000, receitas_financeiras: 827, lucro_liquido: 85_827 });
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: 85_827, reportResultCents: 85_827, differenceCents: 0 });
    expect(report).toMatchObject({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: defaultDreLayoutId(fx.scope), partial: false });
    expect(report.unclassified.totalCents).toBe(0);
  });

  it('cenário fixo da J2 por caixa: receita 40000, despesas −35000, financeiras +827, lucro 5827; transferência fica fora', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    await h.run(fx.scope, (tx) => h.service.transfer(tx, apiActor, fx.scope, { fromAccountId: fx.accountX, toAccountId: fx.accountY, amountCents: 1_000,
      transferDate: '2027-03-20', description: 'Para a poupança', idempotencyKey: `transf-${randomUUID()}` }));
    const report = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'caixa' });
    expect(totals(report)).toMatchObject({ receita_bruta: 40_000, despesas_operacionais: -35_000, receitas_financeiras: 827, lucro_liquido: 5_827 });
    expect(report.ledgerCheck.differenceCents).toBe(0);
    // Fevereiro e abril sem nada; o período tem todos os meses.
    const wide = await h.dre.report(fx.scope, ALL, { from: '2027-02', to: '2027-04', basis: 'caixa' });
    expect(wide.lines.find((line) => line.key === 'lucro_liquido')!.months).toEqual({ '2027-02': 0, '2027-03': 5_827, '2027-04': 0 });
  });

  it('estorno da baixa → o caixa volta a −35000 (e a competência perde só multa e juros)', async () => {
    const h = harness();
    const { fx, settlementId } = await j2Scenario(h);
    await h.run(fx.scope, (tx) => h.service.reverseSettlement(tx, apiActor, fx.scope, { settlementId, reason: 'Pix devolvido', idempotencyKey: `estorno-${randomUUID()}` }));
    const caixa = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'caixa' });
    expect(totals(caixa)).toMatchObject({ receita_bruta: 0, receitas_financeiras: 0, despesas_operacionais: -35_000, lucro_liquido: -35_000 });
    expect(caixa.ledgerCheck.differenceCents).toBe(0);
    const competencia = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(totals(competencia)).toMatchObject({ receita_bruta: 120_000, receitas_financeiras: 0, lucro_liquido: 85_000 });
  });

  it('retirada dos sócios não entra no lucro (fora do resultado e da conferência)', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, {
      direction: 'pagar', partyId: fx.companyPj, description: 'Retirada de março', competenceDate: '2027-03-01', origin: 'manual', ownerId: serviceActorId,
      allocations: [{ categoryId: defaultCategoryId(fx.scope, 'retiradas'), costCenterId: fx.centerA, amountCents: 10_000 }],
      installments: [{ dueDate: '2027-03-25', amountCents: 10_000 }], settleNow: { paidOn: '2027-03-25', bankAccountId: fx.accountX, method: 'pix' },
      idempotencyKey: `retirada-${randomUUID()}`,
    }));
    for (const basis of ['competencia', 'caixa'] as const) {
      const report = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis });
      expect(totals(report).lucro_liquido, basis).toBe(basis === 'competencia' ? 85_827 : 5_827);
      expect(totals(report).retiradas, basis).toBe(-10_000);
      expect(report.ledgerCheck.differenceCents, basis).toBe(0);
    }
  });

  it('categoria nova: no padrão cai na linha do grupo; num layout sem a linha vai para "Não classificado" e a conferência fica zerada', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    const nova = await h.run(fx.scope, (tx) => h.setup.saveCategory(tx, fx.scope, { name: `Frete ${randomUUID().slice(0, 6)}`, kind: 'despesa', dreGroup: 'custos' }, serviceActorId));
    await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, {
      direction: 'pagar', partyId: fx.companyPj, description: 'Frete', competenceDate: '2027-03-01', origin: 'manual', ownerId: serviceActorId,
      allocations: [{ categoryId: nova.id, costCenterId: fx.centerA, amountCents: 1_234 }], installments: [{ dueDate: '2027-03-28', amountCents: 1_234 }],
      idempotencyKey: `frete-${randomUUID()}`,
    }));
    const padrao = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(totals(padrao)).toMatchObject({ custos: -1_234, lucro_liquido: 84_593 });
    expect(padrao.unclassified.totalCents).toBe(0);
    const created = await h.dre.createLayout(h.context(fx.scope), `layout-${randomUUID()}`, { name: 'Gerencial enxuto', lines: custom(fx) });
    const report = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia', layoutId: created.record.id });
    expect(totals(report)).toEqual({ receita: 120_827, aluguel: -35_000, lucro_liquido: 85_827 });
    expect(report.unclassified.totalCents).toBe(-1_234);
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: 84_593, reportResultCents: 84_593, differenceCents: 0 });
  });

  it('perfil restrito ao centro A: título rateado 60/40 com o centro B some, o resto aparece e partial = true', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, {
      direction: 'pagar', partyId: fx.companyPj, description: 'Marketing rateado', competenceDate: '2027-03-01', origin: 'manual', ownerId: serviceActorId,
      allocations: [{ categoryId: defaultCategoryId(fx.scope, 'marketing'), costCenterId: fx.centerA, amountCents: 600 },
        { categoryId: defaultCategoryId(fx.scope, 'marketing'), costCenterId: fx.centerB, amountCents: 400 }],
      installments: [{ dueDate: '2027-03-28', amountCents: 1_000 }], idempotencyKey: `rateado-${randomUUID()}`,
    }));
    const full = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(totals(full).despesas_operacionais).toBe(-36_000);
    const restricted = await h.dre.report(fx.scope, { costCenterIds: [fx.centerA], bankAccountIds: 'all' }, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(totals(restricted)).toMatchObject({ receita_bruta: 120_000, despesas_operacionais: -35_000, lucro_liquido: 85_827 });
    expect(restricted.partial).toBe(true);
    expect(restricted.ledgerCheck.differenceCents).toBe(0);
    // Escolher o centro B (dono) mostra só a parte de B do rateio.
    const onlyB = await h.dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia', costCenterIds: [fx.centerB] });
    expect(totals(onlyB)).toMatchObject({ receita_bruta: 0, despesas_operacionais: -400, lucro_liquido: -400 });
    expect(onlyB.partial).toBe(false);
  });

  it('perfil restrito a outra conta: no caixa nada da conta X aparece (partial); na competência a conta não restringe', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    const visibility: DreVisibility = { costCenterIds: 'all', bankAccountIds: [fx.accountY] };
    const caixa = await h.dre.report(fx.scope, visibility, { from: '2027-03', to: '2027-03', basis: 'caixa' });
    expect(totals(caixa).lucro_liquido).toBe(0);
    expect(caixa.partial).toBe(true);
    const competencia = await h.dre.report(fx.scope, visibility, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(totals(competencia).lucro_liquido).toBe(85_827);
    expect(competencia.partial).toBe(false);
  });

  it('período: mais de 24 meses → DRE_RANGE_TOO_LARGE; fora de ordem → DRE_RANGE_INVALID; layout de outra empresa → DRE_LAYOUT_NOT_FOUND', async () => {
    const h = harness();
    const a = await h.freshScope();
    const b = await h.freshScope();
    expect(await codeOf(h.dre.report(a, ALL, { from: '2025-01', to: '2027-01', basis: 'caixa' }))).toBe('DRE_RANGE_TOO_LARGE');
    expect(await codeOf(h.dre.report(a, ALL, { from: '2027-03', to: '2027-01', basis: 'caixa' }))).toBe('DRE_RANGE_INVALID');
    expect(await codeOf(h.dre.report(a, ALL, { from: '2027-03', to: '2027-03', basis: 'caixa', layoutId: defaultDreLayoutId(b) }))).toBe('DRE_LAYOUT_NOT_FOUND');
  });

  it('empresa B não vê o razão nem os modelos da A', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    const other = await h.freshScope();
    const report = await h.dre.report(other, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(report.lines.every((line) => line.totalCents === 0)).toBe(true);
    expect(report.ledgerCheck.ledgerResultCents).toBe(0);
    await h.dre.createLayout(h.context(fx.scope), `layout-${randomUUID()}`, { name: 'Só da A', lines: custom(fx) });
    expect((await h.dre.listLayouts(other)).map((layout) => layout.name)).toEqual([DEFAULT_DRE_LAYOUT_NAME]);
  });

  it('modelos: o padrão nasce com a empresa; criar (idempotente), duplicar, renomear, trocar o padrão e apagar, com trilha', async () => {
    const h = harness();
    const scope = await h.freshScope();
    const context = h.context(scope);
    const [padrao] = await h.dre.listLayouts(scope);
    expect(padrao).toMatchObject({ id: defaultDreLayoutId(scope), name: DEFAULT_DRE_LAYOUT_NAME, isDefault: true });
    expect(padrao!.lines.map((line) => ({ key: line.key, label: line.label, kind: line.kind, dreGroups: line.dreGroups, formula: line.formula, showPercent: line.showPercent })))
      .toEqual(DEFAULT_DRE_LINES.map((line) => ({ key: line.key, label: line.label, kind: line.kind, dreGroups: line.dreGroups, formula: line.formula, showPercent: line.showPercent })));

    const copyKey = `copia-${randomUUID()}`;
    const copy = await h.dre.duplicateLayout(context, padrao!.id, { idempotencyKey: copyKey });
    expect(copy.replayed).toBe(false);
    expect(copy.record).toMatchObject({ name: `Cópia de ${DEFAULT_DRE_LAYOUT_NAME}`, isDefault: false });
    expect(copy.record.lines).toHaveLength(DEFAULT_DRE_LINES.length);
    expect((await h.dre.duplicateLayout(context, padrao!.id, { idempotencyKey: copyKey }))).toMatchObject({ replayed: true, record: { id: copy.record.id } });
    const second = await h.dre.duplicateLayout(context, padrao!.id, { idempotencyKey: `copia-${randomUUID()}` });
    expect(second.record.name).toBe(`Cópia de ${DEFAULT_DRE_LAYOUT_NAME} (2)`);

    // Renomear e reordenar (troca a lista inteira).
    const reordered = [...copy.record.lines].reverse().map(({ id: _id, position: _position, ...line }) => line);
    const renamed = await h.dre.updateLayout(context, copy.record.id, { name: 'Gerencial', lines: reordered });
    expect(renamed.name).toBe('Gerencial');
    expect(renamed.lines[0]!.key).toBe('retiradas');
    expect(await codeOf(h.dre.updateLayout(context, second.record.id, { name: '  gerencial ' }))).toBe('DRE_LAYOUT_NAME_DUPLICATE');

    // O padrão não é apagado nem desmarcado; marcar outro como padrão libera o antigo.
    expect(await codeOf(h.dre.deleteLayout(context, padrao!.id))).toBe('DRE_LAYOUT_DEFAULT_LOCKED');
    expect(await codeOf(h.dre.updateLayout(context, padrao!.id, { isDefault: false }))).toBe('DRE_LAYOUT_DEFAULT_REQUIRED');
    await h.dre.updateLayout(context, copy.record.id, { isDefault: true });
    const after = await h.dre.listLayouts(scope);
    expect(after.filter((layout) => layout.isDefault).map((layout) => layout.id)).toEqual([copy.record.id]);
    const report = await h.dre.report(scope, ALL, { from: '2027-03', to: '2027-03', basis: 'caixa' });
    expect(report.layoutId).toBe(copy.record.id);
    expect(report.lines[0]!.key).toBe('retiradas');
    await h.dre.deleteLayout(context, padrao!.id);
    expect(await codeOf(h.dre.getLayout(scope, padrao!.id))).toBe('DRE_LAYOUT_NOT_FOUND');
    expect(await codeOf(h.dre.deleteLayout(context, padrao!.id))).toBe('DRE_LAYOUT_NOT_FOUND');

    const actions = (await h.auditActions(scope)).filter((action) => action.startsWith('finance.dre_layout.'));
    expect(actions).toEqual(['finance.dre_layout.duplicate', 'finance.dre_layout.duplicate', 'finance.dre_layout.update', 'finance.dre_layout.update', 'finance.dre_layout.delete']);
  });

  it('modelo inválido não grava: fórmula circular, categoria em duas linhas, chave repetida, categoria de outra empresa', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    const other = await h.freshScope();
    const context = h.context(fx.scope);
    const cycle: DreLineDraft[] = [
      { key: 'a', label: 'A', kind: 'formula', dreGroups: null, categoryIds: null, formula: { op: 'soma', terms: [{ key: 'b', sign: 1 }] }, showPercent: false },
      { key: 'b', label: 'B', kind: 'formula', dreGroups: null, categoryIds: null, formula: { op: 'soma', terms: [{ key: 'a', sign: 1 }] }, showPercent: false },
    ];
    await expect(h.dre.createLayout(context, `layout-${randomUUID()}`, { name: 'Circular', lines: cycle }))
      .rejects.toMatchObject({ code: 'DRE_LAYOUT_INVALID', statusCode: 422, details: { errors: [{ key: 'a', code: 'FORMULA_CYCLE' }, { key: 'b', code: 'FORMULA_CYCLE' }] } });
    const twice = custom(fx, [{ key: 'de_novo', kind: 'categorias', categoryIds: [fx.expense] }]);
    expect(await codeOf(h.dre.createLayout(context, `layout-${randomUUID()}`, { name: 'Duas vezes', lines: twice }))).toBe('DRE_LAYOUT_INVALID');
    const foreign = custom(fx, [{ key: 'de_fora', kind: 'categorias', categoryIds: [defaultCategoryId(other, 'marketing')] }]);
    expect(await codeOf(h.dre.createLayout(context, `layout-${randomUUID()}`, { name: 'De fora', lines: foreign }))).toBe('DRE_LAYOUT_CATEGORY_UNKNOWN');
    expect((await h.dre.listLayouts(fx.scope)).map((layout) => layout.name)).toEqual([DEFAULT_DRE_LAYOUT_NAME]);
    expect((await h.auditActions(fx.scope)).filter((action) => action.startsWith('finance.dre_layout.'))).toEqual([]);
  });

  it('criar com a mesma chave devolve o mesmo modelo (uma trilha só)', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    const key = `layout-${randomUUID()}`;
    const first = await h.dre.createLayout(h.context(fx.scope), key, { name: 'Gerencial', lines: custom(fx) });
    const again = await h.dre.createLayout(h.context(fx.scope), key, { name: 'Gerencial', lines: custom(fx) });
    expect(first.replayed).toBe(false);
    expect(again).toMatchObject({ replayed: true, record: { id: first.record.id, name: 'Gerencial', isDefault: false } });
    expect((await h.auditActions(fx.scope)).filter((action) => action === 'finance.dre_layout.create')).toHaveLength(1);
  });
}
