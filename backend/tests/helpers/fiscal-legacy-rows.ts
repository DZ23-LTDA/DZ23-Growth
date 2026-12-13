/**
 * F4-L1: o banco recusa nota nova pelo caminho antigo (gatilho `trg_fiscal_documents_l1_cut`, migração 20261210001430).
 * Os testes que precisam de uma nota ANTIGA (gravada antes do corte, `model_version` 1) gravam a linha como o migrador,
 * numa transação com SÓ esse gatilho desligado. A trava exclusiva do ALTER TABLE vale até o COMMIT: nenhuma outra sessão
 * vê o gatilho desligado. O gatilho de guarda (estado canônico pelo mapeamento) e os demais rodam normalmente.
 */
export interface MigratorConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export async function asPreCutLegacy<T>(migrator: MigratorConnection, work: () => Promise<T>): Promise<T> {
  await migrator.query('BEGIN');
  try {
    await migrator.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER trg_fiscal_documents_l1_cut');
    const result = await work();
    await migrator.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER trg_fiscal_documents_l1_cut');
    await migrator.query('COMMIT');
    return result;
  } catch (error) {
    await migrator.query('ROLLBACK');
    throw error;
  }
}
