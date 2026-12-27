import { formatDayOrInstant, formatInstant, type InstantZone } from "@/lib/instante";
import { brl, dateBr, parseMoneyCents } from "@/features/finance/format";

import type { ChargeKind, ChargeLeftover, ChargeListItem, ChargeSending, ChargeStatus, ChargeView, DunningMessage, MandateFrequency, MandateStatus, UnappliedResolution } from "./api";

export { brl, dateBr, parseMoneyCents };

/** "07/12/2026" de uma data AAAA-MM-DD ou de um instante ISO (no fuso da empresa). */
export const dayBr = (value: string | null | undefined, zone: InstantZone): string => formatDayOrInstant(value, zone);

/** "07/12/2026 12:00" no fuso da empresa. */
export const dayTimeBr = (value: string | null | undefined, zone: InstantZone): string => formatInstant(value, zone);

/** Só o primeiro nome (é o que a página pública mostra e o que a mensagem usa). */
export function firstNameOf(name: string): string {
  return name.trim().split(/\s+/u)[0] ?? "";
}

export const KIND_LABEL: Record<ChargeKind, string> = {
  boleto_pix: "Boleto com Pix",
  pix: "Pix",
  cartao_link: "Cartão por link",
  pix_automatico: "Pix Automático",
};

/** Opções do "Cobrar" (o Pix Automático é pedido no contrato, não aqui). */
export const CREATE_OPTIONS: ReadonlyArray<{ kind: Exclude<ChargeKind, "pix_automatico">; title: string; help: string }> = [
  { kind: "boleto_pix", title: "Boleto com Pix", help: "O cliente paga pelo código de barras ou pelo Pix, no mesmo documento." },
  { kind: "pix", title: "Pix", help: "QR Code e Pix copia e cola. O dinheiro cai na hora." },
  { kind: "cartao_link", title: "Link de cartão (até 12x)", help: "O cliente abre o link e paga no cartão de crédito, à vista ou parcelado." },
];

export const STATUS_LABEL: Record<ChargeStatus, string> = {
  criando: "Aguardando confirmação do banco",
  ativa: "Ativa",
  paga: "Paga",
  cancelada: "Cancelada",
  expirada: "Expirada",
  falhou: "Não gerada",
  encerrada: "Encerrada",
};

/** Frase curta de apoio por situação (a que explica o que aconteceu); `null` = nada a explicar. */
export function statusNote(charge: Pick<ChargeView, "status" | "failureMessage" | "cancelReason"> & Partial<Pick<ChargeView, "failureCode" | "outcomeUncertain" | "sending">>): string | null {
  switch (charge.status) {
    case "criando": return "O banco ainda não confirmou. Atualize em alguns minutos: nada é cobrado em dobro.";
    case "encerrada": return "Era uma tentativa sem resposta do banco, já resolvida. Não há cobrança viva.";
    case "falhou":
      if (paidInReview(charge)) return "O cliente já pagou esta cobrança.";
      // Criada com outro valor, ou paga e já resolvida: o banco gerou a cobrança, e a mensagem conta o que houve.
      if (charge.failureMessage && (charge.failureCode === "CHARGE_AMOUNT_MISMATCH" || charge.sending?.state === "enviado")) return charge.failureMessage;
      if (charge.outcomeUncertain) return charge.failureMessage ? `O banco não confirmou a cobrança: ${charge.failureMessage}` : "O banco não confirmou a cobrança.";
      return charge.failureMessage ? `O banco não gerou a cobrança: ${charge.failureMessage}` : "O banco não gerou a cobrança.";
    case "cancelada": return charge.cancelReason ? `Motivo: ${charge.cancelReason}` : null;
    case "expirada": return "O prazo de pagamento acabou. Gere de novo com outro vencimento.";
    default: return null;
  }
}

/** Cobranças que ainda podem ser pagas ou estão para ser confirmadas pelo banco. */
export const isOpenCharge = (status: ChargeStatus): boolean => status === "ativa" || status === "criando";
export const isClosedCharge = (status: ChargeStatus): boolean => !isOpenCharge(status) && status !== "paga";

export const TAB_STATUSES = {
  ativas: ["ativa", "criando"],
  pagas: ["paga"],
  encerradas: ["cancelada", "expirada", "falhou", "encerrada"],
} as const satisfies Record<string, readonly ChargeStatus[]>;

export const SENDING_LABEL: Record<ChargeSending["state"], string> = {
  enviando: "Enviando",
  enviado: "Enviado",
  nao_saiu: "Não saiu",
  incerto: "Sem confirmação",
};

/** " às 14:35", com o dia quando não é hoje (no fuso da empresa); "" quando não há hora, ou ela já passou. */
function nextCheckTime(sending: ChargeSending, zone: InstantZone): string {
  if (!sending.nextCheckAt || Date.parse(sending.nextCheckAt) <= Date.now()) return "";
  const at = dayTimeBr(sending.nextCheckAt, zone);
  const today = dayBr(new Date().toISOString(), zone);
  return at.startsWith(today) ? ` às ${at.slice(today.length).trim()}` : ` em ${at}`;
}

/** O que está acontecendo com o último envio e o que a pessoa faz; `null` = nada a explicar. */
export function sendingNote(charge: Pick<ChargeView, "status" | "sending">, zone: InstantZone): string | null {
  const { sending } = charge;
  if (!sending || sending.state === "enviado") return null;
  const waiting = sending.state === "enviando" && sending.nextCheckAt !== undefined;
  const when = nextCheckTime(sending, zone);
  const live = charge.status === "ativa";
  switch (sending.action) {
    case "gerar":
      if (waiting) return `O banco não respondeu a este pedido. Vamos conferir de novo${when || " em instantes"}: se a cobrança não estiver lá, ela é enviada outra vez. Não precisa gerar outra.`;
      if (sending.state === "enviando") return "A cobrança está sendo enviada ao banco. Não precisa gerar outra.";
      if (sending.code === "INSTALLMENT_NOT_CHARGEABLE") return "Nada foi cobrado: a parcela foi paga, cancelada ou renegociada antes do envio.";
      if (sending.code === "INSTALLMENT_CHANGED") return "Nada foi cobrado: o valor ou o vencimento da parcela mudou antes do envio. Confira e gere de novo.";
      if (sending.state === "nao_saiu") return "Nada foi cobrado do cliente. Confira o motivo e gere de novo.";
      if (paidInReview(charge)) return "O cliente já pagou. Não gere outra: resolva o pagamento em Pagamentos sem título (pode levar até 15 minutos para aparecer lá).";
      if (sending.code === "CHARGE_AMOUNT_MISMATCH") return "A cobrança está no banco com outro valor. Confira no banco para cancelar a de lá antes de gerar outra.";
      if (charge.status === "criando") return "O pedido ficou dias sem sair. Atualize a situação: o sistema confere no banco e não cobra em dobro.";
      return "O banco não confirmou se a cobrança foi gerada. Confira no banco antes de gerar outra.";
    case "cancelar":
      if (waiting) return `O banco não respondeu ao cancelamento. Vamos tentar de novo${when || " em instantes"}. Até a confirmação, o cliente ainda consegue pagar.`;
      if (sending.state === "enviando") return "O pedido de cancelamento está sendo enviado ao banco. Até a confirmação, o cliente ainda consegue pagar.";
      if (sending.state === "nao_saiu") return "O cancelamento não saiu: a cobrança continua valendo. Tente cancelar de novo.";
      return "O banco não confirmou o cancelamento. Atualize a situação e, se a cobrança continuar ativa, cancele de novo.";
    case "reemitir":
      if (waiting) return `O banco não respondeu à mudança de vencimento. Vamos tentar de novo${when || " em instantes"}. A cobrança atual vale até a confirmação.`;
      if (sending.state === "enviando") return "A mudança de vencimento está sendo enviada ao banco. A cobrança atual vale até a confirmação.";
      if (!live && sending.code === "INSTALLMENT_NOT_CHARGEABLE") return "A cobrança antiga foi cancelada e a nova não foi gerada: a parcela já não está em aberto.";
      if (!live) return "A cobrança antiga já não vale e a nova não foi gerada. Gere de novo para esta parcela.";
      if (sending.state === "nao_saiu") return "A mudança de vencimento não saiu: a cobrança continua com a data antiga. Tente de novo.";
      return "O banco não confirmou a mudança de vencimento. Atualize a situação e, se a cobrança continuar ativa, tente de novo.";
  }
}

/** Selo a mostrar ao lado da situação: o que está a caminho e o que ficou pendente. O que já foi enviado não precisa de selo na lista. */
export function sendingToShow(charge: Pick<ChargeListItem, "sending" | "needsAction" | "leftovers">): ChargeSending | null {
  const { sending } = charge;
  // Com uma segunda cobrança no banco, a pendência é ela: o aviso dela diz o que fazer.
  return sending && (sending.state === "enviando" || (needsAttention(charge) && !charge.leftovers?.length)) ? sending : null;
}

/** Uma segunda cobrança da mesma parcela ficou no banco: o que houve e o que a pessoa faz. */
export function leftoverNote(leftover: Pick<ChargeLeftover, "state" | "code">): string {
  if (leftover.state === "paga") return "O cliente pagou uma segunda cobrança desta parcela. Resolva o pagamento em Pagamentos sem título (pode levar até 15 minutos para aparecer lá).";
  if (leftover.state === "cancelando") return "O cancelamento da segunda cobrança desta parcela está sendo enviado ao banco. Até a confirmação, o cliente ainda consegue pagar por ela.";
  return `${leftover.code ? "O último cancelamento não deu certo. " : ""}Ficou no banco uma segunda cobrança desta parcela, e o cliente ainda consegue pagar por ela. Cancele a que sobrou.`;
}

const NOTICE_DAYS = 7;

/** Pendência, ou o aviso de que a cobrança não saiu porque a parcela deixou de estar em aberto: nada a refazer, mas quem pediu precisa saber. */
export function needsAttention(charge: Pick<ChargeListItem, "sending" | "needsAction">): boolean {
  const { sending } = charge;
  return charge.needsAction || (sending?.state === "nao_saiu" && sending.code === "INSTALLMENT_NOT_CHARGEABLE" && Date.now() - Date.parse(sending.since) < NOTICE_DAYS * 86_400_000);
}

/** O banco diz que a cobrança em dúvida foi paga: falta dar destino ao dinheiro. */
export const paidInReview = (charge: Partial<Pick<ChargeView, "sending">>): boolean => charge.sending?.code === "CHARGE_PAID_IN_REVIEW";

/** Gerar sem confirmação: outra cobrança só depois de conferir no banco. */
export const creationInDoubt = (charge: Pick<ChargeView, "status" | "sending">): boolean =>
  charge.status === "falhou" && charge.sending?.action === "gerar" && charge.sending.state === "incerto";

/** Cancelamento ou mudança de vencimento a caminho do banco: pedir outra vez não ajuda. */
export const changeOnTheWay = (charge: Pick<ChargeView, "sending">): boolean => charge.sending?.state === "enviando" && charge.sending.action !== "gerar";

/** De quanto em quanto tempo a lista se atualiza sozinha: só enquanto há algo a caminho do banco. */
export const sendingRefetchMs = (items: readonly Pick<ChargeListItem, "sending" | "leftovers">[] | undefined): number | false =>
  (items?.some((item) => item.sending?.state === "enviando" || item.leftovers?.some((leftover) => leftover.state === "cancelando")) ? 30_000 : false);

/** Texto padrão que acompanha o link (WhatsApp e e-mail). Só primeiro nome, valor, vencimento e o link. */
export function shareText(charge: Pick<ChargeView, "payer" | "description" | "amountCents" | "dueDate" | "publicUrl">): string {
  const name = firstNameOf(charge.payer.name);
  const due = charge.dueDate ? ` (vence em ${dateBr(charge.dueDate)})` : "";
  return `Olá${name ? `, ${name}` : ""}! Segue o link para pagar ${charge.description}: ${brl(charge.amountCents)}${due}. ${charge.publicUrl}`;
}

export const whatsappHref = (text: string): string => `https://wa.me/?text=${encodeURIComponent(text)}`;
export const mailHref = (subject: string, text: string): string => `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;

/* ---------------------------------- régua ---------------------------------- */

export const CHANNEL_LABEL: Record<string, string> = { email: "E-mail", sms: "SMS", whatsapp: "WhatsApp" };

export function offsetLabel(days: number): string {
  if (days === 0) return "No vencimento";
  const abs = Math.abs(days);
  const unit = abs === 1 ? "dia" : "dias";
  return days < 0 ? `${abs} ${unit} antes` : `${abs} ${unit} depois`;
}

const SKIP_LABEL: Record<string, string> = {
  cliente_optou_por_nao_receber: "o cliente pediu para não receber",
  canal_nao_permitido: "o cliente não aceita este canal",
  sem_contato: "sem contato cadastrado",
  canal_sem_provedor: "canal não conectado",
  whatsapp_sem_modelo_aprovado: "WhatsApp sem modelo aprovado",
  whatsapp_sem_consentimento: "o cliente ainda não autorizou mensagens por WhatsApp",
  cobranca_pausada: "lembretes pausados",
  regua_desligada: "régua desligada",
};

export function messageStatusLabel(message: Pick<DunningMessage, "status" | "skipReason" | "scheduledFor" | "sentAt">, zone: InstantZone): string {
  switch (message.status) {
    case "agendada": return `Agendada para ${dayBr(message.scheduledFor, zone)}`;
    case "enviada": return `Enviada em ${dayBr(message.sentAt ?? message.scheduledFor, zone)}`;
    case "falhou": return "Não foi enviada (vai tentar de novo)";
    case "cancelada": return "Cancelada";
    case "pulada": return `Pulada${message.skipReason ? `: ${SKIP_LABEL[message.skipReason] ?? message.skipReason.replace(/_/gu, " ")}` : ""}`;
    default: return message.status;
  }
}

/* ---------------------------------- pagamentos sem título ---------------------------------- */

export const UNAPPLIED_REASON_LABEL: Record<string, string> = {
  titulo_pago: "A parcela já estava paga",
  titulo_cancelado: "A parcela foi cancelada",
  titulo_renegociado: "A parcela foi renegociada",
  valor_maior: "O valor pago passou do que era devido",
  cobranca_encerrada: "A cobrança já estava encerrada, ou era uma segunda cobrança da mesma parcela",
  estorno_no_provedor: "O pagamento foi estornado no banco",
};

export const RESOLUTION_OPTIONS: ReadonlyArray<{ value: UnappliedResolution; title: string; help: string }> = [
  { value: "aplicar_em_outra_parcela", title: "Aplicar em outra parcela", help: "O dinheiro paga outra conta a receber deste cliente (dá baixa nela)." },
  { value: "devolvido_ao_cliente", title: "Devolvido ao cliente", help: "Você já devolveu o dinheiro (ou vai devolver) por fora. Fica registrado." },
  { value: "credito_do_cliente", title: "Deixar como crédito do cliente", help: "O valor fica como crédito para abater em compras futuras." },
];

/* ---------------------------------- Pix Automático ---------------------------------- */

export const MANDATE_STATUS_LABEL: Record<MandateStatus, string> = {
  criando: "Aguardando confirmação do banco",
  aguardando_autorizacao: "Aguardando o cliente autorizar",
  ativa: "Ativo",
  recusada: "O cliente recusou",
  cancelada: "Cancelado",
  expirada: "Expirou sem autorização",
  falhou: "Não foi criado",
};

export const FREQUENCY_LABEL: Record<MandateFrequency, string> = {
  semanal: "Toda semana",
  mensal: "Todo mês",
  trimestral: "A cada 3 meses",
  semestral: "A cada 6 meses",
  anual: "Todo ano",
};

export const NOTICE_LABEL = {
  fora_da_janela: "Parcela fora da janela do Pix Automático",
  acima_do_limite: "Parcela acima do valor máximo combinado",
  recusado_pelo_psp: "O banco recusou a cobrança desta parcela",
} as const;
