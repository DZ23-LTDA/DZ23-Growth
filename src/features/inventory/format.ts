/**
 * F5-F2 — textos, quantidade, dinheiro, datas e origem dos movimentos do estoque.
 *
 * O navegador só FORMATA o que o servidor devolve: quantidade em milésimos inteiros (`*Milli`), dinheiro em centavos
 * inteiros (`*Cents`), custo médio já pronto em texto com 4 casas (`"11.0000"`). Nenhuma conta de saldo, custo ou total
 * é feita aqui; as únicas contas são de calendário (dias até a validade), que não são dinheiro nem estoque.
 */
import { formatBRL, fromCents } from "@/lib/money";

import type { ProductionStatus } from "./api";

const SAO_PAULO = "America/Sao_Paulo";

function groupThousands(whole: string): string {
  return whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ".");
}

/** Milésimos → "1.234,567", sem zeros à direita (7000 → "7"), com a unidade quando o servidor a manda. */
export function formatQty(qtyMilli: number, unit?: string | null): string {
  if (typeof qtyMilli !== "number" || !Number.isFinite(qtyMilli)) return "—";
  const negative = qtyMilli < 0;
  const abs = Math.abs(Math.trunc(qtyMilli));
  const whole = groupThousands(String(Math.trunc(abs / 1000)));
  const fraction = String(abs % 1000).padStart(3, "0").replace(/0+$/u, "");
  const text = `${negative ? "-" : ""}${whole}${fraction ? `,${fraction}` : ""}`;
  return unit ? `${text} ${unit}` : text;
}

/** Milésimos → texto do campo de quantidade ("1234,5"), sem separador de milhar: volta ao formulário como a pessoa digitaria. */
/**
 * FIX-O11A (REQ-F5-025): durante a contagem cega o servidor não manda a quantidade para quem conta (lotes, giro, reposição).
 * A tela não inventa número: mostra este texto onde o saldo não veio.
 */
export const BLIND_COUNT_LABEL = "Oculto (contagem cega)";
export function blindQty(qtyMilli: number | undefined, unit?: string | null): string {
  return qtyMilli === undefined ? BLIND_COUNT_LABEL : formatQty(qtyMilli, unit);
}

/**
 * FIX-O13B (T-O12-03): quantidade da linha da rota ANTIGA de movimentos (unidades, não milésimos). Linha em contagem cega
 * (`blindCount`, sem `quantity`) → "Oculto (contagem cega)"; sem quantidade e sem contagem → `undefined` (a tela mostra "—").
 */
export function legacyMovementQuantity(movement: { quantity?: number; blindCount?: boolean }): number | string | undefined {
  return movement.blindCount ? BLIND_COUNT_LABEL : movement.quantity;
}

export function qtyInputText(qtyMilli: number): string {
  const abs = Math.abs(Math.trunc(qtyMilli));
  const fraction = String(abs % 1000).padStart(3, "0").replace(/0+$/u, "");
  return `${qtyMilli < 0 ? "-" : ""}${Math.trunc(abs / 1000)}${fraction ? `,${fraction}` : ""}`;
}

/** Centavos → "R$ 40,00" (o servidor manda centavos inteiros; aqui só se escreve). */
export function formatMoney(cents: number): string {
  return formatBRL(fromCents(cents));
}

/** Custo médio do servidor ("11.0000", "1234.5678") → "R$ 11,0000" com as 4 casas que o servidor deu. */
export function formatUnitCost(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(text.trim());
  if (!match) return text;
  const decimals = (match[3] ?? "").padEnd(4, "0");
  return `R$ ${match[1]}${groupThousands(match[2]!)},${decimals}`;
}

/** AAAA-MM-DD → DD/MM/AAAA ("—" quando vazio). */
export function formatDay(value: string | null | undefined): string {
  if (!value) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
}

/** Instante ISO → "DD/MM/AAAA HH:mm" no fuso de São Paulo. */
export function formatDateTimeBR(iso: string | null | undefined): string {
  if (!iso) return "—";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: SAO_PAULO, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(time));
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("day")}/${pick("month")}/${pick("year")} ${pick("hour")}:${pick("minute")}`;
}

/** Hoje (AAAA-MM-DD) no fuso de São Paulo: a data de negócio da empresa. */
export function todayInSaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: SAO_PAULO, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function parseDay(day: string): number {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return Date.UTC(year, month - 1, date);
}

/** Soma dias de calendário a uma data AAAA-MM-DD. */
export function addDays(day: string, days: number): string {
  return new Date(parseDay(day) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Dias de calendário de `from` até `to` (negativo quando `to` já passou). */
function daysUntil(from: string, to: string): number {
  return Math.round((parseDay(to) - parseDay(from)) / 86_400_000);
}

export type LotUrgency = "vencido" | "ate7" | "ate30" | "em-dia" | "sem-validade";

export const LOT_URGENCY_LABELS: Readonly<Record<LotUrgency, string>> = {
  vencido: "Vencido",
  ate7: "Vence em até 7 dias",
  ate30: "Vence em até 30 dias",
  "em-dia": "Em dia",
  "sem-validade": "Sem validade",
};

/** Faixa de validade do lote. `expired` é o que o servidor diz (validade antes de hoje); as faixas de 7 e 30 dias são de calendário. */
export function lotUrgency(expiresOn: string | null, expired: boolean, today: string): LotUrgency {
  if (expired) return "vencido";
  if (!expiresOn) return "sem-validade";
  const days = daysUntil(today, expiresOn);
  if (days < 0) return "vencido";
  if (days <= 7) return "ate7";
  if (days <= 30) return "ate30";
  return "em-dia";
}

const KIND_LABELS: Readonly<Record<string, string>> = {
  purchase_receipt: "Compra",
  purchase_return: "Devolução de compra",
  sale_output: "Venda",
  sale_reversal: "Estorno de venda",
  pos_sale: "Venda no caixa",
  pos_reversal: "Estorno de venda no caixa",
  transfer_out: "Transferência (saída)",
  transfer_in: "Transferência (entrada)",
  count_adjustment: "Ajuste de inventário",
  production_consume: "Consumo na produção",
  production_output: "Produção",
  service_order_consume: "Consumo na ordem de serviço",
  service_order_reversal: "Estorno de ordem de serviço",
  entry: "Entrada manual",
  output: "Saída manual",
  adjustment: "Ajuste",
  opening_balance: "Saldo inicial",
};

export function movementKindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

/** FIX-O8 G-25: nome da situação da ordem de produção (um só lugar para a lista e para o painel da ordem). */
export const PRODUCTION_STATUS_LABELS: Readonly<Record<ProductionStatus, string>> = {
  rascunho: "Rascunho",
  concluida: "Concluída",
  cancelada: "Cancelada",
  estornada: "Estornada",
};

export interface OriginInfo {
  label: string;
  /** Rota da tela de origem; `null` quando a origem não tem tela própria (lançamento manual) ou ela ainda não existe. */
  to: string | null;
}

const enc = encodeURIComponent;

/** De onde veio o movimento e para onde a pessoa vai para ver o documento. */
export function originInfo(kind: string, originId: string): OriginInfo {
  switch (kind) {
    case "venda": return { label: "Venda", to: `/dashboard/vendas?documento=${enc(originId)}` };
    case "pdv_venda": return { label: "Venda no caixa", to: null };
    case "pdv_cancelamento": return { label: "Cancelamento no caixa", to: null };
    case "purchase_receipt": return { label: "Recebimento de compra", to: `/dashboard/compras?aba=recebimentos&recebimento=${enc(originId)}` };
    // Compras abre o recebimento por `?recebimento=` e, desde a FIX-O7 (P-d), a devolução por `?devolucao=`.
    case "purchase_return": return { label: "Devolução de compra", to: `/dashboard/compras?aba=devolucoes&devolucao=${enc(originId)}` };
    // Junção da onda 7: o detalhe da OS é `/dashboard/ordens-de-servico/:id` (E5).
    case "ordem_servico": return { label: "Ordem de serviço", to: `/dashboard/ordens-de-servico/${enc(originId)}` };
    // `contagem` e `producao` apontam para as abas da F3 (onda 8), que precisa ler `?aba=inventario&contagem=` e
    // `?aba=producao&ordem=`.
    case "transferencia": return { label: "Transferência", to: `/dashboard/estoque?aba=transferencias&transferencia=${enc(originId)}` };
    case "contagem": return { label: "Inventário", to: `/dashboard/estoque?aba=inventario&contagem=${enc(originId)}` };
    case "producao": return { label: "Ordem de produção", to: `/dashboard/estoque?aba=producao&ordem=${enc(originId)}` };
    case "nota_importada": return { label: "Nota fiscal recebida", to: "/dashboard/fiscal?aba=recebidas" };
    case "estoque_manual": return { label: "Lançamento manual", to: null };
    case "estorno_manual": return { label: "Estorno manual", to: null };
    default: return { label: kind, to: null };
  }
}
