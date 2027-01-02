/**
 * R27-AVISO (R-27-33): `GET /api/fiscal/v2/alerts/year-end-pending` — vendas de antes da virada da Reforma que ainda estão sem
 * nota. O servidor decide tudo (quais vendas, prazo, fase, se o sino avisa); a tela só mostra. Dinheiro em centavos inteiros.
 */
import { api } from "@/lib/api";

import { unwrap } from "../api";

import type { FiscalDocumentModel } from "../../../../backend/shared/src/fiscal-document-models";

export type YearEndSituation = "sem_nota" | "rejeitada" | "nota_de_teste" | "em_processamento" | "sem_configuracao";
export type YearEndFilter = "pendentes" | YearEndSituation | "marcada";
export type YearEndPhase = "antes_da_virada" | "travada" | "liberada";

export interface YearEndSum {
  count: number;
  cents: number;
}

/** PEND-226: a venda não vai ter nota pelo DZ23. */
export type SaleNoteMarkKind = "outro_sistema" | "dispensada";

export interface YearEndSaleMark {
  id: string;
  kind: SaleNoteMarkKind;
  reason: string;
  documentNumber: string | null;
  accessKey: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface YearEndSale {
  saleId: string;
  number: string;
  /** manual, pdv, contrato, ordem_servico… (a origem gravada na venda). */
  origin: string;
  /** AAAA-MM-DD. */
  factDate: string;
  totalCents: number;
  /** A parte da venda que está sem nota. */
  missingCents: number;
  /** `null` quando o cliente foi anonimizado (LGPD). */
  partyName: string | null;
  situation: YearEndSituation;
  missing: Array<"produto" | "servico">;
  /** `false`: venda do caixa que ainda não chegou em Vendas; `number` diz a hora. */
  inSales?: false;
  /** Cupom recusado por chegar atrasado à SEFAZ: a nota que traz a orientação. */
  lateReceiptNoteId?: string;
  /** AAAA-MM-DD: o servidor só gravou a venda nesse dia, já depois da virada; a nota dela não sai por aqui. */
  recordedLate?: string;
  /** Só no filtro `marcada`. */
  mark?: YearEndSaleMark;
}

export interface YearEndPending {
  from: string;
  startsOn: string;
  deadline: string;
  showFrom: string;
  /** O dia de hoje no fuso da empresa. */
  today: string;
  phase: YearEndPhase;
  issuesNotes: boolean;
  /** O servidor manda avisar agora (sino e faixa). */
  notify: boolean;
  pending: YearEndSum;
  summary: Record<YearEndSituation, YearEndSum>;
  /** Marcadas como nota por outro sistema ou dispensadas, de qualquer data; fora das outras contas. */
  marked: YearEndSum;
  situation: YearEndFilter;
  total: number;
  limit: number;
  offset: number;
  items: YearEndSale[];
}

export interface YearEndParams {
  situation: YearEndFilter;
  limit: number;
  offset: number;
  /** Datas da lista (AAAA-MM-DD), inclusive. */
  since?: string;
  until?: string;
}

export async function getYearEndPending(params: YearEndParams): Promise<YearEndPending> {
  const data = unwrap<Omit<YearEndPending, "marked"> & { marked?: YearEndSum }>(await api.get("/api/fiscal/v2/alerts/year-end-pending", { query: { ...params }, skipGlobalErrorHandler: true }));
  // A tela pode chegar antes do servidor numa atualização: sem a conta das marcadas, vale zero.
  return { ...data, marked: data.marked ?? { count: 0, cents: 0 } };
}

export interface MarkSaleInput {
  source: "vendas" | "caixa";
  saleId: string;
  kind: SaleNoteMarkKind;
  reason: string;
  documentNumber?: string;
  accessKey?: string;
}

/** Uma marcação da venda, a que vale ou uma já desfeita. */
export interface SaleNoteMark extends YearEndSaleMark {
  undoneByName: string | null;
  undoneAt: string | null;
  undoneReason: string | null;
}

/** As marcações da venda, da mais nova para a mais velha. */
export async function listSaleNoteMarks(saleId: string): Promise<SaleNoteMark[]> {
  return unwrap<{ marks: SaleNoteMark[] }>(await api.get("/api/fiscal/v2/sale-note-marks", { query: { source: "vendas", saleId }, skipGlobalErrorHandler: true })).marks;
}

/** Nota viva que a venda já tinha no DZ23 quando foi marcada. */
export interface SaleNoteHere {
  id: string;
  type: FiscalDocumentModel;
  number: string | null;
  status: string;
}

/** Devolve as notas que a venda já tem aqui: quem marcou precisa saber. */
export async function markSaleWithoutNote(input: MarkSaleInput): Promise<SaleNoteHere[]> {
  const data = unwrap<{ mark: { notesHere?: SaleNoteHere[] } }>(await api.post("/api/fiscal/v2/sale-note-marks", input, { skipGlobalErrorHandler: true }));
  return data.mark.notesHere ?? [];
}

export async function undoSaleNoteMark(input: { id: string; reason: string }): Promise<void> {
  await api.post(`/api/fiscal/v2/sale-note-marks/${encodeURIComponent(input.id)}/undo`, { reason: input.reason }, { skipGlobalErrorHandler: true });
}