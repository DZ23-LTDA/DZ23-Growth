/** F2-G1 — textos de exibição do domínio de pessoas (pt-BR, fuso de Brasília). */
import type { ForeignTaxIdAbsenceReason } from "../../../backend/shared/src/pais-bacen";

import type {
  CreditRecommendation,
  Party,
  PartyCreditStatus,
  PartyDocument,
  PartyKind,
  PartyRole,
  SalesDocumentKind,
} from "./api";

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const DATE_TIME_BR = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric" });

export function formatCents(cents: number): string {
  return BRL.format(cents / 100);
}

/**
 * Data para exibir (dd/mm/aaaa). Data pura (AAAA-MM-DD) não passa por fuso — senão 01/12 vira
 * 30/11 —; data-hora é mostrada no dia de Brasília.
 */
export function formatDateBR(value: string | null | undefined): string {
  if (!value) return "—";
  const pure = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (pure) return `${pure[3]}/${pure[2]}/${pure[1]}`;
  const time = Date.parse(value);
  return Number.isNaN(time) ? "—" : DATE_TIME_BR.format(new Date(time));
}

export function formatPartyDocument(document: PartyDocument | undefined): string {
  if (!document) return "—";
  if (document.masked) return document.value;
  const v = document.value;
  if (document.kind === "cpf" && /^\d{11}$/u.test(v)) return `${v.slice(0, 3)}.${v.slice(3, 6)}.${v.slice(6, 9)}-${v.slice(9, 11)}`;
  if (document.kind === "cnpj" && v.length === 14) return `${v.slice(0, 2)}.${v.slice(2, 5)}.${v.slice(5, 8)}/${v.slice(8, 12)}-${v.slice(12, 14)}`;
  return v;
}

export const ROLE_LABELS: Record<PartyRole, string> = {
  customer: "Cliente",
  supplier: "Fornecedor",
  carrier: "Transportadora",
};

/** Plural minúsculo para frases ("Nenhum cliente…", "Seu perfil não permite criar fornecedores"). */
export const ROLE_PLURAL: Record<PartyRole, string> = {
  customer: "clientes",
  supplier: "fornecedores",
  carrier: "transportadoras",
};

/** Motivo de não ter o NIF (DPS v1.01, cNaoNIF): 0 não informado na nota de origem, 1 dispensado, 2 não exigência. */
export const FOREIGN_TAX_ID_REASON_LABELS: Record<ForeignTaxIdAbsenceReason, string> = {
  "0": "Não informado na nota de origem",
  "1": "Dispensado do NIF",
  "2": "Não exigência do NIF",
};

export const KIND_LABELS: Record<PartyKind, string> = {
  pf: "Pessoa física",
  pj: "Empresa",
  estrangeiro: "Estrangeiro",
};

export const CREDIT_STATUS_LABELS: Record<PartyCreditStatus, string> = {
  sem_consulta: "Sem consulta",
  ok: "Sem restrição",
  atencao: "Atenção",
  bloqueado: "Bloqueado",
};

export const RECOMMENDATION_LABELS: Record<CreditRecommendation, string> = {
  aprovar: "Aprovar",
  analisar: "Analisar com cuidado",
  recusar: "Recusar",
};

export const SALES_KIND_LABELS: Record<SalesDocumentKind, string> = {
  orcamento: "Orçamento",
  pedido: "Pedido",
  venda: "Venda",
};

const SALES_STATUS_LABELS: Record<string, string> = {
  rascunho: "Rascunho",
  enviado: "Enviado",
  aprovado: "Aprovado",
  recusado: "Recusado",
  expirado: "Expirado",
  convertido: "Convertido em venda",
  aberto: "Aberto",
  faturado: "Faturado",
  cancelado: "Cancelado",
  confirmada: "Confirmada",
  cancelada: "Cancelada",
};

export function salesStatusLabel(status: string): string {
  return SALES_STATUS_LABELS[status] ?? status;
}

/** Situação do título para a ficha: aberta com vencimento antes de hoje (Brasília) é "Vencida". */
export function receivableStatusLabel(status: string, dueAt: string, today: string): string {
  if (status === "paga") return "Paga";
  if (status === "cancelada") return "Cancelada";
  if (status === "vencida") return "Vencida";
  const dueDay = dueAt.slice(0, 10);
  return dueDay && dueDay < today ? "Vencida" : "Em aberto";
}

/** Cidade/UF do endereço principal (ou do primeiro). */
export function partyCity(party: Party): string {
  const address = party.addresses.find((item) => item.kind === "principal") ?? party.addresses[0];
  if (!address) return "—";
  const parts = [address.city, address.state].filter(Boolean);
  return parts.length > 0 ? parts.join("/") : "—";
}
