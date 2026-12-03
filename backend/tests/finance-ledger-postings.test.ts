import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  adjustmentEntries,
  cancellationEntries,
  directionSign,
  documentEntries,
  inheritedAllocations,
  mirrorEntries,
  renegotiationAllocations,
  settlementEntries,
  transferEntries,
} from '../api/src/finance/ledger/ledger-postings.js';

import type { LedgerEntryRow, NewLedgerEntry } from '../api/src/finance/ledger/index.js';
import type { PostingDocument } from '../api/src/finance/ledger/ledger-postings.js';

/*
 * F3-B3: lançamentos no razão (funções puras). Sinal: receita/entrada +, despesa/saída −. Cada operação
 * gera linhas com id por HKDF (a mesma entrada → os mesmos ids) e nada sobra nem falta de centavo.
 */
const actor = 'usuario-b3';
const ids = {
  account: randomUUID(), other: randomUUID(), income: randomUUID(), incomeOther: randomUUID(), expense: randomUUID(),
  centerA: randomUUID(), centerB: randomUUID(), interestIn: randomUUID(), interestOut: randomUUID(), discountGiven: randomUUID(), discountTaken: randomUUID(),
};
const receivable: PostingDocument = { id: randomUUID(), direction: 'receber', partyId: randomUUID(), competenceDate: '2027-03-01', description: 'Consultoria de março' };
const payable: PostingDocument = { id: randomUUID(), direction: 'pagar', partyId: null, competenceDate: '2027-03-05', description: 'Aluguel de março' };
const receiveCategories = { interest: ids.interestIn, discount: ids.discountGiven };

const sum = (rows: readonly { amountCents: number }[]) => rows.reduce((total, row) => total + row.amountCents, 0);
const asRows = (rows: readonly NewLedgerEntry[]): LedgerEntryRow[] => rows.map((row) => ({ ...row, competence: row.entryDate.slice(0, 7), createdAt: '2027-03-12T12:00:00.000Z' }));

describe('F3-B3: lançamentos do razão (funções puras)', () => {
  it('sinal pela direção: receber +, pagar −', () => {
    expect(directionSign('receber')).toBe(1);
    expect(directionSign('pagar')).toBe(-1);
  });

  it('título a receber de 1200 → uma linha de competência +1200 na data de competência, ids estáveis', () => {
    const allocations = [{ categoryId: ids.income, costCenterId: ids.centerA, amountCents: 120_000 }];
    const rows = documentEntries({ document: receivable, allocations, actorId: actor });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ basis: 'competencia', entryDate: '2027-03-01', amountCents: 120_000, categoryId: ids.income, costCenterId: ids.centerA,
      documentId: receivable.id, partyId: receivable.partyId, bankAccountId: null, sourceKind: 'documento', reversalOf: null, createdBy: actor });
    expect(documentEntries({ document: receivable, allocations, actorId: actor })[0]!.id).toBe(rows[0]!.id);
    expect(documentEntries({ document: receivable, allocations, actorId: actor, revision: 1 })[0]!.id).not.toBe(rows[0]!.id);
  });

  it('despesa de 350 rateada 60/40 entre dois centros → −210 e −140', () => {
    const rows = documentEntries({ document: payable, actorId: actor, allocations: [
      { categoryId: ids.expense, costCenterId: ids.centerA, amountCents: 21_000 },
      { categoryId: ids.expense, costCenterId: ids.centerB, amountCents: 14_000 },
    ] });
    expect(rows.map((row) => [row.costCenterId, row.amountCents])).toEqual([[ids.centerA, -21_000], [ids.centerB, -14_000]]);
  });

  it('baixa com 2 dias de atraso → caixa +40000 / +800 / +27 e competência só da multa e dos juros', () => {
    const settlementId = randomUUID();
    const installmentId = randomUUID();
    const rows = settlementEntries({
      document: receivable, allocations: [{ categoryId: ids.income, costCenterId: ids.centerA, amountCents: 120_000 }], installmentId,
      settlement: { id: settlementId, paidOn: '2027-03-12', bankAccountId: ids.account, principalCents: 40_000, fineCents: 800, interestCents: 27, discountCents: 0 },
      existing: [], categories: receiveCategories, actorId: actor,
    });
    const cash = rows.filter((row) => row.basis === 'caixa');
    expect(cash.map((row) => [row.sourceKind, row.categoryId, row.amountCents])).toEqual([
      ['baixa_principal', ids.income, 40_000], ['baixa_multa', ids.interestIn, 800], ['baixa_juros', ids.interestIn, 27],
    ]);
    expect(cash.every((row) => row.bankAccountId === ids.account && row.entryDate === '2027-03-12' && row.settlementId === settlementId && row.installmentId === installmentId)).toBe(true);
    const competence = rows.filter((row) => row.basis === 'competencia');
    expect(competence.map((row) => [row.sourceKind, row.amountCents])).toEqual([['baixa_multa', 800], ['baixa_juros', 27]]);
    expect(competence.every((row) => row.bankAccountId === null && row.entryDate === '2027-03-12')).toBe(true);
    expect(sum(cash)).toBe(40_827);
  });

  it('desconto: receber lança −desconto em descontos concedidos; pagar lança +desconto em descontos obtidos (caixa e competência)', () => {
    const base = { allocations: [{ categoryId: ids.income, costCenterId: null, amountCents: 40_000 }], installmentId: randomUUID(), existing: [], actorId: actor };
    const given = settlementEntries({ ...base, document: receivable, categories: receiveCategories,
      settlement: { id: randomUUID(), paidOn: '2027-03-05', bankAccountId: ids.account, principalCents: 40_000, fineCents: 0, interestCents: 0, discountCents: 1_000 } });
    expect(given.filter((row) => row.sourceKind === 'baixa_desconto').map((row) => [row.basis, row.categoryId, row.amountCents]))
      .toEqual([['caixa', ids.discountGiven, -1_000], ['competencia', ids.discountGiven, -1_000]]);
    expect(sum(given.filter((row) => row.basis === 'caixa'))).toBe(39_000);
    const taken = settlementEntries({ ...base, document: payable, allocations: [{ categoryId: ids.expense, costCenterId: null, amountCents: 40_000 }],
      categories: { interest: ids.interestOut, discount: ids.discountTaken },
      settlement: { id: randomUUID(), paidOn: '2027-03-05', bankAccountId: ids.account, principalCents: 40_000, fineCents: 500, interestCents: 0, discountCents: 1_000 } });
    expect(taken.filter((row) => row.basis === 'caixa').map((row) => [row.sourceKind, row.amountCents]))
      .toEqual([['baixa_principal', -40_000], ['baixa_multa', -500], ['baixa_desconto', 1_000]]);
  });

  it('rateio de 1000 em 3 linhas iguais → 334/333/333; três baixas de 1000 fecham cada linha em 1000 exatos', () => {
    const allocations = [ids.income, ids.incomeOther, ids.income].map((categoryId, index) => ({ categoryId, costCenterId: [ids.centerA, ids.centerA, ids.centerB][index]!, amountCents: 1_000 }));
    const existing: LedgerEntryRow[] = [];
    const lines: number[][] = [];
    for (let round = 0; round < 3; round += 1) {
      const rows = settlementEntries({ document: receivable, allocations, installmentId: randomUUID(), existing, categories: null, actorId: actor,
        settlement: { id: randomUUID(), paidOn: '2027-03-10', bankAccountId: ids.account, principalCents: 1_000, fineCents: 0, interestCents: 0, discountCents: 0 } });
      lines.push(rows.map((row) => row.amountCents));
      existing.push(...asRows(rows));
    }
    expect(lines[0]).toEqual([334, 333, 333]);
    const byLine = (categoryId: string, costCenterId: string) => sum(existing.filter((row) => row.categoryId === categoryId && row.costCenterId === costCenterId));
    expect([byLine(ids.income, ids.centerA), byLine(ids.incomeOther, ids.centerA), byLine(ids.income, ids.centerB)]).toEqual([1_000, 1_000, 1_000]);
  });

  it('estorno espelha cada linha (sinal trocado, mesma data, reversal_of) e o total volta a zero', () => {
    const originals = asRows(settlementEntries({ document: receivable, allocations: [{ categoryId: ids.income, costCenterId: ids.centerA, amountCents: 120_000 }],
      installmentId: randomUUID(), existing: [], categories: receiveCategories, actorId: actor,
      settlement: { id: randomUUID(), paidOn: '2027-03-12', bankAccountId: ids.account, principalCents: 40_000, fineCents: 800, interestCents: 27, discountCents: 0 } }));
    const reversalId = randomUUID();
    const mirrored = mirrorEntries({ originals, settlementId: reversalId, actorId: 'usuario-estorno', description: 'Estorno: baixa errada' });
    expect(mirrored).toHaveLength(originals.length);
    mirrored.forEach((row, index) => {
      const original = originals[index]!;
      expect(row).toMatchObject({ basis: original.basis, entryDate: original.entryDate, amountCents: -original.amountCents, categoryId: original.categoryId,
        costCenterId: original.costCenterId, bankAccountId: original.bankAccountId, reversalOf: original.id, settlementId: reversalId,
        sourceKind: `estorno_${original.sourceKind}`, createdBy: 'usuario-estorno' });
    });
    expect(sum([...originals, ...mirrored])).toBe(0);
    expect(mirrorEntries({ originals, settlementId: reversalId, actorId: 'outro' }).map((row) => row.id)).toEqual(mirrored.map((row) => row.id));
    expect(() => mirrorEntries({ originals: asRows(mirrored), actorId: actor })).toThrow(/estorno/u);
  });

  it('cancelar parcela → competência negativa rateada; cancelar todas fecha cada linha exatamente', () => {
    const allocations = [{ categoryId: ids.income, costCenterId: ids.centerA, amountCents: 600 }, { categoryId: ids.incomeOther, costCenterId: ids.centerB, amountCents: 400 }];
    const created = documentEntries({ document: receivable, allocations, actorId: actor });
    const first = cancellationEntries({ document: receivable, allocations, installmentId: randomUUID(), amountCents: 334, cancelledBeforeCents: 0, actorId: actor });
    expect(first.every((row) => row.basis === 'competencia' && row.amountCents < 0 && row.entryDate === receivable.competenceDate && row.sourceKind === 'cancelamento')).toBe(true);
    expect(sum(first)).toBe(-334);
    const second = cancellationEntries({ document: receivable, allocations, installmentId: randomUUID(), amountCents: 333, cancelledBeforeCents: 334, actorId: actor });
    const third = cancellationEntries({ document: receivable, allocations, installmentId: randomUUID(), amountCents: 333, cancelledBeforeCents: 667, actorId: actor });
    const all = [...created, ...first, ...second, ...third];
    expect(sum(all.filter((row) => row.categoryId === ids.income))).toBe(0);
    expect(sum(all.filter((row) => row.categoryId === ids.incomeOther))).toBe(0);
  });

  it('transferência → duas linhas de caixa sem categoria (saída −, entrada +), soma zero', () => {
    const transfer = { id: randomUUID(), fromAccountId: ids.account, toAccountId: ids.other, amountCents: 10_000, transferDate: '2027-03-15', description: 'Reserva' };
    const rows = transferEntries({ transfer, actorId: actor });
    expect(rows.map((row) => [row.bankAccountId, row.amountCents, row.categoryId, row.transferId, row.basis])).toEqual([
      [ids.account, -10_000, null, transfer.id, 'caixa'], [ids.other, 10_000, null, transfer.id, 'caixa'],
    ]);
  });

  it('renegociação: rateio herda a proporção do aberto; acréscimo vira linha de juros por centro; competência só do ajuste', () => {
    const inherited = inheritedAllocations([
      { openCents: 40_000, allocations: [{ categoryId: ids.income, costCenterId: ids.centerA, amountCents: 120_000 }] },
      { openCents: 30_000, allocations: [{ categoryId: ids.income, costCenterId: ids.centerA, amountCents: 60_000 }, { categoryId: ids.incomeOther, costCenterId: ids.centerB, amountCents: 60_000 }] },
    ]);
    expect(inherited).toEqual([
      { categoryId: ids.income, costCenterId: ids.centerA, amountCents: 55_000 },
      { categoryId: ids.incomeOther, costCenterId: ids.centerB, amountCents: 15_000 },
    ]);
    const plus = renegotiationAllocations({ inherited, adjustmentCents: 7_000, interestCategoryId: ids.interestIn });
    expect(sum(plus)).toBe(77_000);
    expect(plus.filter((row) => row.categoryId === ids.interestIn).map((row) => [row.costCenterId, row.amountCents])).toEqual([[ids.centerA, 5_500], [ids.centerB, 1_500]]);
    expect(plus.map((row) => row.line)).toEqual([1, 2, 3, 4]);
    const minus = renegotiationAllocations({ inherited, adjustmentCents: -7_000, interestCategoryId: ids.interestIn });
    expect(sum(minus)).toBe(63_000);
    expect(minus.some((row) => row.categoryId === ids.interestIn)).toBe(false);

    const renegotiationId = randomUUID();
    const newDocument: PostingDocument = { ...receivable, id: randomUUID(), competenceDate: '2027-04-02' };
    const up = adjustmentEntries({ document: newDocument, renegotiationId, inherited, adjustmentCents: 5_000, categories: receiveCategories, actorId: actor });
    expect(up.every((row) => row.basis === 'competencia' && row.categoryId === ids.interestIn && row.entryDate === '2027-04-02' && row.sourceKind === 'renegociacao')).toBe(true);
    expect(sum(up)).toBe(5_000);
    const down = adjustmentEntries({ document: newDocument, renegotiationId, inherited, adjustmentCents: -5_000, categories: receiveCategories, actorId: actor });
    expect(down.every((row) => row.categoryId === ids.discountGiven)).toBe(true);
    expect(sum(down)).toBe(-5_000);
    const payDown = adjustmentEntries({ document: { ...newDocument, direction: 'pagar' }, renegotiationId, inherited, adjustmentCents: 5_000,
      categories: { interest: ids.interestOut, discount: ids.discountTaken }, actorId: actor });
    expect(sum(payDown)).toBe(-5_000);
    expect(adjustmentEntries({ document: newDocument, renegotiationId, inherited, adjustmentCents: 0, categories: receiveCategories, actorId: actor })).toEqual([]);
  });
});
