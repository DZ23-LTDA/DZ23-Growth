import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import type { PosError } from '../api/src/pos/pos.errors.js';

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  companyId: '22222222-2222-4222-8222-222222222222',
  saleId: '33333333-3333-4333-8333-333333333333',
  actorId: '44444444-4444-4444-8444-444444444444',
};

function compiled(statement: unknown): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(statement as SQL);
}

describe('PosFinanceLedgerService', () => {
  it('records paid and receivable payments with scoped finance entries', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ party_id: '55555555-5555-4555-8555-555555555555', customer_name: 'Cliente Teste' }] })
      .mockResolvedValue({ rows: [] });
    const service = new PosFinanceLedgerService();

    await service.recordSale({
      ...scope,
      db: { execute } as never,
      effectKey: 'sale:completed',
      clientId: '55555555-5555-4555-8555-555555555555',
      total: 150,
      payments: [
        { method: 'pix', amount: 50 },
        { method: 'crediario', amount: 100, installments: 2 },
      ],
    });

    expect(execute).toHaveBeenCalledTimes(6);
    const contactLookup = compiled(execute.mock.calls[1]![0]);
    const paidRecord = compiled(execute.mock.calls[2]![0]);
    const paidLedger = compiled(execute.mock.calls[3]![0]);
    const receivableRecord = compiled(execute.mock.calls[4]![0]);
    const receivableLedger = compiled(execute.mock.calls[5]![0]);
    // F2-F1: o nome do cliente no título vem do cadastro de pessoas (parties), não mais de contacts.
    expect(contactLookup.sql).toContain('FROM public.parties');
    expect(contactLookup.sql).not.toContain("resource = 'contacts'");
    expect(paidRecord.params.join(' ')).toContain('"partyId":"55555555-5555-4555-8555-555555555555"');
    expect(contactLookup.params).toEqual(expect.arrayContaining([scope.tenantId, scope.companyId, '55555555-5555-4555-8555-555555555555']));
    expect(paidRecord.params.join(' ')).toContain('Cliente Teste');
    expect(paidRecord.params.join(' ')).toContain('"paidAt"');
    expect(paidLedger.params).toEqual(expect.arrayContaining(['pix', 'paid', 'sale:completed']));
    expect(receivableRecord.params.join(' ')).not.toContain('"paidAt"');
    expect(receivableLedger.params).toEqual(expect.arrayContaining(['crediario', 'receivable', 'sale:completed']));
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
    const service = new PosFinanceLedgerService();

    await service.recordSale({
      ...scope,
      db: { execute } as never,
      effectKey: 'sale:missing-contact',
      clientId: '55555555-5555-4555-8555-555555555555',
      total: 20,
      payments: [{ method: 'dinheiro', amount: 20 }],
    });

    const financeRecord = compiled(execute.mock.calls[2]![0]);
    expect(financeRecord.params.join(' ')).toContain('Cliente não localizado');
    expect(financeRecord.params.join(' ')).not.toContain('55555555-5555-4555-8555-555555555555');
  });

  it('reverses every original entry and records a negative compensating movement', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{
        id: '55555555-5555-4555-8555-555555555555',
        workspace_record_id: '66666666-6666-4666-8666-666666666666',
        payment_index: 0,
        payment_method: 'pix',
        amount: '75.50',
      }] })
      .mockResolvedValue({ rows: [] });
    const service = new PosFinanceLedgerService();

    await service.reverseSale({
      ...scope,
      db: { execute } as never,
      effectKey: 'sale:reversed',
      originalEffectKey: 'sale:completed',
      reason: 'Venda cancelada pelo operador',
      total: 75.5,
      payments: [{ method: 'pix', amount: 75.5 }],
    });

    expect(execute).toHaveBeenCalledTimes(5);
    const recordUpdate = compiled(execute.mock.calls[2]![0]);
    const ledgerUpdate = compiled(execute.mock.calls[3]![0]);
    const reversal = compiled(execute.mock.calls[4]![0]);
    expect(recordUpdate.params.join(' ')).toContain('Venda cancelada pelo operador');
    expect(ledgerUpdate.params).toContain('55555555-5555-4555-8555-555555555555');
    expect(reversal.sql).toContain("'pos_reversal'");
    expect(reversal.params).toEqual(expect.arrayContaining([
      '55555555-5555-4555-8555-555555555555',
      -75.5,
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
