import { ResponsibleLine, SendingBadge } from "@/features/charges/SendingInfo";

import type { FiscalEventSending } from "./api";

const NOTE: Record<FiscalEventSending["action"], Record<"enviando" | "nao_saiu" | "incerto", string>> = {
  cancelar: {
    enviando: "O pedido de cancelamento está sendo enviado ao emissor. A nota vale até a confirmação. Não precisa pedir de novo.",
    nao_saiu: "O cancelamento não foi feito: a nota continua valendo. Veja o motivo no histórico e tente de novo.",
    incerto: "O emissor não confirmou o cancelamento. Confira a nota no site da SEFAZ ou da prefeitura e use Reconsultar antes de pedir de novo.",
  },
  corrigir: {
    enviando: "A carta está sendo enviada ao emissor. Não precisa enviar outra.",
    nao_saiu: "Esta carta não foi registrada e não vale. Confira o motivo e envie outra.",
    incerto: "O emissor não confirmou esta carta. Confira a nota no site da SEFAZ antes de enviar outra.",
  },
  inutilizar: {
    enviando: "O pedido está sendo enviado ao emissor. Não precisa pedir de novo.",
    nao_saiu: "Os números não foram inutilizados. Confira o motivo e tente de novo.",
    incerto: "O emissor não confirmou a inutilização. Confira os números no site da SEFAZ antes de pedir de novo.",
  },
  manifestar: {
    enviando: "A manifestação está sendo enviada ao emissor. Não precisa manifestar de novo.",
    nao_saiu: "A manifestação não foi feita. Confira o motivo e tente de novo.",
    incerto: "O emissor não confirmou a manifestação. Confira a nota no site da SEFAZ antes de tentar de novo.",
  },
};

/** O que acontece com o último pedido ao emissor, o que a pessoa faz e com quem está a pendência. Confirmado, ou sem pedido: nada. */
export function EventSendingInfo({ sending }: { sending: FiscalEventSending | null | undefined }) {
  if (!sending || sending.state === "enviado") return null;
  return (
    <div className="space-y-1">
      <SendingBadge state={sending.state} />
      <p>{NOTE[sending.action][sending.state]}</p>
      {sending.state === "enviando" ? null : <ResponsibleLine id={sending.responsibleId} />}
    </div>
  );
}