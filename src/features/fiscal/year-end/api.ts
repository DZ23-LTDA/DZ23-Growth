/**
 * R27-AVISO (R-27-33): `GET /api/fiscal/v2/alerts/year-end-pending` — vendas de antes da virada da Reforma que ainda estão sem
 * nota. O servidor decide tudo (quais vendas, prazo, fase, se o sino avisa); a tela só mostra. Dinheiro em centavos inteiros.
 */
import { api } from "@/lib/api";

import { unwrap } from "../api";

export type YearEndSituation = "sem_nota" | "rejeitada" | "nota_de_teste" | "em_processamento" | "sem_configuracao";
export type YearEndFilter = "pendentes" | YearEndSituation;
export type YearEndPhase = "antes_da_virada" | "travada" | "liberada";

export interface YearEndSum {
  count: number;
  cents: number;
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
}

export async function getYearEndPending(params: YearEndParams): Promise<YearEndPending> {
  return unwrap<YearEndPending>(await api.get("/api/fiscal/v2/alerts/year-end-pending", { query: { ...params }, skipGlobalErrorHandler: true }));
}