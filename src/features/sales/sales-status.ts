/**
 * F2-G5 — rótulos e regras de tela da página Vendas: situação de cada tipo de documento, o que cada
 * situação permite fazer e a situação de cada conta a receber. As regras de verdade estão no servidor
 * (C4: `SALES_TRANSITIONS`, `SALES_EDITABLE_STATUSES`); aqui só decidimos quais botões mostrar, para não
 * oferecer o que o servidor recusaria.
 */
import {
  SALES_EDITABLE_STATUSES,
  SALES_STATUSES,
  type SalesDocument,
  type SalesDocumentKind,
} from "../../../backend/shared/src/sales";

import type { ContractStatus, SaleReceivableStatus } from "./api";

export type SalesTab = "orcamentos" | "pedidos" | "vendas" | "contratos";

export const SALES_TABS: ReadonlyArray<{ id: SalesTab; label: string; kind?: SalesDocumentKind }> = [
  { id: "orcamentos", label: "Orçamentos", kind: "orcamento" },
  { id: "pedidos", label: "Pedidos", kind: "pedido" },
  { id: "vendas", label: "Vendas", kind: "venda" },
  { id: "contratos", label: "Contratos" },
];

export const TAB_BY_KIND: Record<SalesDocumentKind, SalesTab> = { orcamento: "orcamentos", pedido: "pedidos", venda: "vendas" };

export function isSalesTab(value: string | null): value is SalesTab {
  return value === "orcamentos" || value === "pedidos" || value === "vendas" || value === "contratos";
}

export const KIND_NAME: Record<SalesDocumentKind, { one: string; article: "o" | "a" }> = {
  orcamento: { one: "Orçamento", article: "o" },
  pedido: { one: "Pedido", article: "o" },
  venda: { one: "Venda", article: "a" },
};

/** "Orçamento nº 12" / "Venda nº 40". */
export function documentTitle(doc: Pick<SalesDocument, "kind" | "number">): string {
  return `${KIND_NAME[doc.kind].one} nº ${doc.number}`;
}

/** "do orçamento nº 12" / "do pedido nº 3" / "da venda nº 40". */
export function editingNoun(doc: Pick<SalesDocument, "kind" | "number">): string {
  if (doc.kind === "orcamento") return `do orçamento nº ${doc.number}`;
  if (doc.kind === "pedido") return `do pedido nº ${doc.number}`;
  return `da venda nº ${doc.number}`;
}

/** Nome do formulário em edição ("Editar orçamento nº 12"). */
export function editingTitle(doc: Pick<SalesDocument, "kind" | "number">): string {
  return `Editar ${editingNoun(doc).replace(/^d[oa] /u, "")}`;
}

export const STATUS_LABELS: Record<string, string> = {
  rascunho: "Rascunho",
  enviado: "Enviado",
  aprovado: "Aprovado",
  recusado: "Recusado",
  expirado: "Expirado",
  convertido: "Convertido",
  aberto: "Aberto",
  faturado: "Faturado",
  cancelado: "Cancelado",
  confirmada: "Confirmada",
  cancelada: "Cancelada",
};

export function statusOptions(kind: SalesDocumentKind): Array<{ value: string; label: string }> {
  return SALES_STATUSES[kind].map((value) => ({ value, label: STATUS_LABELS[value] ?? value }));
}

/** Tom visual da situação (o texto sempre acompanha: a cor nunca é a única pista). */
export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";

export function statusTone(status: string): StatusTone {
  if (status === "confirmada" || status === "faturado" || status === "aprovado" || status === "convertido") return "success";
  if (status === "enviado" || status === "aberto") return "info";
  if (status === "expirado") return "warning";
  if (status === "recusado" || status === "cancelado" || status === "cancelada") return "danger";
  return "neutral";
}

export const TONE_CLASS: Record<StatusTone, string> = {
  neutral: "border-border bg-muted text-foreground",
  info: "border-primary/30 bg-primary/10 text-foreground",
  success: "border-success/40 bg-success/10 text-foreground",
  warning: "border-warning/40 bg-warning/10 text-foreground",
  danger: "border-danger/40 bg-danger/10 text-foreground",
};

export const RECEIVABLE_LABELS: Record<SaleReceivableStatus["status"], string> = {
  aberta: "aberta",
  paga: "paga",
  vencida: "vencida",
  cancelada: "cancelada",
};

export const CONTRACT_STATUS_LABELS: Record<ContractStatus, string> = {
  rascunho: "Rascunho",
  ativo: "Ativo",
  suspenso: "Suspenso",
  encerrado: "Encerrado",
};

/** O que a tela oferece para cada documento (o servidor confere tudo de novo). */
export interface DocumentActions {
  convert: boolean;
  makeOrder: boolean;
  invoice: boolean;
  send: boolean;
  edit: boolean;
  duplicate: boolean;
  cancel: boolean;
}

export function documentActions(doc: Pick<SalesDocument, "kind" | "status">): DocumentActions {
  const editable = (SALES_EDITABLE_STATUSES[doc.kind] as readonly string[]).includes(doc.status);
  const openQuote = doc.kind === "orcamento" && ["rascunho", "enviado", "aprovado"].includes(doc.status);
  return {
    convert: openQuote,
    makeOrder: openQuote,
    invoice: doc.kind === "pedido" && doc.status === "aberto",
    send: openQuote,
    edit: editable,
    duplicate: true,
    cancel: (doc.kind === "pedido" && doc.status === "aberto") || (doc.kind === "venda" && doc.status === "confirmada"),
  };
}

/** "02/12/2026" a partir de "2026-12-02". */
export function dateBr(iso: string | undefined): string {
  if (!iso) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(iso);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : iso;
}

const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

/** "2027-03" → "março de 2027". */
export function competenceLabel(competence: string): string {
  const match = /^(\d{4})-(\d{2})$/u.exec(competence);
  if (!match) return competence;
  return `${MONTHS[Number(match[2]) - 1] ?? match[2]} de ${match[1]}`;
}

/** "4.832100" → "4,83 %". */
export function percentText(accumulated: string | undefined): string {
  if (accumulated === undefined) return "—";
  const value = Number(accumulated);
  if (!Number.isFinite(value)) return accumulated;
  return `${value.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`;
}
