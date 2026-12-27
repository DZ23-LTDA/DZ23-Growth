import type { Client } from 'pg';

type Scope = { tenantId: string; companyId: string };

/**
 * Processo registrado não se apaga pelo sistema. Só a limpeza do fim do teste desliga essa guarda, dentro de uma transação:
 * se algo falhar no meio, o ROLLBACK a devolve ligada. O escopo da empresa vale só para esta transação.
 */
export async function deleteLegalHolds(admin: Client, scopes: readonly Scope[], beforeCommit: () => Promise<void> = async () => undefined): Promise<void> {
  await admin.query('BEGIN');
  try {
    await admin.query('ALTER TABLE public.privacy_legal_holds DISABLE TRIGGER trg_privacy_legal_holds_guard');
    for (const { tenantId, companyId } of scopes) {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      await admin.query('DELETE FROM public.privacy_legal_holds WHERE tenant_id = $1', [tenantId]);
    }
    await beforeCommit();
    await admin.query('ALTER TABLE public.privacy_legal_holds ENABLE TRIGGER trg_privacy_legal_holds_guard');
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}
