/**
 * F2-FIX13: os botões do caixa seguem a regra do servidor (F1-FIX13): abrir caixa pede `pos.create`;
 * fechar e reabrir pedem `pos.edit`.
 */
export function posRegisterAccess(can: (resource: "pos", action?: "create" | "edit") => boolean): { canOpen: boolean; canClose: boolean; canReopen: boolean } {
  return { canOpen: can("pos", "create"), canClose: can("pos", "edit"), canReopen: can("pos", "edit") };
}
