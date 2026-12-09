/**
 * F3-C6 — visão resumida "fatura" para quem só precisa somar e listar (Painel, Relatórios, Sofia, Saúde da carteira,
 * Resumo financeiro). Sai das parcelas do financeiro novo (`GET /api/finance/titles`), nunca do recurso antigo
 * do financeiro (rota raiz sem subcaminho). Dinheiro vira reais só aqui, na borda de exibição; o servidor continua em centavos.
 */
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
  /** Valor da parcela em reais. */
  amount: number;
  /** Quanto falta pagar, em reais. */
  openAmount?: number;
  status: InvoiceStatus;
  dueAt: string;
  /** O financeiro novo não manda a criação da parcela; vale a data de competência do documento. */
  createdAt: string;
  direction?: InvoiceDirection;
  clientId?: string;
  category?: string;
  costCenter?: string;
  costCenterId?: string;
  /** A lista não manda a data do pagamento: para parcela paga vale o vencimento (limite conhecido, ver README da C6). */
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
    openAmount: item.openCents / 100,
    status,
    dueAt: item.dueDate,
    createdAt: item.competenceDate,
    direction: item.direction,
    ...(item.partyId ? { clientId: item.partyId } : {}),
    ...(item.categoryNames[0] ? { category: item.categoryNames[0] } : {}),
    ...(item.costCenterNames[0] ? { costCenter: item.costCenterNames[0] } : {}),
    ...(item.costCenterIds[0] ? { costCenterId: item.costCenterIds[0] } : {}),
    ...(status === "paga" ? { paidAt: item.dueDate } : {}),
    origin: ORIGIN_VIEW[item.origin] ?? "manual",
  };
}

const PAGE_SIZE = 200;
/** Teto de segurança por direção (5 páginas de 200): cobre a conta de uma empresa pequena sem varrer o razão inteiro. */
const MAX_PAGES = 5;

async function listDirection(direction: FinanceDirection): Promise<Invoice[]> {
  const out: Invoice[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await listTitles({ direction, page, pageSize: PAGE_SIZE });
    out.push(...result.items.map(titleToInvoice));
    if (out.length >= result.total || result.items.length === 0) break;
  }
  return out;
}

/**
 * Receber e pagar. O perfil pode ver só uma das direções (o servidor responde 403 na outra): uma direção
 * negada não derruba a outra; só falha quando as duas falham.
 */
export async function listInvoices(): Promise<Invoice[]> {
  const settled = await Promise.allSettled([listDirection("receber"), listDirection("pagar")]);
  const ok = settled.filter((r): r is PromiseFulfilledResult<Invoice[]> => r.status === "fulfilled");
  if (ok.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
  return ok.flatMap((r) => r.value);
}
