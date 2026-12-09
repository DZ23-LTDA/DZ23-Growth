/**
 * F3-I8 — leituras do Início financeiro. Saldos (`/api/finance/balances`, B6), fluxo de caixa (`/api/finance/cash-flow`, B6) e títulos
 * (`/api/finance/titles`, B5) já têm cliente nas telas de destino; aqui só se reaproveita o que existe, com uma diferença: o Início
 * nunca troca a tela por um aviso global de erro (`skipGlobalErrorHandler`): cada cartão mostra o seu próprio erro, com "Tentar de novo".
 */
import { getBalances } from "@/features/banking/api";
import { getCashFlow } from "@/features/finance-reports/api";
import { unwrap, type TitlesPage } from "@/features/finance/api";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { OVERDUE_LIMIT } from "./finance-answers";

export { getBalances, getCashFlow };

/** Contas a receber vencidas, as mais antigas primeiro (a ordem é do servidor: vencimento, criação). */
export async function getOverdueReceivables(): Promise<TitlesPage> {
  const query = { direction: "receber", status: "vencida", page: 1, pageSize: OVERDUE_LIMIT };
  const data = unwrap<Partial<TitlesPage>>(await api.get("/api/finance/titles", { query, skipGlobalErrorHandler: true }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : 1,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : OVERDUE_LIMIT,
    totals: data?.totals ?? { amountCents: 0, paidCents: 0, openCents: 0, overdueCents: 0 },
    partial: Boolean(data?.partial),
  };
}

export interface HomeErrorInfo {
  message: string;
  /** 403: não adianta tentar de novo; o cartão explica e some o botão. */
  forbidden: boolean;
}

const GENERIC = "Não foi possível carregar agora. Tente de novo em instantes.";
export const FORBIDDEN_MESSAGE = "Você não tem acesso a este número. Peça a quem administra a empresa.";

export function homeErrorInfo(error: unknown): HomeErrorInfo {
  if (error instanceof ApiError) {
    if (error.httpStatus === 403 || error.code === "forbidden") return { message: FORBIDDEN_MESSAGE, forbidden: true };
    if (error.message.trim() !== "") return { message: error.message, forbidden: false };
  }
  return { message: GENERIC, forbidden: false };
}
