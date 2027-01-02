/**
 * F5-H3 — apoio dos testes do Início, do sino e da busca da F5: dados SINTETICOS e um "servidor" falso por caminho. Os testes
 * trocam `@/lib/api` por `vi.fn()` e ligam `operationsRoutes` nele. Os números são do servidor falso; os testes usam valores que
 * nenhuma conta do navegador acertaria (por exemplo 7 + 5 ≠ 11) para provar que a tela só mostra o que veio.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { apiError, ok, type ApiRoutes } from "@/test/parties";
import type { Tenant } from "@/types/tenant";

import type { OrderStatus } from "@/features/purchases/api";
import type { ServiceOrderStatus } from "@/features/service-orders/api";

import type { CostAlertDto, ExpiryAlertDto, PosOverviewDto } from "./operations-api";

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

export function renderOperations(ui: ReactElement, url = "/dashboard") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>
        <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
  return { client, ...view };
}

export interface FakeOperations {
  /** `GET /api/inventory/v2/analytics/replenishment?onlySuggested=true` → total. */
  belowMinimum: number;
  expiry: { count: number; alerts: ExpiryAlertDto[] };
  orders: Record<OrderStatus, number>;
  /** Notas aptas a dar entrada (sem filtro de data) e as que esperam há 3 dias ou mais (com `to`). */
  notes: number;
  staleNotes: number;
  costAlerts: CostAlertDto[];
  /** `count` do servidor (o total visível, independente do `limit`); sem valor, o tamanho de `costAlerts`. */
  costCount?: number;
  costVisible: boolean;
  pos: PosOverviewDto;
  osCounts: Record<ServiceOrderStatus, number>;
  osToday: number;
  /** `GET /api/inbox/number-changes` → trocas de dono de número nos últimos dias (SEG-13). */
  numberChanges: number;
  /** REQ-F3-022: pagamentos avisados sem baixa (GET /api/finance/payment-notices/stopped). */
  stoppedNotices: Array<{ chargeId: string }>;
  /** REQ-F3-022: estornos avisados sem registro, na mesma rota. */
  refundNotices: Array<{ id: string }>;
  /** Chamadas feitas, na ordem. */
  calls: Array<{ path: string; query: Record<string, unknown> }>;
  /** `GET <caminho>` → erro lançado (a chave é o caminho sem a consulta). */
  failures: Map<string, unknown>;
}

export const POS_EMPTY: PosOverviewDto = {
  generatedAt: "2026-12-19T20:00:00.000Z",
  openShifts: { count: 0, longOpen: { thresholdHours: 14, count: 0, items: [] } },
  offlinePending: { count: 0 },
};

export function newOperations(partial: Partial<FakeOperations> = {}): FakeOperations {
  return {
    belowMinimum: 0,
    expiry: { count: 0, alerts: [] },
    orders: { rascunho: 0, aguardando_aprovacao: 0, aprovado: 0, parcialmente_recebido: 0, recebido: 0, cancelado: 0 },
    notes: 0,
    staleNotes: 0,
    costAlerts: [],
    costVisible: true,
    pos: POS_EMPTY,
    osCounts: { aberta: 0, agendada: 0, em_execucao: 0, aguardando_aceite: 0, concluida: 0, faturada: 0, cancelada: 0 },
    osToday: 0,
    numberChanges: 0,
    stoppedNotices: [],
    refundNotices: [],
    calls: [],
    failures: new Map(),
    ...partial,
  };
}

export function failWith(fake: FakeOperations, path: string, status = 500): void {
  fake.failures.set(path, status === 403 ? apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso.") : apiError(status, "INTERNAL", "Falhou."));
}

/** O servidor falso das leituras do Início e do sino (só GET). */
export function operationsRoutes(fake: FakeOperations): ApiRoutes {
  return {
    get: (path, arg) => {
      const query = ((arg as { query?: Record<string, unknown> } | undefined)?.query ?? {});
      // FUSO-TELAS: o "hoje" vem do fuso da empresa (`useBusinessDay`); a empresa dos testes está em Brasília. Não é leitura do Início: fica fora de `calls`.
      if (/^\/api\/companies\/[^/]+\/settings$/u.test(path)) return ok({ tenantId: "ws-a", companyId: "empresa-a", businessTimezone: "America/Sao_Paulo" });
      // Aviso de perfil que precisa de escolha: nenhum aqui (tem teste próprio) e fora de `calls`, como o fuso.
      if (path === "/api/access/profiles") return ok({ items: [] });
      fake.calls.push({ path, query });
      const failure = fake.failures.get(path);
      if (failure) throw failure;
      switch (path) {
        case "/api/inventory/v2/analytics/replenishment":
          return ok({ generatedAt: "2026-12-19T12:00:00.000Z", page: 1, pageSize: 1, total: fake.belowMinimum, items: [] });
        case "/api/inventory/v2/lots/expiry-alerts":
          return ok(fake.expiry);
        case "/api/purchases/orders":
          return ok({ items: [], total: 0, counters: fake.orders, partial: false });
        case "/api/fiscal/v2/received": {
          // Só os contadores do sino fiscal da F4 (sem filtro nenhum): não é a contagem das notas sem entrada.
          const enterableFilters = ["model", "providerStatus", "entered", "to"].some((name) => query[name] !== undefined);
          if (!enterableFilters) return ok({ items: [], total: 0, counters: { toManifest: 0, dueIn7Days: 0 } });
          // G-13 (triagem O9): a contagem das notas sem entrada exige os TRÊS filtros; um filtro trocado ou esquecido é 400, não um total.
          if (query.model !== "nfe" || query.providerStatus !== "autorizada" || query.entered !== "nao") {
            throw apiError(400, "VALIDATION_ERROR", "Filtros da nota recebida sem entrada ausentes ou trocados.");
          }
          return ok({ items: [], total: query.to === undefined ? fake.notes : fake.staleNotes, counters: { toManifest: 0, dueIn7Days: 0 } });
        }
        case "/api/fiscal/v2/received/alerts":
          return ok({ count: 0, alerts: [] });
        case "/api/purchases/costs/alerts":
          return ok({ items: fake.costAlerts, count: fake.costCount ?? fake.costAlerts.length, costVisible: fake.costVisible });
        case "/api/pos/v2/overview":
          return ok(fake.pos);
        case "/api/inbox/number-changes":
          return ok({ recent: fake.numberChanges, items: [] });
        case "/api/finance/payment-notices/stopped":
          return ok({ items: fake.stoppedNotices, refunds: fake.refundNotices });
        case "/api/service-orders":
          return ok({ orders: [], total: query.from === undefined ? 0 : fake.osToday, counts: fake.osCounts });
        default:
          throw new Error(`chamada inesperada: GET ${path}`);
      }
    },
  };
}
