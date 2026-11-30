/**
 * Cota de armazenamento do plano vista pelos serviços de arquivo (F0-D6c).
 *
 * Reserva no pedido de upload (com validade: a URL assinada + folga), confirma
 * quando o upload termina e devolve na falha e na exclusão. Reservar ou
 * devolver o mesmo recurso de novo não muda o total. A implementação é a cota
 * do plano (PlanLimitService), ligada pelos plugins de assets e documentos.
 */
export type StorageQuotaResource = { tenantId: string; companyId: string; resourceKey: string };
/** F0-D6f: confirmação normal, ou forçada com a guarda obrigatória (simétrica ao `unless`). */
export type StorageForcedConfirm = { force?: false; onlyIf?: undefined } | { force: true; onlyIf: () => Promise<boolean> };

export interface StorageQuotaPort {
  reserve(input: StorageQuotaResource & { bytes: number; expiresAt: Date }): Promise<void>;
  /**
   * `force` (F0-D6e): reconfirmação de recurso que já ficou pronto — reocupa sem conferir
   * o limite (a cota foi conferida na primeira confirmação; uma devolução concorrente não
   * pode deixar arquivo pronto fora da conta).
   * F0-D6f: `force` exige `onlyIf`, que roda dentro da trava de armazenamento: só reocupa se
   * o recurso continua pronto (uma exclusão concorrente não deixa cota fantasma). Só tem
   * efeito se a reserva foi devolvida; reserva que ainda conta é só marcada confirmada.
   */
  confirm(input: StorageQuotaResource & { bytes: number } & StorageForcedConfirm): Promise<void>;
  /** `unless` (F0-D6e) roda dentro da trava de armazenamento; true = não devolve. */
  release(input: StorageQuotaResource & { unless?: () => Promise<boolean> }): Promise<void>;
  /**
   * F0-D6f (DeepSeek D6e): a reconfirmação de um recurso pronto falhou — a conta pode ter
   * ficado abaixo do real. Fica registrado para reconciliação (só ids e código, sem dados).
   */
  recordReconcileNeeded?(input: StorageQuotaResource & { reasonCode: string }): Promise<void>;
}

/** Folga além da validade da URL assinada antes de a reserva não confirmada vencer. */
export const STORAGE_RESERVATION_GRACE_SECONDS = 10 * 60;
