import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { PosFinanceLedgerService, PostgresPosFinanceStore } from '../api/src/finance/pos-finance-ledger.service.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PosError } from '../api/src/pos/pos.errors.js';

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  companyId: '22222222-2222-4222-8222-222222222222',
  saleId: '33333333-3333-4333-8333-333333333333',
  actorId: '44444444-4444-4444-8444-444444444444',
};

/** Cliente falso para conferir o SQL do Postgres (só `execute`). */
function fakeDb(execute: ReturnType<typeof vi.fn>): DatabaseTransaction {
  return { execute } as unknown as DatabaseTransaction;
}

function compiled(statement: unknown): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(statement as SQL);
}

describe('PosFinanceLedgerService', () => {
  // F3-C2: o título do PDV agora nasce no razão (pos-finance-ledger-f3.test.ts e a integração
  // f3-comissao-pdv-razao); aqui fica o SQL dos efeitos do PDV no Postgres (pessoa e vínculo com a parcela).
  it('records the POS effect with the ledger installment and reads the customer from parties (scoped)', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [{ party_id: '55555555-5555-4555-8555-555555555555', customer_name: 'Cliente Teste' }] })
      .mockResolvedValue({ rows: [] });
    const store = new PostgresPosFinanceStore();

    const customer = await store.resolveCustomer(fakeDb(execute), scope, '55555555-5555-4555-8555-555555555555');
    await store.insertEntry(fakeDb(execute), scope, {
      id: '77777777-7777-4777-8777-777777777777', saleId: scope.saleId, originalEntryId: null, workspaceRecordId: null,
      finInstallmentId: '88888888-8888-4888-8888-888888888888', movementType: 'pos_sale', paymentIndex: 1, paymentMethod: 'crediario', amount: 100,
      status: 'receivable', effectKey: 'sale:completed', createdBy: scope.actorId,
    }, new Date('2027-03-12T15:00:00Z'));

    expect(customer).toEqual({ name: 'Cliente Teste', partyId: '55555555-5555-4555-8555-555555555555' });
    const contactLookup = compiled(execute.mock.calls[0]![0]);
    // F2-F1: o nome do cliente no título vem do cadastro de pessoas (parties), não mais de contacts.
    expect(contactLookup.sql).toContain('FROM public.parties');
    expect(contactLookup.sql).not.toContain("resource = 'contacts'");
    expect(contactLookup.params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId, '55555555-5555-4555-8555-555555555555']));
    const entry = compiled(execute.mock.calls[1]![0]);
    expect(entry.sql).toContain('fin_installment_id');
    expect(entry.sql).not.toContain('workspace_records');
    expect(entry.params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId, '88888888-8888-4888-8888-888888888888', 'crediario', 'receivable', 'sale:completed']));
  });

  it('is idempotent and rejects an invalid payment allocation', async () => {
    const service = new PosFinanceLedgerService();
    const duplicateExecute = vi.fn().mockResolvedValue({ rows: [{ exists: 1 }] });

    await service.recordSale({
      ...scope,
      db: { execute: duplicateExecute } as never,
      effectKey: 'sale:duplicate',
      total: 10,
      payments: [{ method: 'dinheiro', amount: 10 }],
    });

    expect(duplicateExecute).toHaveBeenCalledTimes(1);

    const invalidExecute = vi.fn().mockResolvedValue({ rows: [] });
    await expect(service.recordSale({
      ...scope,
      db: { execute: invalidExecute } as never,
      effectKey: 'sale:invalid-allocation',
      total: 10,
      payments: [{ method: 'dinheiro', amount: 9.98 }],
    })).rejects.toMatchObject<Partial<PosError>>({ code: 'POS_FINANCE_ALLOCATION_MISMATCH', statusCode: 409 });
    expect(invalidExecute).toHaveBeenCalledTimes(1);
  });

  it('uses a safe label when a linked contact no longer exists', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const store = new PostgresPosFinanceStore();

    const customer = await store.resolveCustomer(fakeDb(execute), scope, '55555555-5555-4555-8555-555555555555');
    expect(customer).toEqual({ name: 'Cliente não localizado' });
    expect(await store.resolveCustomer(fakeDb(execute), scope, 'nao-e-uuid')).toEqual({ name: 'Cliente não localizado' });
    expect(await store.resolveCustomer(fakeDb(execute), scope, undefined)).toEqual({ name: 'Consumidor final' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('locks the original entries, marks them reversed and records a negative compensating movement', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [{
        id: '55555555-5555-4555-8555-555555555555',
        sale_id: scope.saleId,
        workspace_record_id: '66666666-6666-4666-8666-666666666666',
        fin_installment_id: null,
        payment_index: 0,
        payment_method: 'pix',
        amount: '75.50',
        status: 'paid',
        effect_key: 'sale:completed',
        created_by: scope.actorId,
      }] })
      .mockResolvedValue({ rows: [] });
    const store = new PostgresPosFinanceStore();

    const [original] = await store.lockSaleEntries(fakeDb(execute), scope, scope.saleId, 'sale:completed');
    await store.markReversed(fakeDb(execute), scope, original!.id);
    await store.insertEntry(fakeDb(execute), scope, { ...original!, id: '99999999-9999-4999-8999-999999999999', originalEntryId: original!.id,
      movementType: 'pos_reversal', amount: -original!.amount, status: 'reversed', effectKey: 'sale:reversed' }, new Date());

    expect(original).toMatchObject({ amount: 75.5, workspaceRecordId: '66666666-6666-4666-8666-666666666666', finInstallmentId: null, paymentMethod: 'pix' });
    const lock = compiled(execute.mock.calls[0]![0]);
    expect(lock.sql).toContain('FOR UPDATE');
    expect(lock.params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId, scope.saleId, 'sale:completed']));
    // F3-C3: o título antigo não é mais atualizado (o legado foi migrado para o razão).
    expect('cancelLegacyRecord' in store).toBe(false);
    expect(execute.mock.calls.map((call) => compiled(call[0]).sql).join(' ')).not.toContain('workspace_records');
    const ledgerUpdate = compiled(execute.mock.calls[1]![0]);
    expect(ledgerUpdate.params).toContain('55555555-5555-4555-8555-555555555555');
    const reversal = compiled(execute.mock.calls[2]![0]);
    expect(reversal.params).toEqual(expect.arrayContaining([
      '55555555-5555-4555-8555-555555555555',
      'pos_reversal',
      -7550, // F5-L1: grava só amount_cents (a coluna em reais é só leitura); -R$ 75,50 = -7550 centavos
      'sale:reversed',
    ]));
  });

  it('does not create a reversal when the original effect does not exist', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const service = new PosFinanceLedgerService();

    await service.reverseSale({
      ...scope,
      db: { execute } as never,
      effectKey: 'sale:missing-reversal',
      originalEffectKey: 'sale:missing',
      reason: 'Original inexistente',
      total: 10,
      payments: [{ method: 'pix', amount: 10 }],
    });

    expect(execute).toHaveBeenCalledTimes(2);
  });
});
