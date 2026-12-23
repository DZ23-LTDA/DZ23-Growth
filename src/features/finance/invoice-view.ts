/**
 * F3-C6 — visão resumida "fatura" para quem só precisa somar e listar (Painel, Relatórios, Sofia, Saúde da carteira,
 * Resumo financeiro). Sai das parcelas do financeiro novo (`GET /api/finance/titles`), nunca do recurso antigo
 * do financeiro (rota raiz sem subcaminho). Dinheiro vira reais só aqui, na borda de exibição; o servidor continua em centavos.
 */
import { ApiError } from "@/lib/http/ApiError";
import { listTitles, type FinanceDirection, type FinanceOrigin, type TitleListItem } from "./api";

export type InvoiceStatus = "rascunho" | "aberta" | "paga" | "vencida" | "cancelada";
export type InvoiceDirection = FinanceDirection;
export type InvoiceOrigin = "manual" | "contrato" | "pdv" | "ordem" | "recorrencia" | "compra";

export interface Invoice {
  /** Id da parcela (`installmentId`). */
  id: string;
  documentId?: string;
  customer: string;
  description: string;
  /** Valor da parcela em reais (só para exibir; somas usam `amountCents`). */
  amount: number;
  /** F3-FIX12: valor da parcela em centavos inteiros (o que se soma). */
  amountCents: number;
  /** Quanto falta pagar, em reais (só para exibir). */
  openAmount?: number;
  /** F3-FIX12: quanto falta pagar, em centavos inteiros. */
  openCents: number;
  status: InvoiceStatus;
  dueAt: string;
  /** F3-FIX12: criação do título (documento), ISO 8601, vinda da API. */
  createdAt: string;
  direction?: InvoiceDirection;
  clientId?: string;
  category?: string;
  costCenter?: string;
  costCenterId?: string;
  /** F3-FIX12: data (AAAA-MM-DD) da última baixa não estornada; só na parcela paga (parcial e estornada: ausente). */
  paidAt?: string;
  origin?: InvoiceOrigin;
}

const ORIGIN_VIEW: Partial<Record<FinanceOrigin, InvoiceOrigin>> = {
  contrato: "contrato",
  pdv: "pdv",
  recorrencia: "recorrencia",
  venda: "ordem",
};

export function invoiceStatusOf(item: Pick<TitleListItem, "status" | "overdue">): InvoiceStatus {
  if (item.status === "paga") return "paga";
  if (item.status === "cancelada" || item.status === "renegociada") return "cancelada";
  return item.overdue ? "vencida" : "aberta";
}

export function titleToInvoice(item: TitleListItem): Invoice {
  const status = invoiceStatusOf(item);
  return {
    id: item.installmentId,
    documentId: item.documentId,
    customer: item.partyName ?? "",
    description: item.description,
    amount: item.amountCents / 100,
    amountCents: item.amountCents,
    openAmount: item.openCents / 100,
    openCents: item.openCents,
    status,
    dueAt: item.dueDate,
    createdAt: item.createdAt,
    direction: item.direction,
    ...(item.partyId ? { clientId: item.partyId } : {}),
    ...(item.categoryNames[0] ? { category: item.categoryNames[0] } : {}),
    ...(item.costCenterNames[0] ? { costCenter: item.costCenterNames[0] } : {}),
    ...(item.costCenterIds[0] ? { costCenterId: item.costCenterIds[0] } : {}),
    ...(status === "paga" && item.paidOn ? { paidAt: item.paidOn } : {}),
    origin: ORIGIN_VIEW[item.origin] ?? "manual",
  };
}

const PAGE_SIZE = 200;
/** Teto de segurança por direção (5 páginas de 200): cobre a conta de uma empresa pequena sem varrer o razão inteiro. */
const MAX_PAGES = 5;
/** F3-FIX12: quantos títulos cabem por direção nesta leitura resumida. */
export const INVOICE_LIST_LIMIT = PAGE_SIZE * MAX_PAGES;

/**
 * F3-FIX12: a leitura resumida e o sinal de que ela parou no teto. Com `truncated`, as somas feitas na tela
 * cobrem só parte das contas e a tela tem de avisar (`InvoiceTruncatedNotice`).
 */
export interface InvoiceList {
  items: Invoice[];
  truncated: boolean;
}

async function listDirection(direction: FinanceDirection): Promise<InvoiceList> {
  const out: Invoice[] = [];
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await listTitles({ direction, page, pageSize: PAGE_SIZE });
    total = result.total;
    out.push(...result.items.map(titleToInvoice));
    if (out.length >= result.total || result.items.length === 0) break;
  }
  return { items: out, truncated: out.length < total };
}

/**
 * FIX-J2: quem chama diz as direções que a pessoa vê, e só elas são pedidas; o 403 continua tolerado para o perfil que muda no meio.
 * Receber e pagar. O perfil pode ver só uma das direções (o servidor responde 403 na outra): uma direção
 * negada não derruba a outra; só falha quando as duas falham.
 */
export async function listInvoices(directions: readonly FinanceDirection[] = ["receber", "pagar"]): Promise<InvoiceList> {
  if (directions.length === 0) return { items: [], truncated: false };
  const settled = await Promise.allSettled(directions.map(listDirection));
  // Lote 17 (DeepSeek MÉDIO): só o 403 (direção fora do perfil) é tolerado; qualquer outro erro derruba a
  // leitura, para a tela nunca mostrar um total parcial como se fosse completo.
  for (const result of settled) {
    if (result.status === "rejected" && !isForbidden(result.reason)) throw result.reason;
  }
  const ok = settled.filter((r): r is PromiseFulfilledResult<InvoiceList> => r.status === "fulfilled");
  if (ok.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
  return { items: ok.flatMap((r) => r.value.items), truncated: ok.some((r) => r.value.truncated) };
}

function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.httpStatus === 403;
}
