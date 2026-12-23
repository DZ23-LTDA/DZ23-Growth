import { brl, dateBr, parseMoneyCents } from "@/features/finance/format";

import type { ChargeKind, ChargeStatus, ChargeView, DunningMessage, MandateFrequency, MandateStatus, UnappliedResolution } from "./api";

export { brl, dateBr, parseMoneyCents };

const SP = "America/Sao_Paulo";
const DATE_PARTS = new Intl.DateTimeFormat("pt-BR", { timeZone: SP, day: "2-digit", month: "2-digit", year: "numeric" });
const TIME_PARTS = new Intl.DateTimeFormat("pt-BR", { timeZone: SP, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** "07/12/2026" de uma data AAAA-MM-DD ou de um instante ISO (no dia de Brasília). */
export function dayBr(value: string | null | undefined): string {
  if (!value) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return dateBr(value);
  const time = Date.parse(value);
  return Number.isNaN(time) ? "—" : DATE_PARTS.format(new Date(time));
}

/** "07/12/2026 12:00" (horário de Brasília). */
export function dayTimeBr(value: string | null | undefined): string {
  if (!value) return "—";
  const time = Date.parse(value);
  return Number.isNaN(time) ? dayBr(value) : `${DATE_PARTS.format(new Date(time))} ${TIME_PARTS.format(new Date(time))}`;
}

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
export function statusNote(charge: Pick<ChargeView, "status" | "failureMessage" | "cancelReason">): string | null {
  switch (charge.status) {
    case "criando": return "O banco ainda não confirmou. Atualize em alguns minutos: nada é cobrado em dobro.";
    case "encerrada": return "Era uma tentativa sem resposta do banco, já resolvida. Não há cobrança viva.";
    case "falhou": return charge.failureMessage ? `O banco não gerou a cobrança: ${charge.failureMessage}` : "O banco não gerou a cobrança.";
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

/** Texto padrão que acompanha o link (WhatsApp e e-mail). Só primeiro nome, valor, vencimento e o link. */
export function shareText(charge: Pick<ChargeView, "payer" | "description" | "amountCents" | "dueDate" | "publicUrl">): string {
  const name = firstNameOf(charge.payer.name);
  const due = charge.dueDate ? ` (vence em ${dayBr(charge.dueDate)})` : "";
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

export function messageStatusLabel(message: Pick<DunningMessage, "status" | "skipReason" | "scheduledFor" | "sentAt">): string {
  switch (message.status) {
    case "agendada": return `Agendada para ${dayBr(message.scheduledFor)}`;
    case "enviada": return `Enviada em ${dayBr(message.sentAt ?? message.scheduledFor)}`;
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
  cobranca_encerrada: "A cobrança já estava encerrada",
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
