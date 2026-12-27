/**
 * F5-H3 — leituras do Início e do sino para estoque, compras, caixa e ordens de serviço. Cada função pede ao servidor da própria
 * tela um número que ELE contou (`total`, `count`, `counters`); o navegador não soma nem decide prazo. Como no Início financeiro,
 * nenhuma leitura troca a tela por um aviso global de erro (`skipGlobalErrorHandler`): cada linha mostra o seu próprio erro.
 *
 * Falha nunca vira zero: resposta fora do formato lança erro (a linha mostra "tentar de novo"), em vez de fingir "nenhum".
 */
import { api } from "@/lib/api";

import { listEnterableNotes, type OrderListPage, type OrderStatus } from "@/features/purchases/api";
import { listServiceOrders, type ServiceOrderList } from "@/features/service-orders/api";

const QUIET = { skipGlobalErrorHandler: true } as const;

function unwrapData<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

/** Contador do servidor: inteiro seguro e não negativo; qualquer outra coisa é resposta quebrada (nunca zero). */
export function serverCount(value: unknown, what: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new Error(`Resposta do servidor sem o total de ${what}.`);
}

/** Lista do servidor: o que não é lista é resposta quebrada (nunca "nenhum"). */
function serverList<T>(value: unknown, what: string): T[] {
  if (Array.isArray(value)) return value as T[];
  throw new Error(`Resposta do servidor sem a lista de ${what}.`);
}

/* ------------------------------------------------------------------------------------------------
 * Estoque
 * ---------------------------------------------------------------------------------------------- */

/** Produtos com o disponível no mínimo ou abaixo e sem pedido que cubra (a sugestão de compra do servidor): o `total` do filtro. */
export async function getBelowMinimumCount(): Promise<number> {
  const data = unwrapData<{ total?: unknown }>(await api.get("/api/inventory/v2/analytics/replenishment", {
    query: { onlySuggested: "true", page: 1, pageSize: 1 }, ...QUIET,
  }));
  return serverCount(data?.total, "produtos abaixo do mínimo");
}

export interface ExpiryAlertDto {
  id: string;
  lotCode: string;
  productName: string;
  daysLeft: number;
  title: string;
}

export interface ExpiryAlertsDto { count: number; alerts: ExpiryAlertDto[] }

/** Lotes ainda com saldo e com alerta de validade (o alerta mais urgente de cada lote). */
export async function getExpiryAlerts(limit = 1): Promise<ExpiryAlertsDto> {
  const data = unwrapData<{ count?: unknown; alerts?: unknown }>(await api.get("/api/inventory/v2/lots/expiry-alerts", { query: { limit }, ...QUIET }));
  return { count: serverCount(data?.count, "lotes vencendo"), alerts: serverList<ExpiryAlertDto>(data?.alerts, "lotes vencendo") };
}

/* ------------------------------------------------------------------------------------------------
 * Compras
 * ---------------------------------------------------------------------------------------------- */

const ORDER_STATUSES = ["rascunho", "aguardando_aprovacao", "aprovado", "parcialmente_recebido", "recebido", "cancelado"] as const satisfies readonly OrderStatus[];

/**
 * Pedidos por situação, no recorte que a pessoa vê (o servidor conta; uma linha basta para os contadores). G-14 (triagem O9): lê a
 * resposta crua (a lista de Compras completa os que faltam com zero) e cada situação tem de vir contada; faltando, lança erro.
 */
export async function getPurchaseCounters(): Promise<OrderListPage["counters"]> {
  const data = unwrapData<{ counters?: Partial<Record<OrderStatus, unknown>> }>(await api.get("/api/purchases/orders", { query: { limit: 1, offset: 0 }, ...QUIET }));
  const counters = {} as OrderListPage["counters"];
  for (const status of ORDER_STATUSES) counters[status] = serverCount(data?.counters?.[status], `pedidos (${status})`);
  return counters;
}

/** Notas de compra recebidas aptas a dar entrada e ainda sem entrada: o `total` do servidor. */
export async function getEnterableNotesCount(): Promise<number> {
  return serverCount((await listEnterableNotes({ limit: 1, offset: 0 })).total, "notas para dar entrada");
}

/**
 * Notas recebidas que esperam entrada desde `to` (data de emissão até este dia, `AAAA-MM-DD`): o `total` do servidor. O dia limite é
 * só um filtro (hoje menos 3 dias); quem conta é o servidor.
 */
export async function getStaleEnterableNotesCount(to: string): Promise<number> {
  const data = unwrapData<{ total?: unknown }>(await api.get("/api/fiscal/v2/received", {
    query: { model: "nfe", providerStatus: "autorizada", entered: "nao", to, limit: 1, offset: 0 }, ...QUIET,
  }));
  return serverCount(data?.total, "notas recebidas sem entrada");
}

export interface CostAlertDto { id: string; productName: string; message: string; increaseBp: number }
/** `count` é o total dos alertas visíveis contado pelo servidor (independente de `limit`); `items` é só a página. */
export interface CostAlertsDto { items: CostAlertDto[]; count: number; costVisible: boolean }

/** Alertas "o custo de compra subiu mais de 10 %" (só para quem pode ver custo; senão, lista vazia e `count` 0, do servidor). */
export async function getCostAlerts(limit = 100): Promise<CostAlertsDto> {
  const data = unwrapData<{ items?: unknown; count?: unknown; costVisible?: unknown }>(await api.get("/api/purchases/costs/alerts", { query: { limit }, ...QUIET }));
  const items = serverList<CostAlertDto>(data?.items, "alertas de custo");
  if (typeof data?.costVisible !== "boolean") throw new Error("Resposta do servidor sem a permissão de ver custo.");
  return { items, count: serverCount(data.count, "alertas de custo"), costVisible: data.costVisible };
}

/* ------------------------------------------------------------------------------------------------
 * Caixa
 * ---------------------------------------------------------------------------------------------- */

export interface PosLongShiftDto {
  id: string;
  terminalId: string | null;
  terminalName: string | null;
  operator: string;
  openedAt: string;
  hoursOpen: number;
}

export interface PosOverviewDto {
  generatedAt: string;
  openShifts: { count: number; longOpen: { thresholdHours: number; count: number; items: PosLongShiftDto[] } };
  offlinePending: { count: number };
  /** Vendas offline abaixo da alçada à espera de aprovação; o servidor só manda a quem pode aprovar vendas. */
  offlineApprovals?: { count: number };
  /** Vendas offline fora do normal dos últimos 7 dias; o servidor só manda a quem pode aprovar vendas. */
  offlineUnusual?: { count: number };
}

/** Turnos abertos, abertos há mais de 14 h e vendas offline com pendência (`GET /api/pos/v2/overview`, contados no servidor). */
export async function getPosOverview(): Promise<PosOverviewDto> {
  const data = unwrapData<Partial<PosOverviewDto>>(await api.get("/api/pos/v2/overview", QUIET));
  const longOpen = data?.openShifts?.longOpen;
  return {
    generatedAt: typeof data?.generatedAt === "string" ? data.generatedAt : "",
    openShifts: {
      count: serverCount(data?.openShifts?.count, "turnos abertos"),
      longOpen: {
        thresholdHours: serverCount(longOpen?.thresholdHours, "horas do turno longo"),
        count: serverCount(longOpen?.count, "turnos abertos há muito tempo"),
        // Junção FIX-O9 (mesmo defeito do G-01): sem a lista, erro; nunca "nenhum turno longo".
        items: serverList<PosLongShiftDto>(longOpen?.items, "turnos abertos há muito tempo"),
      },
    },
    offlinePending: { count: serverCount(data?.offlinePending?.count, "vendas offline pendentes") },
    ...(data?.offlineApprovals ? { offlineApprovals: { count: serverCount(data.offlineApprovals.count, "vendas offline a aprovar") } } : {}),
    ...(data?.offlineUnusual ? { offlineUnusual: { count: serverCount(data.offlineUnusual.count, "vendas offline fora do normal") } } : {}),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Ordens de serviço
 * ---------------------------------------------------------------------------------------------- */

/** OS abertas no dia `day` (`AAAA-MM-DD`, o dia de negócio da empresa): o `total` do servidor. */
export async function getServiceOrdersOpenedOn(day: string): Promise<number> {
  const page = await listServiceOrders({ limit: 1, offset: 0, from: day, to: day });
  return serverCount(page.total, "ordens de serviço de hoje");
}

/** Contadores por situação (sem filtro de data); `aguardando_aceite` é o que o cartão e o sino mostram. */
export async function getServiceOrderCounts(): Promise<ServiceOrderList["counts"]> {
  return (await listServiceOrders({ limit: 1, offset: 0 })).counts;
}

/* ------------------------------------------------------------------------------------------------
 * Atendimento
 * ---------------------------------------------------------------------------------------------- */

/** Números que a equipe disse que mudaram de dono nos últimos 7 dias, e ainda não desfeitos. */
export async function getRecentNumberChanges(): Promise<number> {
  return serverCount(unwrapData<{ recent?: unknown }>(await api.get("/api/inbox/number-changes", QUIET))?.recent, "números que mudaram de dono");
}
