import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryAccountingEventStore, accountingEventId } from '../api/src/accounting-events/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { apiActor, receivable, serviceFixture } from './helpers/finance-ledger-service-contract.js';

import type { AccountingEvent } from '../api/src/accounting-events/index.js';
import type { FinanceLedgerServiceHarness } from './helpers/finance-ledger-service-contract.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-AE: todo fato do razão (FinanceLedgerService) grava UM evento contábil na transação do fato — título
 * criado/alterado/cancelado/reprogramado/renegociado, baixa, estorno, transferência e estorno —; repetir o
 * fato (mesma chave, clique duplo) não cria outro; estorno aponta o original e nunca o edita; as linhas com
 * base somam o mesmo que o razão (differenceCents = 0); nenhum campo traz descrição, nome ou documento.
 */
describe('F3-AE: eventos contábeis do razão (memória)', () => {
  const now = () => new Date('2027-03-12T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const events = new InMemoryAccountingEventStore(now);
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, events, audit: async () => undefined }));
  const tenant = randomUUID();
  const harness: FinanceLedgerServiceHarness = {
    service, ledger, setup,
    run: (_scope, work) => work('tx-memoria'),
    freshScope: async () => {
      const scope = { tenantId: tenant, companyId: randomUUID() };
      await setup.provisionDefaults(scope);
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      parties.add(scope, { id, kind, documentKind: kind === 'pf' ? 'cpf' : 'cnpj' });
      return id;
    },
    auditActions: async () => [],
  };

  const of = (scope: FinanceScope, type?: AccountingEvent['type']) => events.all(scope).filter((event) => type === undefined || event.type === type);

  /** Σ das linhas com base = Σ do razão, por base, categoria, centro e conta. */
  async function assertLedgerReconciles(scope: FinanceScope): Promise<void> {
    const key = (row: { basis: string | null; categoryId: string | null; costCenterId: string | null; bankAccountId: string | null }) =>
      `${row.basis}|${row.categoryId}|${row.costCenterId}|${row.bankAccountId}`;
    const fromLedger = new Map<string, number>();
    for (const entry of await ledger.listEntries('tx', scope, {})) fromLedger.set(key(entry), (fromLedger.get(key(entry)) ?? 0) + entry.amountCents);
    const fromEvents = new Map<string, number>();
    for (const event of events.all(scope)) {
      for (const line of event.lines.filter((item) => item.basis !== null)) fromEvents.set(key(line), (fromEvents.get(key(line)) ?? 0) + line.amountCents);
    }
    expect(Object.fromEntries([...fromEvents].filter(([, cents]) => cents !== 0))).toEqual(Object.fromEntries([...fromLedger].filter(([, cents]) => cents !== 0)));
    const ledgerIds = new Set((await ledger.listEntries('tx', scope, {})).map((entry) => entry.id));
    const lineIds = events.all(scope).flatMap((event) => event.lines.map((line) => line.ledgerEntryId)).filter((value): value is string => value !== null);
    expect(new Set(lineIds)).toEqual(ledgerIds);
    expect(lineIds).toHaveLength(ledgerIds.size); // cada linha do razão em exatamente um evento
  }

  it('título criado: um evento com as linhas de competência, competência do título, ids e sem descrição/número; repetir a chave não duplica', async () => {
    const fx = await serviceFixture(harness);
    const input = receivable(fx);
    const view = await service.createDocument('tx', apiActor, fx.scope, input);
    const again = await service.createDocument('tx', apiActor, fx.scope, input);
    expect(again.replayed).toBe(true);
    const [created, ...rest] = of(fx.scope);
    expect(rest).toEqual([]);
    expect(created).toMatchObject({
      type: 'finance.document.created', competence: '2027-03', occurredOn: '2027-03-12', direction: 'receber', totalCents: 120_000,
      source: { domain: 'finance', entity: 'fin_documents', entityId: view.document.id, eventId: view.document.id },
      refs: { documentId: view.document.id, installmentIds: view.installments.map((row) => row.id), partyId: fx.companyPj, origin: 'manual' },
      audit: { actorId: apiActor.actorId, actorKind: 'user', auditAction: 'finance.document.create' },
    });
    expect(created!.lines).toEqual([expect.objectContaining({ role: 'principal', basis: 'competencia', amountCents: 120_000, categoryId: fx.income, costCenterId: fx.centerA })]);
    expect(JSON.stringify(created)).not.toMatch(/Consultoria|NF 123/u);
    expect(created!.correlation.idempotencyKey).toMatch(/^sha256:/u);
    await assertLedgerReconciles(fx.scope);
  });

  it('baixa com juros e multa → settlement.created; clique duplo devolve a mesma; estorno → settlement.reversed ligado ao original, linhas espelhadas', async () => {
    const fx = await serviceFixture(harness);
    const view = await service.createDocument('tx', apiActor, fx.scope, receivable(fx));
    const settle = { installmentId: view.installments[0]!.id, paidOn: '2027-03-20', bankAccountId: fx.accountX, method: 'pix' as const, source: 'manual' as const,
      idempotencyKey: `baixa-${randomUUID()}` };
    const first = await service.settle('tx', apiActor, fx.scope, settle);
    expect((await service.settle('tx', apiActor, fx.scope, settle)).replayed).toBe(true);
    const settled = of(fx.scope, 'finance.settlement.created');
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ occurredOn: '2027-03-20', competence: '2027-03',
      source: { entity: 'fin_settlements', eventId: first.settlement.id }, refs: { settlementId: first.settlement.id, origin: 'manual', method: 'pix' } });
    expect(new Set(settled[0]!.lines.map((line) => line.role))).toEqual(new Set(['principal', 'multa', 'juros']));
    // O dinheiro da baixa = Σ das linhas de caixa; multa e juros vão também à competência (total = Σ de todas as linhas).
    const cash = settled[0]!.lines.filter((line) => line.basis === 'caixa').reduce((sum, line) => sum + line.amountCents, 0);
    expect(cash).toBe(first.settlement.totalCents);
    expect(settled[0]!.totalCents).toBe(settled[0]!.lines.reduce((sum, line) => sum + line.amountCents, 0));
    expect(first.settlement.totalCents).toBeGreaterThan(40_000);

    const reversal = await service.reverseSettlement('tx', apiActor, fx.scope, { settlementId: first.settlement.id, reason: 'Pago em duplicidade', idempotencyKey: `estorno-${randomUUID()}` });
    const [reversed] = of(fx.scope, 'finance.settlement.reversed');
    expect(reversed).toMatchObject({ reversalOf: settled[0]!.id, totalCents: -settled[0]!.totalCents, source: { eventId: reversal.settlement.id },
      refs: { settlementId: first.settlement.id } });
    const byEntry = (lines: AccountingEvent['lines']) => lines.map((line) => `${line.role}|${line.basis}|${line.amountCents}`).sort();
    expect(byEntry(reversed!.lines)).toEqual(byEntry(settled[0]!.lines.map((line) => ({ ...line, amountCents: -line.amountCents }))));
    expect(JSON.stringify(reversed)).not.toContain('duplicidade');
    expect(of(fx.scope, 'finance.settlement.created')[0]).toEqual(settled[0]); // o original não muda
    await expect(service.reverseSettlement('tx', apiActor, fx.scope, { settlementId: first.settlement.id, reason: 'de novo', idempotencyKey: `estorno-${randomUUID()}` }))
      .rejects.toMatchObject({ code: 'SETTLEMENT_ALREADY_REVERSED' });
    expect(of(fx.scope, 'finance.settlement.reversed')).toHaveLength(1);
    await assertLedgerReconciles(fx.scope);
  });

  it('alterar rateio → document.amended (só a mudança de valor); só a descrição não gera evento', async () => {
    const fx = await serviceFixture(harness);
    const view = await service.createDocument('tx', apiActor, fx.scope, receivable(fx));
    await service.updateDocument('tx', apiActor, fx.scope, view.document.id, { description: 'Outro texto' });
    expect(of(fx.scope, 'finance.document.amended')).toEqual([]);
    await service.updateDocument('tx', apiActor, fx.scope, view.document.id, { allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 70_000 },
      { categoryId: fx.incomeOther, costCenterId: fx.centerB, amountCents: 50_000 }] });
    const [amended] = of(fx.scope, 'finance.document.amended');
    expect(amended).toMatchObject({ totalCents: 0, source: { entity: 'fin_documents', entityId: view.document.id }, refs: { documentId: view.document.id } });
    expect(amended!.lines.map((line) => line.amountCents).sort((a, b) => a - b)).toEqual([-120_000, 50_000, 70_000]);
    await assertLedgerReconciles(fx.scope);
  });

  it('cancelar parcela → installment.cancelled por parcela (e não de novo); reprogramar → installment.rescheduled sem valor', async () => {
    const fx = await serviceFixture(harness);
    const view = await service.createDocument('tx', apiActor, fx.scope, receivable(fx));
    await service.cancelInstallments('tx', apiActor, fx.scope, { installmentIds: [view.installments[2]!.id], reason: 'Cliente desistiu' });
    await service.cancelInstallments('tx', apiActor, fx.scope, { installmentIds: [view.installments[2]!.id], reason: 'Cliente desistiu' });
    const cancelled = of(fx.scope, 'finance.installment.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ totalCents: -40_000, refs: { installmentIds: [view.installments[2]!.id] } });
    await service.reschedule('tx', apiActor, fx.scope, { installmentId: view.installments[1]!.id, dueDate: '2027-04-20', reason: 'Pedido do cliente' });
    const [moved] = of(fx.scope, 'finance.installment.rescheduled');
    expect(moved).toMatchObject({ totalCents: 0, lines: [], refs: { previousDueDate: '2027-04-10', newDueDate: '2027-04-20' } });
    await assertLedgerReconciles(fx.scope);
  });

  it('renegociação → document.created do título novo + renegotiation.created com o acréscimo; repetir a chave não duplica', async () => {
    const fx = await serviceFixture(harness);
    const view = await service.createDocument('tx', apiActor, fx.scope, receivable(fx));
    const request = { installmentIds: [view.installments[0]!.id, view.installments[1]!.id], adjustmentCents: 1_500, reason: 'Acordo',
      installments: { count: 2, firstDueDate: '2027-05-10', every: 'mes' as const }, idempotencyKey: `reneg-${randomUUID()}` };
    const renegotiated = await service.renegotiate('tx', apiActor, fx.scope, request);
    expect((await service.renegotiate('tx', apiActor, fx.scope, request)).replayed).toBe(true);
    const [reneg] = of(fx.scope, 'finance.renegotiation.created');
    expect(of(fx.scope, 'finance.renegotiation.created')).toHaveLength(1);
    expect(reneg).toMatchObject({ totalCents: 1_500, refs: { documentId: renegotiated.document.id, installmentIds: [...request.installmentIds].sort() } });
    expect(reneg!.lines.every((line) => line.role === 'acrescimo_renegociacao')).toBe(true);
    const newDoc = of(fx.scope, 'finance.document.created').find((event) => event.source.entityId === renegotiated.document.id);
    expect(newDoc).toMatchObject({ lines: [], refs: { origin: 'renegociacao', renegotiationId: renegotiated.document.renegotiationId } });
    await assertLedgerReconciles(fx.scope);
  });

  it('transferência → transfer.created (saída e entrada); estorno → transfer.reversed ligado; título com "já pago" gera título + baixa', async () => {
    const fx = await serviceFixture(harness);
    const transfer = await service.transfer('tx', apiActor, fx.scope, { fromAccountId: fx.accountX, toAccountId: fx.accountY, amountCents: 25_000, transferDate: '2027-03-05',
      description: 'Reserva', idempotencyKey: `transf-${randomUUID()}` });
    const [created] = of(fx.scope, 'finance.transfer.created');
    expect(created).toMatchObject({ direction: null, totalCents: 0, refs: { transferId: transfer.transfer.id } });
    expect(created!.lines.map((line) => [line.role, line.amountCents, line.bankAccountId])).toEqual([['transferencia_saida', -25_000, fx.accountX],
      ['transferencia_entrada', 25_000, fx.accountY]]);
    await service.reverseTransfer('tx', apiActor, fx.scope, { transferId: transfer.transfer.id, reason: 'Errado' });
    const [reversed] = of(fx.scope, 'finance.transfer.reversed');
    expect(reversed).toMatchObject({ reversalOf: accountingEventId(fx.scope, 'finance', transfer.transfer.id) });

    await service.createDocument('tx', apiActor, fx.scope, receivable(fx, { installments: [{ dueDate: '2027-03-10', amountCents: 120_000 }],
      settleNow: { paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'dinheiro' } }));
    expect(of(fx.scope).map((event) => event.type)).toEqual(['finance.transfer.created', 'finance.transfer.reversed', 'finance.document.created', 'finance.settlement.created']);
    await assertLedgerReconciles(fx.scope);
  });

  it('sem dado pessoal em nenhum evento (varredura do payload: nome, documento, e-mail, telefone e descrições)', async () => {
    const fx = await serviceFixture(harness);
    const view = await service.createDocument('tx', apiActor, fx.scope, receivable(fx, { description: 'Maria da Silva CPF 123.456.789-00 maria@exemplo.test (11) 99999-0000',
      notes: 'observação livre' }));
    await service.settle('tx', apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix', source: 'manual',
      idempotencyKey: 'chave-com-maria@exemplo.test' });
    // F3-FIX8 (B): primeiro, os eventos EXISTEM (sem eles a varredura abaixo passaria no vazio).
    expect(of(fx.scope).map((event) => event.type)).toEqual(['finance.document.created', 'finance.settlement.created']);
    const text = JSON.stringify(of(fx.scope));
    expect(text).toContain(view.document.id);
    for (const leaked of ['Maria', '123.456.789', 'maria@exemplo', '99999', 'observação', 'description', 'notes']) expect(text).not.toContain(leaked);
  });
});
