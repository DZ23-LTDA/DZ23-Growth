import { toast } from "sonner";

import type { ChargeCancellation } from "./api";

/**
 * F3-I1 — o que dizer da cobrança da parcela depois de reprogramar, excluir ou renegociar (E1/B5):
 * - `cancelada`: a cobrança foi cancelada junto (confirmação);
 * - `encerrada`: informativo — era uma tentativa sem resposta do provedor, já resolvida; NÃO é erro;
 * - `falhou`: a parcela mudou, mas a cobrança continua viva no provedor — avisar para cancelar em Cobranças.
 */
export function notifyChargeOutcomes(charges: readonly ChargeCancellation[], done: string): void {
  const cancelled = charges.filter((charge) => charge.status === "cancelada").length;
  const closed = charges.filter((charge) => charge.status === "encerrada");
  const sending = charges.filter((charge) => charge.code === "CHARGE_BEING_SENT");
  const alive = charges.filter((charge) => charge.status === "falhou" && charge.code !== "CHARGE_BEING_SENT");
  toast.success(cancelled > 0 ? `${done} ${cancelled === 1 ? "A cobrança da parcela foi cancelada." : `${cancelled} cobranças foram canceladas.`}` : done);
  if (closed.length > 0) {
    toast.info(closed.length === 1
      ? "Havia uma tentativa de cobrança sem resposta do banco; ela foi encerrada. Como não havia cobrança viva, não havia o que cancelar."
      : `${closed.length} tentativas de cobrança sem resposta do banco foram encerradas. Como não havia cobrança viva, não havia o que cancelar.`);
  }
  if (sending.length > 0) {
    toast.warning("A parcela foi alterada enquanto a cobrança dela era enviada ao banco. O sistema cancela a cobrança assim que o banco responder. Confira em Cobranças.", { duration: 12_000 });
  }
  if (alive.length > 0) {
    toast.warning(
      alive.length === 1
        ? "A parcela foi alterada, mas a cobrança dela continua ativa no banco. Cancele a cobrança em Cobranças para o cliente não pagar o valor antigo."
        : `${alive.length} parcelas foram alteradas, mas as cobranças delas continuam ativas no banco. Cancele em Cobranças para o cliente não pagar o valor antigo.`,
      { duration: 12_000 },
    );
  }
}

/** Parcelas cuja cobrança continua viva (para a tela destacar o aviso depois do toast). */
export function aliveCharges(charges: readonly ChargeCancellation[]): ChargeCancellation[] {
  return charges.filter((charge) => charge.status === "falhou");
}
