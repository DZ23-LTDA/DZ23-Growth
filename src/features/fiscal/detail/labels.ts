/**
 * F4-I2 — rótulos e formatação do detalhe da nota. Aqui só se escreve o que o servidor mandou: nenhuma conta fiscal. A
 * única "conta" é a diferença entre dois instantes (quanto falta para o prazo do cancelamento), que é só relógio.
 */
import type { IssueDocumentType, IssueOrigin } from "../issue/api";
import { SALES_PATH } from "../paths";
import { modelLabel } from "../tabs";

import type { FiscalDocumentModel } from "../api";
import type { FiscalEventKind, FiscalEventResult } from "./api";

export const EVENT_LABEL: Record<FiscalEventKind, string> = {
  emissao: "Emissão",
  consulta: "Consulta ao emissor",
  cancelamento: "Cancelamento",
  cce: "Carta de correção",
  devolucao: "Devolução",
  contingencia: "Contingência",
  manifestacao: "Manifestação do destinatário",
  reenvio: "Reenvio",
  encerramento: "Encerramento do manifesto",
  inclusao_condutor: "Inclusão de condutor",
  inclusao_dfe: "Inclusão de documento no manifesto",
  pagamento_operacao: "Pagamento da operação de transporte",
  epec: "Emissão em contingência (EPEC)",
  comprovante_entrega: "Comprovante de entrega",
  cancelamento_comprovante_entrega: "Cancelamento do comprovante de entrega",
  informacoes_gtv: "Informações do GTV",
  desacordo: "Prestação de serviço em desacordo",
  cancelamento_desacordo: "Cancelamento do desacordo",
  rtc: "Informações da Reforma Tributária",
};

export const RESULT_LABEL: Record<FiscalEventResult, string> = {
  registrado: "Registrado",
  rejeitado: "Rejeitado",
  processando: "Processando…",
  situacao_incerta: "Situação incerta",
  sucesso: "Concluído",
  falha: "Falhou",
  alerta: "Atenção",
};

export const RESULT_TONE: Record<FiscalEventResult, "ok" | "wait" | "bad" | "neutral"> = {
  registrado: "neutral",
  rejeitado: "bad",
  processando: "wait",
  situacao_incerta: "wait",
  sucesso: "ok",
  falha: "bad",
  alerta: "wait",
};

export const DELIVERY_OUTCOME_LABEL = {
  enviado: "Enviado",
  recusado: "Recusado pelo servidor de e-mail",
  incerto: "Envio incerto — conferindo",
  nao_enviado: "Não enviado",
} as const;

export const DELIVERY_KIND_LABEL = { cliente: "ao cliente", contador: "ao contador" } as const;

/** Evento da linha do tempo com o número da carta de correção, quando é uma. */
export function eventTitle(kind: FiscalEventKind, sequence: number): string {
  return kind === "cce" ? `Carta de correção nº ${sequence}` : EVENT_LABEL[kind];
}

const DATE_TIME = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** "10/12/2026 14:30" (horário de Brasília); texto vazio se o instante não for válido. */
export function dateTimeBr(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = Object.fromEntries(DATE_TIME.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "restam 5 dias", "restam 3 horas", "restam 12 minutos" ou "prazo encerrado". Só diferença de relógio. */
export function remainingText(deadlineIso: string, nowMs: number): string {
  const deadline = new Date(deadlineIso).getTime();
  if (Number.isNaN(deadline)) return "";
  const left = deadline - nowMs;
  if (left <= 0) return "prazo encerrado";
  if (left >= DAY) return `restam ${plural(Math.floor(left / DAY), "dia", "dias")}`;
  if (left >= HOUR) return `restam ${plural(Math.floor(left / HOUR), "hora", "horas")}`;
  return `restam ${plural(Math.max(1, Math.floor(left / MINUTE)), "minuto", "minutos")}`;
}

/** "NF-e nº 123 · série 1"; sem número ainda (processando), só o modelo e "aguardando número". */
export function noteHeading(type: FiscalDocumentModel, number: string | null, series: string | null): string {
  const model = modelLabel(type);
  if (!number) return `${model} — aguardando número`;
  return `${model} nº ${number}${series ? ` · série ${series}` : ""}`;
}

const ORIGIN_LABEL: Record<string, string> = {
  venda: "Venda",
  contrato_ciclo: "Ciclo de contrato recorrente",
  pdv: "Venda do PDV",
  manual: "Emissão manual",
  devolucao: "Devolução",
  complementar: "Nota complementar",
  prestacao_transporte: "Prestação de transporte",
  manifesto: "Manifesto de transporte",
  declaracao_conteudo: "Declaração de conteúdo",
};

/** A operação de origem: nome e, quando a tela dela existe, o endereço (hoje só a venda abre pelo identificador). */
export function originSummary(origin: { kind: string; id: string }): { label: string; href: string | null } {
  const label = ORIGIN_LABEL[origin.kind] ?? "Operação de origem";
  const href = origin.kind === "venda" ? `${SALES_PATH}?documento=${encodeURIComponent(origin.id)}` : null;
  return { label, href };
}

const REISSUE_TYPES: readonly IssueDocumentType[] = ["nfe", "nfce", "nfse", "nfse_nacional"];

/**
 * A origem como a prévia de emissão (pasta `issue/`) a entende, para "Corrigir e reenviar". `null` quando a nota não nasceu de
 * venda, ciclo de contrato ou PDV, ou o modelo não é um dos que esta emissão cobre: aí a correção é feita na operação de origem.
 */
export function reissueTarget(note: { type: FiscalDocumentModel; origin: { kind: string; id: string } }): { origin: IssueOrigin; type: IssueDocumentType } | null {
  const type = REISSUE_TYPES.find((candidate) => candidate === note.type);
  if (!type) return null;
  switch (note.origin.kind) {
    case "venda":
      return { origin: { kind: "venda", saleId: note.origin.id }, type };
    case "pdv":
      return { origin: { kind: "pdv", posSaleId: note.origin.id }, type };
    case "contrato_ciclo": {
      const [contractId, cycleId, extra] = note.origin.id.split(":");
      return contractId && cycleId && extra === undefined ? { origin: { kind: "contrato_ciclo", contractId, cycleId }, type } : null;
    }
    default:
      return null;
  }
}
