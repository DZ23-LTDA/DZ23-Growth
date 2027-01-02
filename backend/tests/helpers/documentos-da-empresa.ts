import type { Client } from 'pg';

/** O que nasce quando a empresa vende, emite nota ou cobra. */
const TABELAS = ['sales_documents', 'pos_sales', 'pos_sale_integration_outbox', 'fiscal_documents', 'fiscal_auto_issue_pendings', 'fin_documents', 'fin_installments', 'fin_charges'] as const;
export type DocumentosDaEmpresa = Record<(typeof TABELAS)[number], number>;

/** Quantas linhas a empresa tem em cada tabela, de todas as unidades: compare antes e depois de uma ação que só conclui o que existe. */
export async function documentosDaEmpresa(admin: Client, scope: { tenantId: string; companyId: string }): Promise<DocumentosDaEmpresa> {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    await admin.query("SELECT set_config('dz23.business_unit_ids', COALESCE((SELECT string_agg(id::text, ',') FROM public.business_units WHERE tenant_id = $1 AND company_id = $2), ''), true)",
      [scope.tenantId, scope.companyId]);
    const contagem = {} as DocumentosDaEmpresa;
    for (const tabela of TABELAS) {
      const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${tabela} WHERE tenant_id::text = $1 AND company_id::text = $2`, [scope.tenantId, scope.companyId]);
      contagem[tabela] = rows[0]!.n;
    }
    return contagem;
  } finally {
    await admin.query('COMMIT');
  }
}
