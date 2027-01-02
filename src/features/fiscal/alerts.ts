/**
 * F4-I7 — avisos fiscais do sino. Só o que o servidor já devolve: o certificado que vence (`daysToExpire` e os alertas
 * 30/15/7/1 que a rotina do servidor grava uma vez cada), as notas rejeitadas, as NF-e recebidas a manifestar (contadores) e a
 * emissão automática com pendência aberta (F4-H2: o servidor não devolve o total; conta-se o que a lista traz, até o limite) e as
 * vendas confirmadas sem nota (F4-PEND-SRV: total e as primeiras, como o servidor conta).
 * O navegador não conta dia, não soma nem decide prazo: só escreve o que veio. Cada aviso tem id estável e aparece UMA vez.
 */
import { FISCAL_BUYERS_PATH, FISCAL_PATH, FISCAL_YEAR_END_PATH, SALES_PATH, fiscalDocumentPath, fiscalReceivedPath, fiscalSetupLink } from "./paths";
import { dateBr } from "./format";
import { formatInstant } from "@/lib/instante";

import { buyersTexts } from "./buyers/texts";
import { yearEndTexts } from "./year-end/texts";

import type { InstantZone } from "@/lib/instante";
import type { FiscalCertificateStatus, FiscalEnvironment } from "./api";
import type { BuyersToIdentify } from "./buyers/api";
import type { YearEndPending } from "./year-end/api";

export type FiscalAlertKind = "certificado" | "rejeitadas" | "manifestar" | "emissao-automatica" | "venda-sem-nota" | "venda-antes-da-virada" | "tipo-de-comprador" | "valor-da-autoridade";

/**
 * Quantas pendências da emissão automática o sino pede de uma vez (o máximo da rota), para saber o estabelecimento delas. FIX-O9
 * (c): o total do aviso é o `count` do servidor (mesmos filtros, além do limite).
 */
export const AUTO_ISSUE_PENDING_PROBE_LIMIT = 200;

export interface FiscalAlert {
  /** Estável entre leituras: o mesmo aviso nunca aparece duas vezes. */
  id: string;
  kind: FiscalAlertKind;
  title: string;
  detail: string;
  to: string;
  /** O que o link faz ("Ver as notas", "Enviar o certificado"). */
  actionLabel: string;
}

export interface FiscalAlertCertificate {
  establishmentId: string;
  name: string;
  status: FiscalCertificateStatus;
}

export interface FiscalAlertInput {
  /** Notas rejeitadas (contador do servidor); `null` = o servidor não informou. */
  rejected: number | null;
  /** Ambiente que os contadores somaram; fora de produção o aviso diz que não vale como nota fiscal. */
  environment: FiscalEnvironment | null;
  /** NF-e recebidas a manifestar e as que vencem em 7 dias; `null` = sem acesso ou o servidor não informou. */
  toManifest: number | null;
  dueIn7Days: number | null;
  /** Avisos de prazo ativos das recebidas (o `count` do servidor); `null`, ausente ou 0 = nenhum, ou o servidor não informou. */
  deadlineAlerts?: number | null;
  certificates: readonly FiscalAlertCertificate[];
  /**
   * Pendências abertas da emissão automática: o total do servidor (`count`) e o
   * estabelecimento delas (`null` = mais de um, ou nenhum). `null`, ausente ou 0 = nenhuma, ou o servidor não informou.
   */
  autoIssuePending?: { establishmentId: string | null; count: number } | null;
  /** Desde quando a emissão automática está parada (o servidor decide o prazo); `null` = em dia ou sem resposta. */
  autoIssueDelayedSince?: string | null;
  /** Fuso da empresa; `null` = ainda não lido. */
  zone?: InstantZone;
  /** Vendas confirmadas sem nota viva (`count` = todas; `items` = as primeiras, a mais recente antes). `null` = sem acesso ou sem resposta. */
  salesWithoutDocument?: { count: number; items: ReadonlyArray<{ number: string; partyName: string | null; issueDate: string }> } | null;
  /** R27-AVISO: vendas de antes da virada ainda sem nota; só vira aviso quando o servidor manda (`notify`). */
  yearEnd?: YearEndPending | null;
  /** R27: clientes com CNPJ e algo em aberto que falta identificar; só vira aviso quando o servidor manda (`notify`). */
  buyers?: BuyersToIdentify | null;
  /** F4-102: notas com valor da autoridade diferente do DZ23, sem conferência (`count` = todas; `items` = a mais recente). */
  authorityDivergences?: { count: number; items: ReadonlyArray<{ documentId: string; number: string | null; environment: FiscalEnvironment }> } | null;
}

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);
const days = (count: number): string => (count === 1 ? "1 dia" : `${count} dias`);

const ENVIRONMENT_SEAL: Record<Exclude<FiscalEnvironment, "producao">, string> = {
  simulacao: "Simulação — sem valor fiscal.",
  homologacao: "Homologação — sem valor fiscal.",
};

function certificateAlert(item: FiscalAlertCertificate): FiscalAlert | null {
  const { status } = item;
  if (!status.certificate) return null;
  const sent = status.expiryAlerts ?? [];
  if (!status.expired && sent.length === 0) return null;
  // O limiar mais urgente que o servidor já gravou (um por certificado, nunca um por limiar).
  const urgent = sent.length > 0 ? sent.reduce((best, alert) => (alert.thresholdDays < best.thresholdDays ? alert : best)) : null;
  const remaining = status.daysToExpire ?? urgent?.thresholdDays ?? 0;
  const subject = `O certificado digital de ${item.name}`;
  const title = status.expired || remaining < 0
    ? `${subject} está vencido`
    : remaining === 0 ? `${subject} vence hoje` : `${subject} vence em ${days(remaining)}`;
  const date = urgent ? `Vence em ${dateBr(urgent.notAfter.slice(0, 10))}. ` : "";
  const detail = status.expired || remaining < 0
    ? "Sem o certificado válido as notas não são emitidas. Envie o novo certificado A1."
    : `${date}Envie o novo certificado A1 antes do vencimento para não parar as emissões.`;
  return {
    id: `certificado:${item.establishmentId}`,
    kind: "certificado",
    title,
    detail,
    to: fiscalSetupLink("certificado", item.establishmentId),
    actionLabel: "Enviar o certificado",
  };
}

/** Os avisos que valem agora, na ordem: certificado, notas rejeitadas, NF-e a manifestar, emissão automática com pendência, vendas sem nota. */
export function buildFiscalAlerts(input: FiscalAlertInput): FiscalAlert[] {
  const alerts: FiscalAlert[] = [];
  for (const certificate of input.certificates) {
    const alert = certificateAlert(certificate);
    if (alert) alerts.push(alert);
  }
  if (input.rejected !== null && input.rejected > 0) {
    const seal = input.environment && input.environment !== "producao" ? ` ${ENVIRONMENT_SEAL[input.environment]}` : "";
    alerts.push({
      id: "rejeitadas",
      kind: "rejeitadas",
      title: `${input.rejected} ${plural(input.rejected, "nota rejeitada", "notas rejeitadas")}`,
      detail: `Veja o motivo, corrija e reenvie.${seal}`,
      to: FISCAL_PATH,
      actionLabel: "Ver as notas",
    });
  }
  if (input.toManifest !== null && input.toManifest > 0) {
    const due = input.dueIn7Days ?? 0;
    alerts.push({
      id: "manifestar",
      kind: "manifestar",
      title: `${input.toManifest} ${plural(input.toManifest, "NF-e recebida para manifestar", "NF-e recebidas para manifestar")}`,
      detail: `${due > 0 ? `${due} ${plural(due, "vence", "vencem")} em 7 dias.` : "Nenhuma vence nos próximos 7 dias."}${input.deadlineAlerts ? ` ${input.deadlineAlerts} com aviso de prazo ativo.` : ""}`,
      to: fiscalReceivedPath("a_manifestar"),
      actionLabel: "Ver as notas",
    });
  }
  const pending = input.autoIssuePending;
  if (pending && pending.count > 0) {
    alerts.push({
      id: "emissao-automatica",
      kind: "emissao-automatica",
      title: `${pending.count} ${plural(pending.count, "pendência", "pendências")} na emissão automática`,
      detail: pending.count === 1
        ? "Há uma nota que não foi emitida sozinha. Veja o motivo e resolva."
        : "Há notas que não foram emitidas sozinhas. Veja o motivo de cada uma e resolva.",
      to: fiscalSetupLink("emissao-automatica", pending.establishmentId ?? undefined),
      actionLabel: "Ver as pendências",
    });
  }
  const yearEnd = input.yearEnd?.notify ? input.yearEnd : null;
  if (yearEnd) {
    const text = yearEndTexts(yearEnd);
    alerts.push({ id: "vendas-antes-da-virada", kind: "venda-antes-da-virada", title: text.title, detail: `${text.value} ${text.action}`, to: FISCAL_YEAR_END_PATH, actionLabel: "Ver as vendas sem nota" });
  }
  if (input.buyers?.notify) {
    const text = buyersTexts(input.buyers);
    alerts.push({ id: "clientes-sem-tipo-de-comprador", kind: "tipo-de-comprador", title: text.title, detail: text.detail, to: FISCAL_BUYERS_PATH, actionLabel: "Ver os clientes" });
  }
  // Antes da virada o aviso das vendas de antes dela já conta as mesmas vendas: um assunto, um aviso.
  const sales = yearEnd?.phase === "antes_da_virada" ? null : input.salesWithoutDocument;
  if (input.autoIssueDelayedSince) {
    alerts.push({
      id: "emissao-automatica-atrasada",
      kind: "emissao-automatica",
      title: `A emissão automática está atrasada desde ${formatInstant(input.autoIssueDelayedSince, input.zone ?? null)}`,
      detail: "Nada se perdeu: as notas saem sozinhas assim que o sistema voltar ao normal. Se houver pressa, emita pela tela da venda.",
      to: FISCAL_PATH,
      actionLabel: "Ver as notas",
    });
  }
  if (sales && sales.count > 0) {
    const latest = sales.items[0];
    const lead = sales.count === 1 ? "Emita a nota ou confira por que ela não saiu." : "Emita as notas ou confira por que elas não saíram.";
    const who = latest?.partyName ? ` de ${latest.partyName}` : "";
    alerts.push({
      id: "vendas-sem-nota",
      kind: "venda-sem-nota",
      title: `${sales.count} ${plural(sales.count, "venda confirmada sem nota", "vendas confirmadas sem nota")}`,
      detail: latest ? `${lead} A mais recente: venda ${latest.number}${who}, de ${dateBr(latest.issueDate)}.` : lead,
      to: SALES_PATH,
      actionLabel: "Ver as vendas",
    });
  }
  const values = input.authorityDivergences;
  const note = values?.items[0];
  if (values && values.count > 0 && note) {
    const seal = note.environment === "producao" ? "" : ` ${ENVIRONMENT_SEAL[note.environment]}`;
    alerts.push({
      id: "valor-da-autoridade",
      kind: "valor-da-autoridade",
      title: `${values.count} ${plural(values.count, "nota com valor diferente", "notas com valor diferente")} na prefeitura`,
      detail: `O imposto apurado não é o que o DZ23 calculou. Veja os dois valores e confira.${note.number ? ` A mais recente: nota ${note.number}.` : ""}${seal}`,
      to: fiscalDocumentPath(note.documentId),
      actionLabel: "Ver a nota",
    });
  }
  return alerts;
}
