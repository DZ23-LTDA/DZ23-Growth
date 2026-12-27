import { ResponsibleLine, SendingBadge } from "@/features/charges/SendingInfo";

import type { FiscalEventSending } from "./api";

const NOTE: Record<FiscalEventSending["action"], Record<"enviando" | "nao_saiu" | "incerto", string>> = {
  cancelar: {
    enviando: "O pedido de cancelamento está sendo enviado ao emissor. A nota vale até a confirmação. Não precisa pedir de novo.",
    nao_saiu: "O cancelamento não foi feito: a nota continua valendo. Veja o motivo no histórico e tente de novo.",
    incerto: "O emissor não confirmou o cancelamento. O pedido segue em conferência: não precisa pedir de novo. Confira a nota no site da SEFAZ ou da prefeitura e use Reconsultar.",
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

/** Quando o motivo já diz o que houve, ele vem no lugar da frase geral. */
const REASON: Record<string, string> = {
  FISCAL_CCE_NOT_ALLOWED: "A carta não foi enviada: a nota não estava mais autorizada.",
  FISCAL_VOID_RANGE_HAS_DOCUMENT: "O pedido não foi enviado: um dos números já foi usado em uma nota.",
};

/** O que acontece com o último pedido ao emissor, o que a pessoa faz e com quem está a pendência. Confirmado, ou sem pedido: nada. */
export function EventSendingInfo({ sending }: { sending: FiscalEventSending | null | undefined }) {
  if (!sending || sending.state === "enviado") return null;
  return (
    <div className="space-y-1">
      <SendingBadge state={sending.state} />
      <p>{(sending.state === "nao_saiu" && sending.code && REASON[sending.code]) || NOTE[sending.action][sending.state]}</p>
      {sending.state === "enviando" ? null : <ResponsibleLine id={sending.responsibleId} />}
    </div>
  );
}