import { randomUUID } from 'node:crypto';

import type { Client } from 'pg';

/**
 * Grava no Postgres uma venda SINTETICA concluída no caixa (terminal, turno fechado e venda), para a nota que nasce do espelho dela.
 * `recordedAt` é a hora do registro no servidor, que dá o dia da venda: fixa, para o teste valer em qualquer dia do calendário.
 */
export async function insertPosSale(admin: Client, scope: { tenantId: string; companyId: string }, saleId: string, totalCents: number, recordedAt = '2026-12-10T14:00:00.000Z'): Promise<void> {
  const terminal = randomUUID();
  const register = randomUUID();
  await admin.query('BEGIN');
  await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
  await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, $4, $4, 'teste', 'teste')`,
    [terminal, scope.tenantId, scope.companyId, `CX-${terminal.slice(0, 8).toUpperCase()}`]);
  await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at) VALUES ($1, $2, $3, $4, 'Operadora SINTETICO', 'fechado', 0, $5)`,
    [register, scope.tenantId, scope.companyId, terminal, recordedAt]);
  await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status, created_at) VALUES ($1, $2, $3, $4, 0, $5, $5, 'concluida', $6)`,
    [saleId, scope.tenantId, scope.companyId, register, totalCents, recordedAt]);
  await admin.query('COMMIT');
}

/** Tabelas de `insertPosSale`, na ordem de apagar. */
export const POS_SALE_TABLES = ['pos_sales', 'pos_cash_registers', 'pos_terminals'] as const;
