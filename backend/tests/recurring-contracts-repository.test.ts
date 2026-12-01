import { beforeEach, describe, expect, it } from 'vitest';

import { ContractError, InMemoryContractsRepository } from '../api/src/recurring-contracts/index.js';

import type {
  ContractAdjustmentInput,
  ContractErrorCode,
  ContractInput,
  InMemoryContractsTransaction,
} from '../api/src/recurring-contracts/index.js';

/*
 * F2-D1: repositório de contratos recorrentes em memória (app de teste), com o mesmo contrato e as
 * mesmas recusas de forma do Postgres (recurring-contracts.integration.test.ts prova o banco).
 * Escopo por empresa: B nunca enxerga a A.
 */
const scopeA = { tenantId: 'tenant-d1', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-d1', companyId: 'empresa-b' };
const PARTY = 'd1d1a000-0000-4000-8000-000000000001';
const ITEM = 'd1d1a000-0000-4000-8000-0000000000b1';
const ITEM_2 = 'd1d1a000-0000-4000-8000-0000000000b2';
const actor = 'user-dono';

function contractInput(overrides: Partial<ContractInput> = {}): ContractInput {
  return {
    number: 1,
    partyId: PARTY,
    items: [{ itemId: ITEM, description: 'Mensalidade', quantity: '1', unitPriceCents: 19_990 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 },
    adjustment: { mode: 'indice', index: 'ipca', month: 1 },
    ownerId: 'user-vendedor',
    ...overrides,
  };
}

function billingWithoutDay(): ContractInput['billing'] {
  const { dayOfMonth: _dayOfMonth, ...billing } = contractInput().billing;
  return billing;
}

async function rejection(promise: Promise<unknown>): Promise<ContractErrorCode> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    return (error as ContractError).code;
  }
  throw new Error('esperava ContractError');
}

describe('InMemoryContractsRepository', () => {
  let repository: InMemoryContractsRepository;
  const tx = <T>(work: (transaction: InMemoryContractsTransaction) => Promise<T>) => repository.transaction(work);

  beforeEach(() => {
    repository = new InMemoryContractsRepository();
  });

  describe('contratos', () => {
    it('cria em rascunho com padrões, lê com itens e não vaza para outra empresa', async () => {
      const created = await tx((t) => repository.create(t, scopeA, contractInput({ discount: { type: 'percentual', value: 1000 } }), actor));
      expect(created).toEqual(expect.objectContaining({
        number: 1,
        status: 'rascunho',
        partyId: PARTY,
        billingsGenerated: 0,
        discount: { type: 'percentual', value: 1000 },
        adjustment: { mode: 'indice', index: 'ipca', month: 1 },
        ownerId: 'user-vendedor',
        createdBy: actor,
        updatedBy: actor,
      }));
      expect(created.items).toEqual([expect.objectContaining({ itemId: ITEM, description: 'Mensalidade', quantity: '1', unitPriceCents: 19_990, discountCents: 0 })]);
      expect(await repository.get(scopeA, created.id)).toEqual(created);
      expect(await repository.get(scopeB, created.id)).toBeNull();
      expect(await repository.list(scopeB)).toEqual([]);
    });

    it('rascunho pode ficar sem dia de vencimento (a ativação exige; o banco também)', async () => {
      const draft = await tx((t) => repository.create(t, scopeA, contractInput({ billing: billingWithoutDay(), adjustment: null }), actor));
      expect(draft.billing).not.toHaveProperty('dayOfMonth');
      expect(draft.adjustment).toBeNull();
      expect(await rejection(tx((t) => repository.update(t, scopeA, draft.id, { status: 'ativo' }, actor)))).toBe('CONTRACT_INVALID');
    });

    it('desconto padrão é valor zero e quantidade vem normalizada ("2.5000" → "2.5")', async () => {
      const created = await tx((t) => repository.create(t, scopeA, contractInput({
        items: [{ itemId: ITEM, description: 'Horas', quantity: '2.5000', unitPriceCents: 10_000, discountCents: 500 }],
      }), actor));
      expect(created.discount).toEqual({ type: 'valor', value: 0 });
      expect(created.items[0]).toEqual(expect.objectContaining({ quantity: '2.5', discountCents: 500 }));
    });

    it('lista por status, pessoa, dono e texto (número e observações), do maior número para o menor', async () => {
      const other = 'd1d1a000-0000-4000-8000-000000000002';
      await tx((t) => repository.create(t, scopeA, contractInput({ number: 1, notes: 'Suporte técnico' }), actor));
      await tx((t) => repository.create(t, scopeA, contractInput({ number: 2, partyId: other, ownerId: 'outro', status: 'ativo' }), actor));
      expect((await repository.list(scopeA)).map((contract) => contract.number)).toEqual([2, 1]);
      expect((await repository.list(scopeA, { status: 'ativo' })).map((contract) => contract.number)).toEqual([2]);
      expect((await repository.list(scopeA, { partyId: other })).map((contract) => contract.number)).toEqual([2]);
      expect((await repository.list(scopeA, { ownerIds: ['user-vendedor'] })).map((contract) => contract.number)).toEqual([1]);
      expect((await repository.list(scopeA, { q: 'tecnico' })).map((contract) => contract.number)).toEqual([1]);
      const [summary] = await repository.list(scopeA, { status: 'ativo' });
      expect(summary).toEqual(expect.objectContaining({ itemCount: 1 }));
      expect(summary).not.toHaveProperty('items');
      expect(summary).not.toHaveProperty('terms');
    });

    it('recusa número e id repetidos na empresa; outra empresa pode usar o mesmo número', async () => {
      const first = await tx((t) => repository.create(t, scopeA, contractInput(), actor));
      expect(await rejection(tx((t) => repository.create(t, scopeA, contractInput(), actor)))).toBe('CONTRACT_NUMBER_DUPLICATE');
      expect(await rejection(tx((t) => repository.create(t, scopeA, contractInput({ id: first.id, number: 9 }), actor)))).toBe('CONTRACT_ID_DUPLICATE');
      await expect(tx((t) => repository.create(t, scopeB, contractInput(), actor))).resolves.toEqual(expect.objectContaining({ number: 1 }));
    });

    it('recusa forma inválida com o código do banco', async () => {
      const cases: Array<[Partial<ContractInput>, ContractErrorCode]> = [
        [{ number: 0 }, 'CONTRACT_INVALID'],
        [{ partyId: 'nao-uuid' }, 'CONTRACT_INVALID'],
        [{ billing: { ...contractInput().billing, end: { mode: 'ate_data', date: '2026-12-31' } } }, 'CONTRACT_INVALID'],
        [{ billing: { ...contractInput().billing, end: { mode: 'n_vezes', count: 0 } } }, 'CONTRACT_INVALID'],
        [{ billing: { ...contractInput().billing, dayOfMonth: 32 } }, 'CONTRACT_INVALID'],
        [{ billing: { ...contractInput().billing, startDate: '2027-02-30' } }, 'CONTRACT_INVALID'],
        [{ billing: { ...contractInput().billing, generateDaysBefore: 61 } }, 'CONTRACT_INVALID'],
        [{ billing: { ...contractInput().billing, installmentsPerBilling: 2 as 1 } }, 'CONTRACT_INVALID'],
        [{ status: 'ativo', billing: billingWithoutDay() }, 'CONTRACT_INVALID'],
        [{ adjustment: { mode: 'indice', index: 'selic' as 'ipca', month: 1 } }, 'CONTRACT_INVALID'],
        [{ adjustment: { mode: 'percentual_fixo', percentBp: -1, month: 1 } }, 'CONTRACT_INVALID'],
        [{ adjustment: { mode: 'percentual_fixo', percentBp: 500, month: 0 } }, 'CONTRACT_INVALID'],
        [{ discount: { type: 'percentual', value: 10_001 } }, 'CONTRACT_INVALID'],
        [{ discount: { type: 'valor', value: -1 } }, 'CONTRACT_INVALID'],
        [{ items: [{ itemId: ITEM, description: '', quantity: '1', unitPriceCents: 1 }] }, 'CONTRACT_ITEM_INVALID'],
        [{ items: [{ itemId: ITEM, description: 'X', quantity: '0', unitPriceCents: 1 }] }, 'CONTRACT_ITEM_INVALID'],
        [{ items: [{ itemId: ITEM, description: 'X', quantity: '1.23456', unitPriceCents: 1 }] }, 'CONTRACT_ITEM_INVALID'],
        [{ items: [{ itemId: ITEM, description: 'X', quantity: '1', unitPriceCents: -1 }] }, 'CONTRACT_ITEM_INVALID'],
        [{ items: [{ itemId: ITEM, description: 'X', quantity: '1', unitPriceCents: 1.5 }] }, 'CONTRACT_ITEM_INVALID'],
        [{ items: [{ itemId: 'x', description: 'X', quantity: '1', unitPriceCents: 1 }] }, 'CONTRACT_ITEM_INVALID'],
        [{ items: Array.from({ length: 501 }, () => ({ itemId: ITEM, description: 'X', quantity: '1', unitPriceCents: 1 })) }, 'CONTRACT_TOO_MANY_ITEMS'],
        [{ billingsGenerated: 4, billing: { ...contractInput().billing, end: { mode: 'n_vezes', count: 3 } } }, 'CONTRACT_INVALID'],
        [{ ownerId: '' }, 'CONTRACT_INVALID'],
        [{ notes: 'x'.repeat(10_001) }, 'CONTRACT_INVALID'],
        [{ terms: 'x'.repeat(1_048_577) }, 'CONTRACT_INVALID'],
      ];
      for (const [overrides, code] of cases) {
        expect(await rejection(tx((t) => repository.create(t, scopeA, contractInput(overrides), actor))), JSON.stringify(overrides).slice(0, 120)).toBe(code);
      }
      expect(await repository.list(scopeA)).toEqual([]);
    });

    it('atualiza cabeçalho, troca itens e devolve antes/depois; limpar opcional com null', async () => {
      const created = await tx((t) => repository.create(t, scopeA, contractInput({ notes: 'antes', salespersonId: ITEM_2 }), actor));
      const change = await tx((t) => repository.update(t, scopeA, created.id, {
        status: 'ativo',
        notes: null,
        salespersonId: null,
        activatedAt: '2027-01-02T10:00:00.000Z',
        nextBillingDate: '2027-01-10',
        items: [
          { itemId: ITEM, description: 'Plano A', quantity: '1', unitPriceCents: 10_000 },
          { itemId: ITEM_2, description: 'Adicional', quantity: '3', unitPriceCents: 1_000, discountCents: 100 },
        ],
      }, 'user-editor'));
      expect(change.before.notes).toBe('antes');
      expect(change.after).toEqual(expect.objectContaining({ status: 'ativo', nextBillingDate: '2027-01-10', activatedAt: '2027-01-02T10:00:00.000Z', updatedBy: 'user-editor', createdBy: actor }));
      expect(change.after).not.toHaveProperty('notes');
      expect(change.after).not.toHaveProperty('salespersonId');
      expect(change.after.items.map((item) => item.description)).toEqual(['Plano A', 'Adicional']);
      expect(await repository.get(scopeA, created.id)).toEqual(change.after);
    });

    it('atualização inválida não grava nada; contrato de outra empresa não é achado', async () => {
      const created = await tx((t) => repository.create(t, scopeA, contractInput(), actor));
      expect(await rejection(tx((t) => repository.update(t, scopeA, created.id, { billingsGenerated: -1 }, actor)))).toBe('CONTRACT_INVALID');
      expect(await rejection(tx((t) => repository.update(t, scopeB, created.id, { notes: 'x' }, actor)))).toBe('CONTRACT_NOT_FOUND');
      expect(await repository.get(scopeA, created.id)).toEqual(created);
    });

    it('apagado some das leituras e não aceita mais escrita', async () => {
      const created = await tx((t) => repository.create(t, scopeA, contractInput(), actor));
      await tx((t) => repository.softDelete(t, scopeA, created.id, actor));
      expect(await repository.get(scopeA, created.id)).toBeNull();
      expect(await repository.list(scopeA)).toEqual([]);
      expect(await rejection(tx((t) => repository.update(t, scopeA, created.id, { notes: 'x' }, actor)))).toBe('CONTRACT_NOT_FOUND');
    });

    it('transação que falha desfaz o que gravou', async () => {
      await expect(tx(async (t) => {
        await repository.create(t, scopeA, contractInput(), actor);
        throw new Error('falha depois de gravar');
      })).rejects.toThrow('falha depois de gravar');
      expect(await repository.list(scopeA)).toEqual([]);
    });

    it('escrita fora da transação é recusada', async () => {
      await expect(repository.create({ id: 999 }, scopeA, contractInput(), actor)).rejects.toThrow();
    });
  });

  describe('cobranças por competência', () => {
    it('grava uma vez por competência: a repetição devolve null (nunca duas cobranças)', async () => {
      const contract = await tx((t) => repository.create(t, scopeA, contractInput(), actor));
      const first = await tx((t) => repository.insertBillingOnce(t, scopeA, { contractId: contract.id, competence: '2027-01', dueDate: '2027-01-10', amountCents: 19_990 }, actor));
      expect(first).toEqual(expect.objectContaining({ contractId: contract.id, competence: '2027-01', dueDate: '2027-01-10', amountCents: 19_990, status: 'gerada' }));
      const again = await tx((t) => repository.insertBillingOnce(t, scopeA, { contractId: contract.id, competence: '2027-01', dueDate: '2027-01-10', amountCents: 1 }, actor));
      expect(again).toBeNull();
      expect(await repository.listBillings(scopeA, contract.id)).toEqual([first]);
      expect(await repository.listBillings(scopeB, contract.id)).toEqual([]);
    });

    it('liga a venda e cancela; recusa competência, valor e contrato inválidos', async () => {
      const contract = await tx((t) => repository.create(t, scopeA, contractInput(), actor));
      const billing = (await tx((t) => repository.insertBillingOnce(t, scopeA, { contractId: contract.id, competence: '2027-02', dueDate: '2027-02-10', amountCents: 100 }, actor)))!;
      const sale = 'd1d1a000-0000-4000-8000-0000000000c1';
      const linked = await tx((t) => repository.updateBilling(t, scopeA, billing.id, { salesDocumentId: sale }, actor));
      expect(linked.salesDocumentId).toBe(sale);
      const cancelled = await tx((t) => repository.updateBilling(t, scopeA, billing.id, { status: 'cancelada' }, actor));
      expect(cancelled.status).toBe('cancelada');
      expect(await rejection(tx((t) => repository.insertBillingOnce(t, scopeA, { contractId: contract.id, competence: '2027-13', dueDate: '2027-02-10', amountCents: 1 }, actor)))).toBe('CONTRACT_BILLING_INVALID');
      expect(await rejection(tx((t) => repository.insertBillingOnce(t, scopeA, { contractId: contract.id, competence: '2027-03', dueDate: '2027-03-10', amountCents: -1 }, actor)))).toBe('CONTRACT_BILLING_INVALID');
      expect(await rejection(tx((t) => repository.insertBillingOnce(t, scopeB, { contractId: contract.id, competence: '2027-03', dueDate: '2027-03-10', amountCents: 1 }, actor)))).toBe('CONTRACT_NOT_FOUND');
      expect(await rejection(tx((t) => repository.updateBilling(t, scopeB, billing.id, { status: 'cancelada' }, actor)))).toBe('CONTRACT_BILLING_NOT_FOUND');
    });
  });

  describe('reajustes', () => {
    it('propõe uma vez por competência, decide e guarda o acumulado com 6 casas', async () => {
      const contract = await tx((t) => repository.create(t, scopeA, contractInput(), actor));
      const proposed = (await tx((t) => repository.insertAdjustmentOnce(t, scopeA, {
        contractId: contract.id, competence: '2028-01', mode: 'indice', index: 'ipca', accumulatedPercent: '4.8321', beforeCents: 100_000, afterCents: 104_832,
        notifiedAt: '2027-12-27T12:00:00.000Z',
      }, 'sistema')))!;
      expect(proposed).toEqual(expect.objectContaining({ status: 'proposto', accumulatedPercent: '4.832100', beforeCents: 100_000, afterCents: 104_832, index: 'ipca' }));
      expect(await tx((t) => repository.insertAdjustmentOnce(t, scopeA, {
        contractId: contract.id, competence: '2028-01', mode: 'indice', index: 'ipca', accumulatedPercent: '1', beforeCents: 1, afterCents: 1,
      }, 'sistema'))).toBeNull();
      const refused = await tx((t) => repository.updateAdjustment(t, scopeA, proposed.id, { status: 'recusado', decidedBy: 'user-dono', decidedAt: '2027-12-28T09:00:00.000Z' }, 'user-dono'));
      expect(refused).toEqual(expect.objectContaining({ status: 'recusado', decidedBy: 'user-dono' }));
      expect(await repository.listAdjustments(scopeA, contract.id)).toEqual([refused]);
      expect(await repository.listAdjustments(scopeB, contract.id)).toEqual([]);
    });

    it('adiado sem índice não precisa de acumulado; proposto e aplicado precisam', async () => {
      const contract = await tx((t) => repository.create(t, scopeA, contractInput(), actor));
      const postponed = await tx((t) => repository.insertAdjustmentOnce(t, scopeA, {
        contractId: contract.id, competence: '2028-01', mode: 'indice', index: 'ipca', beforeCents: 100_000, status: 'adiado', note: 'Índice de 2027-12 ainda não publicado',
      }, 'sistema'));
      expect(postponed).toEqual(expect.objectContaining({ status: 'adiado', note: 'Índice de 2027-12 ainda não publicado' }));
      expect(postponed).not.toHaveProperty('accumulatedPercent');
      const cases: Array<[Record<string, unknown>, ContractErrorCode]> = [
        [{ competence: '2028-02', mode: 'indice', index: 'ipca', beforeCents: 1 }, 'CONTRACT_ADJUSTMENT_INVALID'],
        [{ competence: '2028-02', mode: 'indice', beforeCents: 1, accumulatedPercent: '1', afterCents: 1 }, 'CONTRACT_ADJUSTMENT_INVALID'],
        [{ competence: '2028-02', mode: 'percentual_fixo', index: 'ipca', beforeCents: 1, accumulatedPercent: '1', afterCents: 1 }, 'CONTRACT_ADJUSTMENT_INVALID'],
        [{ competence: '2028-02', mode: 'indice', index: 'ipca', beforeCents: 1, accumulatedPercent: '-100', afterCents: 1 }, 'CONTRACT_ADJUSTMENT_INVALID'],
        [{ competence: '2028-02', mode: 'indice', index: 'ipca', beforeCents: 1, accumulatedPercent: '1000', afterCents: 1 }, 'CONTRACT_ADJUSTMENT_INVALID'],
        [{ competence: '28-02', mode: 'indice', index: 'ipca', beforeCents: 1, status: 'adiado' }, 'CONTRACT_ADJUSTMENT_INVALID'],
      ];
      for (const [input, code] of cases) {
        expect(await rejection(tx((t) => repository.insertAdjustmentOnce(t, scopeA, { contractId: contract.id, ...input } as unknown as ContractAdjustmentInput, 'sistema'))), JSON.stringify(input)).toBe(code);
      }
    });
  });
});
