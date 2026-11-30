/**
 * F0-D6e (item 5 das auditorias da D6d): a limpeza da cota de armazenamento (devolver ou
 * reconfirmar) roda depois de outro erro ou depois de o recurso ficar pronto. Se ela mesma
 * falhar, não pode esconder o erro original nem derrubar o sucesso: fica registrada.
 */
export type QuotaCleanupLogger = { error(payload: Record<string, unknown>, message: string): void };

/** Só nome e código do erro (a mensagem pode trazer dado do provedor ou do banco). */
export function logQuotaCleanupFailure(
  logger: QuotaCleanupLogger | undefined,
  event: string,
  resource: { tenantId: string; companyId: string; resourceKey: string },
  error: unknown,
): void {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code.slice(0, 80)
    : undefined;
  logger?.error({
    event,
    tenantId: resource.tenantId,
    companyId: resource.companyId,
    resourceKey: resource.resourceKey,
    errorName: error instanceof Error ? error.name : typeof error,
    ...(code ? { errorCode: code } : {}),
  }, 'storage quota cleanup failed');
}

/**
 * F0-D6f (DeepSeek D6e): a reconfirmação de recurso pronto que falhou não fica só no log —
 * vira evento reconciliável em billing_events (ids e código). Se até isso falhar, fica no log.
 */
export async function reportQuotaReconfirmFailure(
  quota: { recordReconcileNeeded?(input: { tenantId: string; companyId: string; resourceKey: string; reasonCode: string }): Promise<void> } | undefined,
  logger: QuotaCleanupLogger | undefined,
  event: string,
  resource: { tenantId: string; companyId: string; resourceKey: string },
  error: unknown,
): Promise<void> {
  logQuotaCleanupFailure(logger, event, resource, error);
  try {
    await quota?.recordReconcileNeeded?.({ ...resource, reasonCode: 'STORAGE_QUOTA_RECONFIRM_FAILED' });
  } catch (recordError) {
    logQuotaCleanupFailure(logger, `${event}_record_failed`, resource, recordError);
  }
}
