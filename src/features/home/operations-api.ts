/**
 * F5-H3 — leituras do Início e do sino para estoque, compras, caixa e ordens de serviço. Cada função pede ao servidor da própria
 * tela um número que ELE contou (`total`, `count`, `counters`); o navegador não soma nem decide prazo. Como no Início financeiro,
 * nenhuma leitura troca a tela por um aviso global de erro (`skipGlobalErrorHandler`): cada linha mostra o seu próprio erro.
 *
 * Falha nunca vira zero: resposta fora do formato lança erro (a linha mostra "tentar de novo"), em vez de fingir "nenhum".
 */
import { api } from "@/lib/api";

import { listOrders, listEnterableNotes, type OrderListPage } from "@/features/purchases/api";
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
  return { count: serverCount(data?.count, "lotes vencendo"), alerts: Array.isArray(data?.alerts) ? (data.alerts as ExpiryAlertDto[]) : [] };
}

/* ------------------------------------------------------------------------------------------------
 * Compras
 * ---------------------------------------------------------------------------------------------- */

/** Pedidos por situação, no recorte que a pessoa vê (o servidor conta; uma linha basta para os contadores). */
export async function getPurchaseCounters(): Promise<OrderListPage["counters"]> {
  return (await listOrders({ limit: 1, offset: 0 })).counters;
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
export interface CostAlertsDto { items: CostAlertDto[]; costVisible: boolean }

/** Alertas "o custo de compra subiu mais de 10 %" (só para quem pode ver custo; senão, lista vazia). */
export async function getCostAlerts(limit = 100): Promise<CostAlertsDto> {
  const data = unwrapData<{ items?: unknown; costVisible?: unknown }>(await api.get("/api/purchases/costs/alerts", { query: { limit }, ...QUIET }));
  return { items: Array.isArray(data?.items) ? (data.items as CostAlertDto[]) : [], costVisible: data?.costVisible === true };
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
        items: Array.isArray(longOpen?.items) ? longOpen.items : [],
      },
    },
    offlinePending: { count: serverCount(data?.offlinePending?.count, "vendas offline pendentes") },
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
