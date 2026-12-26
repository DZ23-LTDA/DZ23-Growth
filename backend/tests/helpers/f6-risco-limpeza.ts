import { adminCompanyScope, cleanupEstoqueTenant } from './f5-estoque-integracao.js';

import type { Client } from 'pg';

/**
 * FIX-F6-RISCO: apaga tudo do inquilino do teste. As tabelas de `first` (que apontam vendas, contas ou o caixa) saem antes, na ordem dada,
 * com os gatilhos de só-inserção desligados só na transação; o resto é da limpeza comum. Erro SOBE: sobra de um teste derruba o ciclo de
 * migração de outro.
 */
export async function cleanupTenant(admin: Client, tenantId: string, companies: readonly string[], first: readonly string[]): Promise<void> {
  await admin.query('BEGIN');
  try {
    for (const table of first) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    for (const companyId of companies) {
      await adminCompanyScope(admin, { tenantId, companyId }, true);
      const units = await admin.query<{ id: string }>('SELECT id::text AS id FROM public.business_units WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId]);
      await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [units.rows.map((row) => row.id).join(',')]);
      for (const table of first) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId]);
    }
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    for (const table of first) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  await cleanupEstoqueTenant(admin, tenantId, [...companies]);
}