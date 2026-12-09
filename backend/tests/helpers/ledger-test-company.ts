import type { Client } from 'pg';

/**
 * F3-C5: as integrações antigas que usavam o financeiro em JSON (adaptador da F2, removido no corte) passam a
 * usar o razão. O razão exige inquilino e empresa de verdade (ids uuid em `tenants`/`companies`) com os padrões
 * do financeiro (`f3_provision_finance_defaults`: plano de categorias, conta padrão, configurações). Aqui ficam a
 * criação e a limpeza (como migrador), na ordem que as FKs pedem: venda/contrato antes dos cadastros do razão.
 */
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

export async function createLedgerTestCompanies(admin: Client, tenantId: string, companyIds: readonly string[], label: string): Promise<void> {
  await admin.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, \'active\') ON CONFLICT (id) DO NOTHING',
    [tenantId, `tenant-${label}-${tenantId}`, `Inquilino ${label}`]);
  for (const companyId of companyIds) {
    await admin.query('INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, \'active\') ON CONFLICT (id) DO NOTHING',
      [companyId, tenantId, `company-${label}-${companyId}`, `Empresa ${label}`]);
    await admin.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [tenantId, companyId]);
  }
}

/**
 * Razão (títulos, parcelas, baixas, linhas) e vínculos de venda do inquilino; os gatilhos só-inserção ficam
 * desligados só aqui. Pagamentos de comissão e efeitos do PDV apontam para a parcela: a suíte apaga os dela antes.
 */
export async function deleteLedgerDataOfTenant(admin: Client, tenantId: string): Promise<void> {
  await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
  await admin.query('BEGIN');
  try {
    for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    // FKs adiadas do razão (ocorrência de recorrência, renegociação) deixam eventos pendentes: disparam antes do ALTER.
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

/** Cadastros do razão, empresas e inquilino (depois de apagar vendas, contratos e o razão do inquilino). */
export async function deleteLedgerTestCompanies(admin: Client, tenantId: string): Promise<void> {
  for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
    await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
  }
  for (let round = 0; round < 4; round += 1) {
    await admin.query('DELETE FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS child WHERE child.parent_id = c.id)', [tenantId])
      .catch(() => undefined);
  }
  await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
  await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
}
