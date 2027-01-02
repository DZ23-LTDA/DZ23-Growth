import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { ownerAccess, restrictedAccess } from './finance-ledger-service-contract.js';

import type { ReconciliationActor, ReconciliationRepository, ReconciliationService } from '../../api/src/banking/reconciliation/index.js';
import type { FinanceLedgerRepository } from '../../api/src/finance/ledger/index.js';
import type { FinanceActor, FinanceLedgerService } from '../../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope, FinanceSetupRepository } from '../../api/src/finance/setup/index.js';

/*
 * F3-D4: contrato do ReconciliationService, rodado em memória (reconciliation-service.test.ts) e no
 * Postgres como dz23_app (reconciliation.integration.test.ts). Os casos do Passo 1 do plano:
 *   - linha de +408,27 depois da baixa do aviso → `baixa_existente` (≥ 90) e, confirmada, NENHUMA baixa nova;
 *   - −15,90 "TARIFA PACOTE" sem título → título novo + regra aprendida → `titulo_novo_por_regra` na próxima;
 *   - regra automática concilia sozinha a próxima tarifa (ator sistema:conciliacao, auto = true);
 *   - duas parcelas de 200,00 da mesma pessoa e linha de 400,00 → `baixa_multipla`;
 *   - transferência entre duas contas casada; soma diferente → 422;
 *   - desfazer a tarifa estorna a baixa, cancela o título e a linha volta a `pendente`, com motivo na trilha;
 *   - desfazer `baixa_existente` NÃO estorna a baixa do aviso; lote com um item inválido conclui os outros;
 *   - `duplicate_of` (arquivo × Open Finance): nunca baixa as duas linhas.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- a transação é a do armazenamento testado */
export type ReconciliationHarness = {
  service: ReconciliationService<any>;
  ledgerService: FinanceLedgerService<any>;
  ledger: FinanceLedgerRepository<any>;
  setup: FinanceSetupRepository<any>;
  store: ReconciliationRepository<any>;
  run<T>(scope: FinanceScope, work: (tx: any) => Promise<T>): Promise<T>;
  /** Empresa nova do inquilino, com os padrões do financeiro (B1). */
  freshScope(): Promise<FinanceScope>;
  /** Pessoa jurídica com CNPJ (14 dígitos). */
  addParty(scope: FinanceScope, document: string): Promise<string>;
  /** Linha do extrato (pendente) na conta. */
  addTransaction(scope: FinanceScope, input: TransactionInput): Promise<string>;
  transactionStatus(scope: FinanceScope, id: string): Promise<string>;
  auditActions(scope: FinanceScope): Promise<string[]>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export type TransactionInput = {
  bankAccountId: string;
  postedOn: string;
  amountCents: number;
  description: string;
  counterpartyDocument?: string;
  duplicateOf?: string;
};

export const reconActor: ReconciliationActor = { actorId: 'usuario-d4', access: ownerAccess };
const ledgerActor: FinanceActor = { actorId: 'usuario-d4', access: ownerAccess, via: 'api' };
const webhookActor: FinanceActor = { actorId: 'sistema:cobranca', access: 'system', via: 'cobranca' };

type Fixture = { scope: FinanceScope; accountX: string; accountY: string; income: string; tarifas: string; party: string; document: string };

async function fixture(h: ReconciliationHarness): Promise<Fixture> {
  const scope = await h.freshScope();
  const suffix = randomUUID().slice(0, 8);
  const accountX = await h.run(scope, (tx) => h.setup.saveBankAccount(tx, scope, { name: `Banco X ${suffix}`, kind: 'corrente', openingDate: '2027-01-01' }, 'usuario-d4'));
  const accountY = await h.run(scope, (tx) => h.setup.saveBankAccount(tx, scope, { name: `Banco Y ${suffix}`, kind: 'corrente', openingDate: '2027-01-01' }, 'usuario-d4'));
  const document = `${String(Math.floor(Math.random() * 9e11) + 1e11)}90`;
  return { scope, accountX: accountX.id, accountY: accountY.id, income: defaultCategoryId(scope, 'servicos'), tarifas: defaultCategoryId(scope, 'tarifas'),
    party: await h.addParty(scope, document), document };
}

async function receivable(h: ReconciliationHarness, fx: Fixture, input: { cents: number; due: string; count?: number }) {
  return h.run(fx.scope, (tx) => h.ledgerService.createDocument(tx, ledgerActor, fx.scope, {
    direction: 'receber', partyId: fx.party, description: 'Mensalidade', competenceDate: input.due, origin: 'manual', ownerId: 'usuario-d4',
    allocations: [{ categoryId: fx.income, amountCents: input.cents * (input.count ?? 1) }],
    installments: { count: input.count ?? 1, firstDueDate: input.due, every: 'mes' }, idempotencyKey: `titulo-${randomUUID()}`,
  }));
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
  return 'NO_ERROR';
}

export function reconciliationServiceContract(harness: () => ReconciliationHarness): void {
  const h = () => harness();

  it('linha +408,27 depois da baixa do aviso → baixa_existente (≥ 90); confirmada, nenhuma baixa nova e a linha fica conciliada', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 40_827, due: '2027-03-10' });
    const installmentId = title.installments[0]!.id;
    const webhook = await h().run(fx.scope, (tx) => h().ledgerService.settle(tx, webhookActor, fx.scope, { installmentId, paidOn: '2027-03-10', bankAccountId: fx.accountX,
      method: 'pix', principalCents: 40_827, fineCents: 0, interestCents: 0, discountCents: 0, source: 'cobranca', sourceRef: `cob-${randomUUID()}`, idempotencyKey: `aviso-${randomUUID()}` }));
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-11', amountCents: 40_827, description: 'PIX RECEBIDO', counterpartyDocument: fx.document });

    const suggestions = await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [line]));
    const [first] = suggestions.get(line)!;
    expect(first).toMatchObject({ kind: 'baixa_existente', settlementIds: [webhook.settlement.id] });
    expect(first!.confidence).toBeGreaterThanOrEqual(90);
    expect(suggestions.get(line)!.some((item) => item.kind === 'baixa_nova')).toBe(false);

    // Tentar baixar de novo o mesmo dinheiro é recusado (a parcela já está paga e a baixa existe).
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_nova',
      installments: [{ installmentId, principalCents: 40_827, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: `conc-${randomUUID()}` })))).toBe('RECONCILIATION_EXISTING_SETTLEMENT');

    const view = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_existente',
      settlementIds: [webhook.settlement.id], idempotencyKey: `conc-${randomUUID()}` }));
    expect(view).toMatchObject({ kind: 'baixa_existente', auto: false, bankTransactionId: line, undone: null });
    expect(view.items.map((item) => item.settlementId)).toEqual([webhook.settlement.id]);
    const after = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(after!.settlements).toHaveLength(1);
    expect(await h().transactionStatus(fx.scope, line)).toBe('conciliada');
    // A mesma baixa não liga a outra linha.
    const other = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-11', amountCents: 40_827, description: 'PIX RECEBIDO 2' });
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: other, kind: 'baixa_existente',
      settlementIds: [webhook.settlement.id], idempotencyKey: `conc-${randomUUID()}` })))).toBe('RECONCILIATION_SETTLEMENT_UNAVAILABLE');
    expect((await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [other]))).get(other)!.some((item) => item.kind === 'baixa_existente')).toBe(false);
    expect(await h().auditActions(fx.scope)).toContain('reconciliation.confirm');
  });

  it('várias linhas pedidas juntas recebem, cada uma, as mesmas sugestões de quando é pedida sozinha', async () => {
    const fx = await fixture(h());
    const valores = [10_000, 20_000, 30_000, 10_000];
    for (const [i, cents] of valores.entries()) await receivable(h(), fx, { cents, due: `2027-03-1${i}` });
    const paga = await receivable(h(), fx, { cents: 55_500, due: '2027-03-10' });
    await h().run(fx.scope, (tx) => h().ledgerService.settle(tx, webhookActor, fx.scope, { installmentId: paga.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix', source: 'cobranca',
      sourceRef: `cob-${randomUUID()}`, idempotencyKey: `aviso-${randomUUID()}` }));
    const lines: string[] = [];
    for (const [i, amountCents] of [...valores, 55_500, -10_000, 77].entries()) {
      lines.push(await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: `2027-03-1${i}`, amountCents, description: `PIX ${i}`, ...(i === 1 ? { counterpartyDocument: fx.document } : {}) }));
    }
    const juntas = await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', lines));
    expect(juntas.size).toBe(lines.length);
    for (const line of lines) expect(juntas.get(line)).toEqual((await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [line]))).get(line));
    expect(juntas.get(lines[0]!)!.length).toBeGreaterThan(0);
    expect(juntas.get(lines[4]!)![0]).toMatchObject({ kind: 'baixa_existente' });
    expect(juntas.get(lines[6]!)).toEqual([]);
  });

  it('desfazer baixa_existente NÃO estorna a baixa do aviso: só desliga, e a linha volta a pendente', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 12_000, due: '2027-03-10' });
    const webhook = await h().run(fx.scope, (tx) => h().ledgerService.settle(tx, webhookActor, fx.scope, { installmentId: title.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'cobranca', sourceRef: `cob-${randomUUID()}`, idempotencyKey: `aviso-${randomUUID()}` }));
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 12_000, description: 'PIX' });
    const view = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_existente', settlementIds: [webhook.settlement.id],
      idempotencyKey: `conc-${randomUUID()}` }));
    const undone = await h().run(fx.scope, (tx) => h().service.undo(tx, reconActor, fx.scope, { reconciliationId: view.id, reason: 'Liguei a linha errada' }));
    expect(undone.undone).toMatchObject({ reason: 'Liguei a linha errada', undoneBy: 'usuario-d4' });
    const doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(doc!.settlements.map((row) => row.kind)).toEqual(['baixa']);
    expect(doc!.installments[0]!.status).toBe('paga');
    expect(await h().transactionStatus(fx.scope, line)).toBe('pendente');
    // Depois de desfeita, a baixa volta a ser candidata.
    expect((await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [line]))).get(line)![0]).toMatchObject({ kind: 'baixa_existente' });
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.undo(tx, reconActor, fx.scope, { reconciliationId: view.id, reason: 'De novo' })))).toBe('RECONCILIATION_ALREADY_UNDONE');
  });

  it('tarifa sem título: título novo + regra aprendida; a próxima tarifa vem como titulo_novo_por_regra; regra automática concilia sozinha', async () => {
    const fx = await fixture(h());
    const first = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-05', amountCents: -1590, description: 'TARIFA PACOTE SERVIÇOS 03/2027' });
    expect((await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [first]))).get(first)).toEqual([]);
    const created = await h().run(fx.scope, (tx) => h().service.createTitleAndReconcile(tx, reconActor, fx.scope, { transactionId: first, categoryId: fx.tarifas,
      description: 'Tarifa bancária', learnRule: true, idempotencyKey: `conc-${randomUUID()}` }));
    expect(created).toMatchObject({ kind: 'titulo_novo', auto: false });
    const documentId = created.items[0]!.documentId!;
    const doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, documentId));
    expect(doc!.document).toMatchObject({ direction: 'pagar', origin: 'conciliacao', totalCents: 1590 });
    expect(doc!.installments[0]!.status).toBe('paga');
    expect(doc!.settlements[0]).toMatchObject({ source: 'conciliacao', bankAccountId: fx.accountX, paidOn: '2027-03-05' });
    const rules = await h().run(fx.scope, (tx) => h().store.listRules(tx, fx.scope));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ matchText: 'tarifa pacote servicos', direction: 'pagar', action: 'sugerir', categoryId: fx.tarifas, createdFromReconciliationId: created.id });

    const second = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-04-05', amountCents: -1590, description: 'TARIFA PACOTE SERVIÇOS 04/2027' });
    expect((await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [second]))).get(second)![0]).toMatchObject({ kind: 'titulo_novo_por_regra', ruleId: rules[0]!.id });
    // Regra "sugerir" não concilia sozinha.
    expect(await h().run(fx.scope, (tx) => h().service.autoReconcile(tx, fx.scope, [second]))).toEqual({ reconciled: 0 });

    await h().run(fx.scope, (tx) => h().store.updateRule(tx, fx.scope, rules[0]!.id, { action: 'conciliar_automatico', updatedBy: 'usuario-d4' }));
    expect(await h().run(fx.scope, (tx) => h().service.autoReconcile(tx, fx.scope, [second]))).toEqual({ reconciled: 1 });
    expect(await h().transactionStatus(fx.scope, second)).toBe('conciliada');
    const auto = await h().run(fx.scope, (tx) => h().store.activeReconciliationFor(tx, fx.scope, second));
    expect(auto).toMatchObject({ kind: 'titulo_novo', auto: true, ruleId: rules[0]!.id, createdBy: 'sistema:conciliacao' });
    expect((await h().run(fx.scope, (tx) => h().store.findRule(tx, fx.scope, rules[0]!.id)))!.hits).toBe(2);
    expect(await h().auditActions(fx.scope)).toEqual(expect.arrayContaining(['reconciliation.create_title', 'reconciliation.auto']));
  });

  it('desfazer a tarifa: estorna a baixa, cancela o título e a linha volta a pendente, com motivo na trilha', async () => {
    const fx = await fixture(h());
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-05', amountCents: -1590, description: 'TARIFA PACOTE' });
    const created = await h().run(fx.scope, (tx) => h().service.createTitleAndReconcile(tx, reconActor, fx.scope, { transactionId: line, categoryId: fx.tarifas,
      description: 'Tarifa bancária', idempotencyKey: `conc-${randomUUID()}` }));
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.undo(tx, reconActor, fx.scope, { reconciliationId: created.id, reason: 'x' })))).toBe('RECONCILIATION_UNDO_REASON_REQUIRED');
    await h().run(fx.scope, (tx) => h().service.undo(tx, reconActor, fx.scope, { reconciliationId: created.id, reason: 'Tarifa estornada pelo banco' }));
    const doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, created.items[0]!.documentId!));
    expect(doc!.settlements.map((row) => row.kind).sort()).toEqual(['baixa', 'estorno']);
    expect(doc!.settlements.find((row) => row.kind === 'estorno')!.reason).toBe('Tarifa estornada pelo banco');
    expect(doc!.installments[0]!.status).toBe('cancelada');
    expect(doc!.document.status).toBe('cancelado');
    expect(await h().transactionStatus(fx.scope, line)).toBe('pendente');
    expect(await h().auditActions(fx.scope)).toContain('reconciliation.undo');
  });

  it('duas parcelas de 200,00 da mesma pessoa e linha de 400,00 → baixa_multipla; confirmada, as duas ficam pagas', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 20_000, due: '2027-03-10', count: 2 });
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 40_000, description: 'PIX ACME', counterpartyDocument: fx.document });
    const suggestion = (await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [line]))).get(line)!.find((item) => item.kind === 'baixa_multipla');
    expect(suggestion?.installments?.map((item) => item.installmentId).sort()).toEqual(title.installments.map((row) => row.id).sort());
    const view = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_nova',
      installments: suggestion!.installments!, idempotencyKey: `conc-${randomUUID()}` }));
    expect(view.items).toHaveLength(2);
    const doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(doc!.installments.map((row) => row.status)).toEqual(['paga', 'paga']);
    expect(doc!.settlements.every((row) => row.source === 'conciliacao' && row.bankAccountId === fx.accountX)).toBe(true);
  });

  it('soma das baixas diferente do valor da linha → 422 RECONCILIATION_AMOUNT_MISMATCH (nada gravado); a diferença pode ir como juros', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 30_000, due: '2027-03-10' });
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 30_500, description: 'PIX' });
    const installmentId = title.installments[0]!.id;
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_nova',
      installments: [{ installmentId, principalCents: 30_000, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: `conc-${randomUUID()}` })))).toBe('RECONCILIATION_AMOUNT_MISMATCH');
    expect(await h().transactionStatus(fx.scope, line)).toBe('pendente');
    const view = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_nova',
      installments: [{ installmentId, principalCents: 30_000, fineCents: 0, interestCents: 500, discountCents: 0 }], idempotencyKey: `conc-${randomUUID()}` }));
    expect(view.kind).toBe('baixa_nova');
    const doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(doc!.settlements[0]).toMatchObject({ principalCents: 30_000, interestCents: 500, totalCents: 30_500 });
  });

  it('transferência entre duas contas casada: uma transferência no razão e as duas linhas conciliadas; desfazer estorna a transferência', async () => {
    const fx = await fixture(h());
    const out = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-12', amountCents: -50_000, description: 'TED ENVIADA' });
    const into = await h().addTransaction(fx.scope, { bankAccountId: fx.accountY, postedOn: '2027-03-12', amountCents: 50_000, description: 'TED RECEBIDA' });
    expect((await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [out]))).get(out)![0]).toMatchObject({ kind: 'transferencia', counterpartTransactionId: into });
    const view = await h().run(fx.scope, (tx) => h().service.reconcileTransfer(tx, reconActor, fx.scope, { transactionId: out, counterpartTransactionId: into,
      idempotencyKey: `conc-${randomUUID()}` }));
    const transferId = view.items[0]!.transferId!;
    const transfer = await h().run(fx.scope, (tx) => h().ledger.findTransfer(tx, fx.scope, transferId));
    expect(transfer).toMatchObject({ fromAccountId: fx.accountX, toAccountId: fx.accountY, amountCents: 50_000, transferDate: '2027-03-12' });
    expect(await h().transactionStatus(fx.scope, out)).toBe('conciliada');
    expect(await h().transactionStatus(fx.scope, into)).toBe('conciliada');
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.reconcileTransfer(tx, reconActor, fx.scope, { transactionId: out, counterpartTransactionId: into,
      idempotencyKey: `conc-${randomUUID()}` })))).toBe('RECONCILIATION_ALREADY_RECONCILED');
    await h().run(fx.scope, (tx) => h().service.undo(tx, reconActor, fx.scope, { reconciliationId: view.id, reason: 'Não era transferência' }));
    expect(await h().transactionStatus(fx.scope, out)).toBe('pendente');
    expect(await h().transactionStatus(fx.scope, into)).toBe('pendente');
    const entries = await h().run(fx.scope, (tx) => h().ledger.listEntries(tx, fx.scope, { transferId }));
    expect(entries.reduce((sum, row) => sum + row.amountCents, 0)).toBe(0);
    expect(entries.some((row) => row.reversalOf !== null)).toBe(true);
  });

  it('idempotência: repetir a confirmação com a mesma chave devolve a mesma; a mesma chave com outro pedido → 422', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 9_900, due: '2027-03-10' });
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 9_900, description: 'PIX' });
    const key = `conc-${randomUUID()}`;
    const body = { transactionId: line, kind: 'baixa_nova' as const, installments: [{ installmentId: title.installments[0]!.id, principalCents: 9_900, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: key };
    const first = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, body));
    const again = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, body));
    expect(again).toMatchObject({ id: first.id, replayed: true });
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.ignore(tx, reconActor, fx.scope, { transactionId: line, reason: 'Linha de teste' })))).toBe('RECONCILIATION_ALREADY_RECONCILED');
    const other = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 9_900, description: 'PIX 2' });
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { ...body, transactionId: other })))).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('duplicate_of: com a irmã conciliada, a linha só pode ser ignorada (sugestão de duplicata); nunca baixa as duas', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 7_700, due: '2027-03-10', count: 2 });
    const fromFile = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 7_700, description: 'PIX ACME' });
    const fromProvider = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 7_700, description: 'Pix recebido Acme', duplicateOf: fromFile });
    await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: fromFile, kind: 'baixa_nova',
      installments: [{ installmentId: title.installments[0]!.id, principalCents: 7_700, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: `conc-${randomUUID()}` }));
    expect((await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, 'all', [fromProvider]))).get(fromProvider)).toEqual([
      expect.objectContaining({ kind: 'duplicata', counterpartTransactionId: fromFile }),
    ]);
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: fromProvider, kind: 'baixa_nova',
      installments: [{ installmentId: title.installments[1]!.id, principalCents: 7_700, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: `conc-${randomUUID()}` }))))
      .toBe('RECONCILIATION_DUPLICATE_RECONCILED');
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.createTitleAndReconcile(tx, reconActor, fx.scope, { transactionId: fromProvider, categoryId: fx.income,
      description: 'x', idempotencyKey: `conc-${randomUUID()}` })))).toBe('RECONCILIATION_DUPLICATE_RECONCILED');
    // A automática nunca toca linha com irmã.
    expect(await h().run(fx.scope, (tx) => h().service.autoReconcile(tx, fx.scope, [fromProvider]))).toEqual({ reconciled: 0 });
    const ignored = await h().run(fx.scope, (tx) => h().service.ignore(tx, reconActor, fx.scope, { transactionId: fromProvider, reason: 'Duplicata do arquivo OFX' }));
    expect(ignored.kind).toBe('ignorada');
    expect(await h().transactionStatus(fx.scope, fromProvider)).toBe('ignorada');
    const doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(doc!.settlements).toHaveLength(1);
  });

  it('F3-FIX10 (item 9): lote com duplicata — quem só tem reconciliation.create NÃO ignora a linha (ACCESS_ACTION_DENIED por linha); com edit ignora', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 6_600, due: '2027-03-10' });
    const fromFile = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 6_600, description: 'PIX ACME' });
    const fromProvider = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 6_600, description: 'Pix recebido Acme', duplicateOf: fromFile });
    await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: fromFile, kind: 'baixa_nova',
      installments: [{ installmentId: title.installments[0]!.id, principalCents: 6_600, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: `conc-${randomUUID()}` }));
    const createOnly: ReconciliationActor = { actorId: 'usuario-so-create', access: { profileId: 'perfil-so-create', profileName: 'Só concilia', isOwner: false,
      grants: [{ resource: 'reconciliation', actions: ['view', 'create'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } };
    expect(await h().service.confirmBatch(createOnly, fx.scope, [{ transactionId: fromProvider, suggestionIndex: 0 }]))
      .toEqual([{ transactionId: fromProvider, ok: false, code: 'ACCESS_ACTION_DENIED' }]);
    expect(await h().transactionStatus(fx.scope, fromProvider)).toBe('pendente');
    const withEdit: ReconciliationActor = { ...createOnly, access: { ...(createOnly.access as Exclude<ReconciliationActor['access'], 'system'>),
      grants: [{ resource: 'reconciliation', actions: ['view', 'create', 'edit'], ownOnly: false }] } };
    expect(await h().service.confirmBatch(withEdit, fx.scope, [{ transactionId: fromProvider, suggestionIndex: 0 }])).toEqual([{ transactionId: fromProvider, ok: true }]);
    expect(await h().transactionStatus(fx.scope, fromProvider)).toBe('ignorada');
  });

  it('lote: cada item na sua transação; o inválido volta com o código e os outros concluem', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 11_100, due: '2027-03-10' });
    const good = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 11_100, description: 'PIX', counterpartyDocument: fx.document });
    const out = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-12', amountCents: -2_000, description: 'TED' });
    const into = await h().addTransaction(fx.scope, { bankAccountId: fx.accountY, postedOn: '2027-03-12', amountCents: 2_000, description: 'TED' });
    const lonely = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-12', amountCents: -3_333, description: 'SEM PAR' });
    const result = await h().service.confirmBatch(reconActor, fx.scope, [
      { transactionId: good, suggestionIndex: 0 },
      { transactionId: lonely, suggestionIndex: 0 },
      { transactionId: out, suggestionIndex: 0 },
    ]);
    expect(result).toEqual([
      { transactionId: good, ok: true },
      { transactionId: lonely, ok: false, code: 'RECONCILIATION_SUGGESTION_NOT_FOUND' },
      { transactionId: out, ok: true },
    ]);
    expect(await h().transactionStatus(fx.scope, good)).toBe('conciliada');
    expect(await h().transactionStatus(fx.scope, into)).toBe('conciliada');
    expect(await h().transactionStatus(fx.scope, lonely)).toBe('pendente');
    const doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(doc!.installments[0]!.status).toBe('paga');
  });

  it('escopo de conta: perfil sem a conta da linha → 404 (como inexistente); sugestões não mostram título fora do escopo', async () => {
    const fx = await fixture(h());
    await receivable(h(), fx, { cents: 5_000, due: '2027-03-10' });
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 5_000, description: 'PIX' });
    const restricted: ReconciliationActor = { actorId: 'restrito', access: restrictedAccess([], [fx.accountY]) };
    expect(await codeOf(h().run(fx.scope, (tx) => h().service.ignore(tx, restricted, fx.scope, { transactionId: line, reason: 'Não é meu' })))).toBe('RECONCILIATION_TRANSACTION_NOT_FOUND');
    const visibility = { titles: { receber: { costCenterIds: [], bankAccountIds: [fx.accountX] }, pagar: null }, bankAccountIds: [fx.accountX] };
    const suggestions = await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, visibility, [line]));
    expect(suggestions.get(line)).toEqual([]);
    const blind = await h().run(fx.scope, (tx) => h().service.suggestions(tx, fx.scope, { titles: { receber: null, pagar: null }, bankAccountIds: [fx.accountY] }, [line]));
    expect(blind.has(line)).toBe(false);
  });

  /* F3-FIX16 (M2): estornar uma baixa que está conciliada com o extrato é recusado — o extrato mostraria o dinheiro como
   * tratado sem o movimento no razão. Primeiro desfaz a conciliação (que estorna a baixa_nova sozinha). */
  it('F3-FIX16 (M2): estornar baixa conciliada (baixa_nova) → 409 "desfaça a conciliação antes"; a linha segue conciliada; desfazer funciona', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 30_000, due: '2027-03-10' });
    const installmentId = title.installments[0]!.id;
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 30_000, description: 'PIX ACME' });
    const view = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_nova',
      installments: [{ installmentId, principalCents: 30_000, fineCents: 0, interestCents: 0, discountCents: 0 }], idempotencyKey: `conc-${randomUUID()}` }));
    const settlementId = view.items[0]!.settlementId!;
    let failure: { code?: string; message?: string } = {};
    try {
      await h().run(fx.scope, (tx) => h().ledgerService.reverseSettlement(tx, ledgerActor, fx.scope, { settlementId, reason: 'Estorno pela tela do título', idempotencyKey: `est-${randomUUID()}` }));
    } catch (error) {
      failure = error as { code?: string; message?: string };
    }
    expect(failure.code).toBe('SETTLEMENT_RECONCILED');
    expect(failure.message).toBe('Esta baixa está conciliada com o extrato. Desfaça a conciliação antes de estornar.');
    let doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(doc!.settlements.map((row) => row.kind)).toEqual(['baixa']);
    expect(await h().transactionStatus(fx.scope, line)).toBe('conciliada');

    await h().run(fx.scope, (tx) => h().service.undo(tx, reconActor, fx.scope, { reconciliationId: view.id, reason: 'Baixa errada' }));
    doc = await h().run(fx.scope, (tx) => h().ledger.findDocument(tx, fx.scope, title.document.id));
    expect(doc!.settlements.map((row) => row.kind).sort()).toEqual(['baixa', 'estorno']);
    expect(doc!.installments[0]!.status).toBe('aberta');
    expect(await h().transactionStatus(fx.scope, line)).toBe('pendente');
  });

  it('F3-FIX16 (M2): baixa ligada por baixa_existente também não é estornada enquanto conciliada; desfeita a conciliação, o estorno passa', async () => {
    const fx = await fixture(h());
    const title = await receivable(h(), fx, { cents: 14_000, due: '2027-03-10' });
    const webhook = await h().run(fx.scope, (tx) => h().ledgerService.settle(tx, webhookActor, fx.scope, { installmentId: title.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'cobranca', sourceRef: `cob-${randomUUID()}`, idempotencyKey: `aviso-${randomUUID()}` }));
    const line = await h().addTransaction(fx.scope, { bankAccountId: fx.accountX, postedOn: '2027-03-10', amountCents: 14_000, description: 'PIX' });
    const view = await h().run(fx.scope, (tx) => h().service.confirm(tx, reconActor, fx.scope, { transactionId: line, kind: 'baixa_existente', settlementIds: [webhook.settlement.id],
      idempotencyKey: `conc-${randomUUID()}` }));
    const reverse = () => h().run(fx.scope, (tx) => h().ledgerService.reverseSettlement(tx, ledgerActor, fx.scope, { settlementId: webhook.settlement.id, reason: 'Cliente pediu estorno',
      idempotencyKey: `est-${webhook.settlement.id}` }));
    expect(await codeOf(reverse())).toBe('SETTLEMENT_RECONCILED');
    await h().run(fx.scope, (tx) => h().service.undo(tx, reconActor, fx.scope, { reconciliationId: view.id, reason: 'Liguei a linha errada' }));
    expect(await codeOf(reverse())).toBe('NO_ERROR');
  });
}
