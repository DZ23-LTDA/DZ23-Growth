import type { BrowserContext, Route } from "@playwright/test";
import { PRESET_PROFILES } from "../../backend/api/src/access-control/presets";
import { WORKSPACE_ACCESS_RESOURCE_MAP } from "../../backend/api/src/access-control/workspace-resource-map";
import type { ConfigService } from "../../backend/api/src/config/config.service";
import { DashboardInsightService } from "../../backend/api/src/dashboard/dashboard-insight.service";
import { DashboardService } from "../../backend/api/src/dashboard/dashboard.service";
import { dashboardResources, type DashboardResource } from "../../backend/api/src/dashboard/dashboard.types";
import { resolveSofiaRuntimeReadiness } from "../../backend/api/src/observability/sofia-runtime-readiness";
import { presetOf, type Persona } from "./seller-session";

/**
 * Contrato REAL dos endpoints que a simulação da I2/I3 responde com 503 (F1-J1).
 *
 * A I2/I3 simulam "serviço fora do ar" no Início e na Sofia (`/api/dashboard/summary`,
 * `/api/dashboard/insight`, `/api/observability/sofia`). Em uma stack local de verdade nenhum dos
 * três depende de serviço externo para responder: o resumo soma os registros da empresa, o insight
 * sem modelo de linguagem volta `status: "unavailable"` e a observabilidade conta linhas do banco.
 * O aceite da J1 exige zero 5xx, então aqui eles respondem o que o backend responde para uma
 * empresa recém-criada — calculado pelas MESMAS classes do backend, com zero registros, e não à mão:
 *   - resumo: `DashboardService.summary` com os datasets que o perfil vê (`dashboardAccessForProfile`);
 *   - insight: `DashboardInsightService.generate` sem provedor (o caminho de uma stack sem LLM);
 *   - observabilidade: o corpo do handler com todas as contagens zeradas e a prontidão da Sofia
 *     resolvida sem nenhum serviço configurado (`resolveSofiaRuntimeReadiness`).
 *
 * Registrado depois da sessão simulada, então atende antes dela. Só GET.
 */
const TENANT_ID = "tenant-a";
const COMPANY_ID = "empresa-a";

/** Mesmo critério de `dashboardAccessForProfile` (public-dashboard.ts) com o perfil pronto da pessoa. */
export function dashboardAccessFor(persona: Persona): Set<DashboardResource> {
  if (persona === "dono") return new Set(dashboardResources);
  const grants = PRESET_PROFILES[presetOf(persona)].grants;
  const sees = (resource: string) => grants.some((grant) => grant.resource === resource && grant.actions.includes("view"));
  return new Set(
    dashboardResources.filter((resource) => {
      // F3-C4: o financeiro do Início vem do razão: vê contas a receber OU a pagar.
      if (resource === "finance") return sees("finance_receivables") || sees("finance_payables");
      return sees(WORKSPACE_ACCESS_RESOURCE_MAP[resource]);
    }),
  );
}

function period(url: URL, fallbackDays: number) {
  const to = url.searchParams.get("to") ? new Date(url.searchParams.get("to")!) : new Date();
  const from = url.searchParams.get("from")
    ? new Date(url.searchParams.get("from")!)
    : new Date(to.getTime() - fallbackDays * 86_400_000);
  return { from, to };
}

async function emptySummary(url: URL, persona: Persona) {
  const { from, to } = period(url, 180);
  const service = new DashboardService({ listAll: async () => [] });
  return service.summary(
    {
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      from,
      to,
      timezone: url.searchParams.get("timezone") ?? "UTC",
      page: Number(url.searchParams.get("page") ?? 1),
      pageSize: Number(url.searchParams.get("pageSize") ?? 25),
    },
    dashboardAccessFor(persona),
  );
}

/** Configuração de uma stack local sem Sofia: nenhum provedor, nenhum Qdrant, nenhum Ollama. */
const NO_SOFIA_CONFIG = {
  get: (key: string) => {
    if (key === "SOFIA_ENTERPRISE_ENABLED") return false;
    if (key === "QDRANT_VECTOR_SIZE") return 768;
    if (key === "SOFIA_LLM_PROVIDER") return "auto";
    return undefined;
  },
} as unknown as ConfigService;

const refuseFetch = (async () => {
  throw new Error("sem rede no teste");
}) as typeof fetch;

async function emptySofiaObservability(url: URL) {
  const { from, to } = period(url, 30);
  const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedCostUsdMicros: 0 };
  return {
    period: { from: from.toISOString(), to: to.toISOString() },
    conversations: { total: 0, inbound: 0, outbound: 0, answered: 0, failures: 0, averageLatencyMs: null, audio: 0, images: 0, documents: 0 },
    multimodal: { audio: 0, images: 0, documents: 0, failures: 0, averageLatencyMs: null, providers: [] },
    handoffs: { total: 0, pending: 0, resolved: 0 },
    quality: { total: 0, positive: 0, negative: 0, positiveRate: null, source: "team_evaluation" },
    executions: { total: 0, completed: 0, failed: 0, denied: 0, averageDurationMs: null, providers: [] },
    costs: {
      toolOperations: 0,
      toolCostUnits: 0,
      toolFailures: 0,
      ...zeroUsage,
      llmCostStatus: "not_reported_by_provider",
      byChannel: [],
      byUser: [],
    },
    runtime: await resolveSofiaRuntimeReadiness(NO_SOFIA_CONFIG, refuseFetch),
    hasData: false,
  };
}

/** Responde com o contrato real os três endpoints que a simulação base devolve como 503. */
export async function routeRealContract(context: BrowserContext, apiUrl: string, persona: Persona): Promise<void> {
  const origin = new URL(apiUrl).origin;
  const handlers: Record<string, (url: URL) => Promise<unknown>> = {
    "/api/dashboard/summary": (url) => emptySummary(url, persona),
    "/api/dashboard/insight": async (url) =>
      new DashboardInsightService(undefined).generate(await emptySummary(url, persona), { tenantId: TENANT_ID, companyId: COMPANY_ID }),
    "/api/observability/sofia": emptySofiaObservability,
  };
  await context.route(
    (url) => url.origin === origin && Object.hasOwn(handlers, url.pathname),
    async (route: Route) => {
      const request = route.request();
      if (request.method() !== "GET") return route.fallback();
      const url = new URL(request.url());
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: {
          "access-control-allow-origin": request.headers().origin ?? "*",
          "access-control-allow-credentials": "true",
        },
        body: JSON.stringify({ success: true, data: await handlers[url.pathname]!(url) }),
      });
    },
  );
}
