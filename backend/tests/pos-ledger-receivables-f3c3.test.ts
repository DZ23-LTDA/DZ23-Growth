import { randomUUID } from 'node:crypto';

import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivablesPort } from '../api/src/sales/index.js';

/*
 * F3-C3: depois da cópia do legado (a parcela herda o id do título antigo e o efeito do PDV ganha
 * fin_installment_id), as parcelas da venda do PDV para a comissão "por recebimento" vêm SÓ do razão: a
 * leitura não junta mais workspace_records. Linha antiga que não migrou (sem parcela) conta como cancelada
 * (não libera comissão) — ela está no relatório do que não migrou.
 * F5-D3: a leitura passa a usar só `pos_finance_ledger_entries.amount_cents` (o texto do bigint, sem `Number` de reais).
 */
describe('F3-C3: withPosLedgerReceivables sem o título antigo', () => {
  const scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const saleId = randomUUID();
  const posSaleId = randomUUID();
  const installment = randomUUID();
  const oldRecord = randomUUID();

  it('lê só fin_installments: parcela paga libera; linha sem parcela (não migrada) fica cancelada; nenhum SQL toca workspace_records', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [{ id: saleId, internal_notes: posMirrorMarker(posSaleId) }] })
      .mockResolvedValueOnce({ rows: [
        { sale_id: posSaleId, payment_index: 0, record_id: null, amount_cents: '5000', installment_id: installment, installment_status: 'paga', installment_amount_cents: '5000',
          installment_paid_cents: '5000', installment_due_date: '2026-11-25' },
        { sale_id: posSaleId, payment_index: 1, record_id: oldRecord, amount_cents: '3000', installment_id: null, installment_status: null, installment_amount_cents: null,
          installment_paid_cents: null, installment_due_date: null },
      ] })
      // FIX-O19B (T-O18-02): o fuso da empresa, lido na mesma transação para o "hoje" (regra de vencida do Financeiro).
      .mockResolvedValueOnce({ rows: [{ timezone: 'America/Sao_Paulo' }] });
    const tx = { execute } as unknown as DatabaseTransaction;
    const real = { statusForSale: async () => [] } as unknown as ReceivablesPort<DatabaseTransaction>;
    const port = withPosLedgerReceivables(real, {} as DatabaseService);

    const statuses = await port.statusForSale(scope, saleId, tx);

    expect(statuses).toEqual([
      { installment: 1, receivableId: installment, status: 'paga', amountCents: 5000, paidCents: 5000, dueDate: '2026-11-25' },
      expect.objectContaining({ installment: 2, receivableId: oldRecord, status: 'cancelada', amountCents: 3000, paidCents: 0 }),
    ]);
    const statements = execute.mock.calls.map((call) => new PgDialect().sqlToQuery(call[0] as SQL).sql).join('\n');
    expect(statements).not.toContain('workspace_records');
    // F5-D3: lê só as colunas em centavos (a coluna antiga em reais `e.amount` não aparece mais).
    expect(statements).toContain('e.amount_cents::text AS amount_cents');
    expect(statements).not.toMatch(/e\.amount(?!_cents)/u);
  });
});
