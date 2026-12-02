import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

import type { DatabaseClient, DatabaseTransaction } from '../database/connection/client.js';
import { PosError } from '../pos/pos.errors.js';
import type { PosSalePayment, PosScope } from '../pos/pos.types.js';

type ScopedDatabaseClient = DatabaseClient | DatabaseTransaction;

type FinanceEffectInput = PosScope & {
  db: ScopedDatabaseClient;
  saleId: string;
  effectKey: string;
  payments: PosSalePayment[];
  total: number;
  actorId: string;
  clientId?: string | undefined;
};

const receivableMethods = new Set(['fiado', 'crediario']);

export class PosFinanceLedgerService {
  async recordSale(input: FinanceEffectInput): Promise<void> {
    if (await effectExists(input.db, input, input.effectKey)) return;
    assertAllocation(input.payments, input.total);
    const now = new Date();
    const { name: customer, partyId } = await resolveCustomer(input.db, input);

    for (const [paymentIndex, payment] of input.payments.entries()) {
      const ledgerId = randomUUID();
      const workspaceRecordId = randomUUID();
      const receivable = receivableMethods.has(payment.method);
      const status = receivable ? 'receivable' : 'paid';
      const financeStatus = receivable ? 'aberta' : 'paga';
      const data = {
        customer,
        // F2-F1: o título do PDV fica ligado à pessoa (ficha do cliente e valor em aberto do limite).
        ...(partyId ? { partyId } : {}),
        description: `Venda PDV ${input.saleId.slice(0, 8)} · ${payment.method}`,
        amount: payment.amount,
        status: financeStatus,
        dueAt: now.toISOString(),
        createdAt: now.toISOString(),
        direction: 'receber',
        origin: 'pdv',
        saleId: input.saleId,
        paymentMethod: payment.method,
        paymentIndex,
        installments: payment.installments ?? 1,
        effectKey: input.effectKey,
        ...(receivable ? {} : { paidAt: now.toISOString() }),
        events: [{ at: now.toISOString(), kind: receivable ? 'created' : 'paid', message: receivable ? 'Recebível criado pelo PDV' : 'Pagamento confirmado pelo PDV' }],
      };
      await input.db.execute(sql`
        INSERT INTO workspace_records (
          id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at
        ) VALUES (
          ${workspaceRecordId}::uuid, ${input.tenantId}, ${input.companyId}, 'finance',
          ${JSON.stringify(data)}::jsonb, ${input.actorId}, ${input.actorId}, ${now}, ${now}
        )
      `);
      await input.db.execute(sql`
        INSERT INTO pos_finance_ledger_entries (
          id, tenant_id, company_id, sale_id, workspace_record_id, movement_type,
          payment_index, payment_method, amount, status, effect_key, created_by, created_at
        ) VALUES (
          ${ledgerId}::uuid, ${input.tenantId}, ${input.companyId}, ${input.saleId}::uuid,
          ${workspaceRecordId}::uuid, 'pos_sale', ${paymentIndex}, ${payment.method},
          ${payment.amount}, ${status}, ${input.effectKey}, ${input.actorId}, ${now}
        )
      `);
    }
  }

  async reverseSale(input: FinanceEffectInput & { originalEffectKey: string; reason: string }): Promise<void> {
    if (await effectExists(input.db, input, input.effectKey)) return;
    const originals = await input.db.execute(sql`
      SELECT id::text, workspace_record_id::text, payment_index, payment_method, amount::text
      FROM pos_finance_ledger_entries
      WHERE tenant_id = ${input.tenantId}
        AND company_id = ${input.companyId}
        AND sale_id = ${input.saleId}::uuid
        AND effect_key = ${input.originalEffectKey}
        AND movement_type = 'pos_sale'
      ORDER BY payment_index
      FOR UPDATE
    `);
    if (originals.rows.length === 0) return;
    const now = new Date();

    for (const row of originals.rows) {
      const originalId = String(row.id);
      const recordId = String(row.workspace_record_id);
      const paymentIndex = Number(row.payment_index);
      const paymentMethod = String(row.payment_method);
      const amount = Number(row.amount);
      await input.db.execute(sql`
        UPDATE workspace_records
        SET data = jsonb_set(
          jsonb_set(data, '{status}', '"cancelada"'::jsonb, true),
          '{events}',
          COALESCE(data->'events', '[]'::jsonb) || ${JSON.stringify([{ at: now.toISOString(), kind: 'status', message: `Venda cancelada: ${input.reason}` }])}::jsonb,
          true
        ), updated_by = ${input.actorId}, updated_at = ${now}
        WHERE id = ${recordId}::uuid
          AND tenant_id = ${input.tenantId}
          AND company_id = ${input.companyId}
          AND resource = 'finance'
          AND deleted_at IS NULL
      `);
      await input.db.execute(sql`
        UPDATE pos_finance_ledger_entries
        SET status = 'reversed'
        WHERE id = ${originalId}::uuid
          AND tenant_id = ${input.tenantId}
          AND company_id = ${input.companyId}
      `);
      await input.db.execute(sql`
        INSERT INTO pos_finance_ledger_entries (
          id, tenant_id, company_id, sale_id, original_entry_id, movement_type,
          payment_index, payment_method, amount, status, effect_key, created_by, created_at
        ) VALUES (
          ${randomUUID()}::uuid, ${input.tenantId}, ${input.companyId}, ${input.saleId}::uuid,
          ${originalId}::uuid, 'pos_reversal', ${paymentIndex}, ${paymentMethod},
          ${-amount}, 'reversed', ${input.effectKey}, ${input.actorId}, ${now}
        )
      `);
    }
  }
}

/**
 * F2-F1: o nome do cliente no título vem do cadastro de pessoas (`parties`, B1). Os contatos antigos
 * foram copiados com o MESMO id (E3), então o `clientId` do PDV continua valendo. Sem cliente:
 * "Consumidor final"; id que não é pessoa desta empresa: "Cliente não localizado" (sem vínculo).
 */
async function resolveCustomer(db: ScopedDatabaseClient, input: FinanceEffectInput): Promise<{ name: string; partyId?: string }> {
  if (!input.clientId) return { name: 'Consumidor final' };
  if (!UUID_PATTERN.test(input.clientId)) return { name: 'Cliente não localizado' };
  const result = await db.execute(sql`
    SELECT id::text AS party_id, name AS customer_name
    FROM public.parties
    WHERE tenant_id = ${input.tenantId}
      AND company_id = ${input.companyId}
      AND id = ${input.clientId}::uuid
      AND deleted_at IS NULL
    LIMIT 1
  `);
  const row = result.rows[0];
  const name = row?.customer_name;
  if (typeof name !== 'string' || !name.trim()) return { name: 'Cliente não localizado' };
  const partyId = row?.party_id;
  return typeof partyId === 'string' ? { name: name.trim(), partyId } : { name: name.trim() };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

async function effectExists(db: ScopedDatabaseClient, scope: PosScope, effectKey: string): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT 1 FROM pos_finance_ledger_entries
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND effect_key = ${effectKey}
    LIMIT 1
  `);
  return result.rows.length > 0;
}

function assertAllocation(payments: PosSalePayment[], total: number): void {
  const allocated = payments.reduce((sum, payment) => sum + payment.amount, 0);
  if (Math.abs(allocated - total) > 0.01) {
    throw new PosError('POS_FINANCE_ALLOCATION_MISMATCH', 'Payment allocation must match the sale total.', 409);
  }
}
