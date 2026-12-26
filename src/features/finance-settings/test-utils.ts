/**
 * F3-I7 — apoio dos testes das Configurações do financeiro: um "servidor" falso por caminho e a empresa A.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `settingsRoutes` neles (mesmo padrão da F2/F3).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { MemoryRouter } from "react-router";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { apiError, ok } from "@/test/parties";
import type { Tenant } from "@/types/tenant";

import type { ApprovalPolicies, ApprovalPolicy, CancelledReturnsPreview, FinanceCategory, FinanceCostCenter, FinanceSettings, LateFact, LegacyReport, PeriodState, SavedDunningPolicy } from "./api";

export { apiError, ok };

const TENANT = {
  company: { id: "empresa-a", name: "Padaria Sol", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

export function renderSettings(ui: ReactElement, url = "/dashboard/configuracoes/financeiro") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    createElement(QueryClientProvider, { client }, createElement(TenantContext.Provider, { value: tenantValue }, createElement(MemoryRouter, { initialEntries: [url] }, ui))),
  );
  return { client, ...view };
}

const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const CAT = { vendas: id(1), servicos: id(2), tarifas: id(3), aluguel: id(4), predio: id(5), condominio: id(6), marketing: id(7), nivel4: id(8) };
export const CC_LOJA = id(100);
export const CONTA_ITAU = id(200);
export const CONTA_CAIXA = id(201);

function category(partial: Partial<FinanceCategory> & Pick<FinanceCategory, "id" | "name">): FinanceCategory {
  return { parentId: null, kind: "despesa", dreGroup: "despesas_operacionais", systemKey: null, active: true, position: 0, ...partial };
}

export const CATEGORIES: FinanceCategory[] = [
  category({ id: CAT.vendas, name: "Vendas de produtos", kind: "receita", dreGroup: "receita_bruta", systemKey: "vendas_produtos", position: 1 }),
  category({ id: CAT.servicos, name: "Prestação de serviços", kind: "receita", dreGroup: "receita_bruta", systemKey: "servicos", position: 2 }),
  category({ id: CAT.tarifas, name: "Tarifas bancárias", dreGroup: "despesas_financeiras", systemKey: "tarifas", position: 18 }),
  category({ id: CAT.aluguel, name: "Aluguel", position: 13 }),
  category({ id: CAT.predio, name: "Aluguel do prédio", parentId: CAT.aluguel, position: 1 }),
  category({ id: CAT.condominio, name: "Condomínio", parentId: CAT.aluguel, position: 2 }),
  category({ id: CAT.marketing, name: "Marketing", position: 15, active: false }),
];

export interface FakeSettingsServer {
  categories: FinanceCategory[];
  costCenters: FinanceCostCenter[];
  settings: FinanceSettings;
  accounts: Array<{ id: string; name: string; kind: string; active: boolean }>;
  dunning: SavedDunningPolicy;
  approvals: ApprovalPolicies;
  legacy: LegacyReport;
  /** R27 DIN-1: fechamento do mês (outubro e novembro de 2026 já terminaram). */
  period: { closedThrough: string | null; history: PeriodState["history"]; lateFacts: LateFact[]; cancelledReturns: CancelledReturnsPreview; openLateFacts: number };
  company: { businessTimezone?: string };
  calls: Array<{ method: string; path: string; body?: unknown }>;
  overrides: Map<string, (body: unknown) => unknown>;
}

export function newFake(): FakeSettingsServer {
  return {
    categories: CATEGORIES.map((c) => ({ ...c })),
    costCenters: [{ id: CC_LOJA, name: "Loja", code: "L01", active: true }],
    settings: { defaultFineBp: 200, defaultInterestMonthlyBp: 100, posCashAccountId: CONTA_CAIXA, posCardAccountId: null, chargesAccountId: CONTA_ITAU, paymentBatchAccountId: null },
    accounts: [
      { id: CONTA_ITAU, name: "Itaú empresa", kind: "corrente", active: true },
      { id: CONTA_CAIXA, name: "Caixa da empresa", kind: "caixa", active: true },
    ],
    dunning: {
      version: "v1",
      active: true,
      quietStart: "08:00",
      quietEnd: "20:00",
      allowSunday: false,
      whatsappTemplateName: null,
      whatsappTemplateLanguage: "pt_BR",
      steps: [
        { offsetDays: -3, channels: ["email"], templateKey: "lembrete_antes", attachCharge: true },
        { offsetDays: 0, channels: ["email", "sms"], templateKey: "vence_hoje", attachCharge: true },
        { offsetDays: 5, channels: ["email", "whatsapp"], templateKey: "atraso_leve", attachCharge: true },
      ],
    },
    approvals: { policies: [{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }], isDefault: false, version: "v1" },
    legacy: { notMigratedCount: 0, items: [], generatedAt: null },
    period: { closedThrough: null, history: [], lateFacts: [], cancelledReturns: noCancelledReturns(), openLateFacts: 0 },
    company: { businessTimezone: "America/Sao_Paulo" },
    calls: [],
    overrides: new Map(),
  };
}

export const noCancelledReturns = (): CancelledReturnsPreview => ({ items: [], totals: { reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0 }, more: false, previewHash: "0".repeat(64) });
const PERIOD_MONTHS = ["2026-11-30", "2026-10-31", "2026-09-30"];
function periodState(server: FakeSettingsServer): PeriodState {
  const { closedThrough, history } = server.period;
  return {
    closedThrough, history: [...history],
    closeOptions: PERIOD_MONTHS.filter((month) => closedThrough === null || month > closedThrough).map((month) => ({ month, closedThrough: month })),
    reopenOptions: PERIOD_MONTHS.slice(0, -1).filter((month) => closedThrough !== null && month <= closedThrough).map((month) => ({ month, closedThrough: PERIOD_MONTHS[PERIOD_MONTHS.indexOf(month) + 1]! })),
  };
}

type Handler = (path: string, arg?: unknown, options?: unknown) => unknown;

/** Rotas do servidor falso. Sobrescreva uma com `server.overrides.set("PUT /api/…", (body) => …)` (lançar = erro HTTP). */
export function settingsRoutes(server: FakeSettingsServer): Record<"get" | "post" | "patch" | "put" | "delete", Handler> {
  const forced = (method: string, path: string, body: unknown) => {
    const handler = server.overrides.get(`${method} ${path}`);
    return handler ? { hit: true as const, value: handler(body) } : { hit: false as const, value: undefined };
  };
  const record = (method: string, path: string, body?: unknown) => server.calls.push({ method, path, ...(body === undefined ? {} : { body }) });
  return {
    get: (path) => {
      record("GET", path);
      const f = forced("GET", path, undefined);
      if (f.hit) return f.value;
      if (path === "/api/finance/categories") return ok({ items: server.categories });
      if (path === "/api/finance/cost-centers") return ok({ items: server.costCenters });
      if (path === "/api/finance/settings") return ok({ settings: server.settings });
      if (path === "/api/finance/bank-accounts") return ok({ items: server.accounts });
      if (path === "/api/finance/dunning-policy") return ok({ policy: server.dunning });
      if (path === "/api/finance/approval-policies") return ok(server.approvals);
      if (path === "/api/finance/period-lock") return ok(periodState(server));
      if (path === "/api/finance/cancelled-returns") return ok(server.period.cancelledReturns);
      if (path.startsWith("/api/finance/late-facts?")) return ok({ items: server.period.lateFacts, total: server.period.lateFacts.length });
      if (path === "/api/users") return ok({ items: [{ id: "usuario-2", email: "ana@example.test", name: "Ana Gestora" }] });
      if (path === "/api/legacy-migration-report") return ok(server.legacy);
      throw new Error(`chamada inesperada: GET ${path}`);
    },
    post: (path, body) => {
      record("POST", path, body);
      const f = forced("POST", path, body);
      if (f.hit) return f.value;
      if (path === "/api/finance/categories") {
        const input = body as Partial<FinanceCategory>;
        const created = category({ id: id(900 + server.categories.length), name: input.name ?? "", ...(input.parentId ? { parentId: input.parentId } : {}), ...(input.kind ? { kind: input.kind } : {}), ...(input.dreGroup ? { dreGroup: input.dreGroup } : {}) });
        server.categories.push(created);
        return ok({ category: created });
      }
      const off = /^\/api\/finance\/categories\/([^/]+)\/deactivate$/u.exec(path);
      if (off) {
        const found = server.categories.find((c) => c.id === off[1])!;
        found.active = false;
        return ok({ category: found });
      }
      if (path === "/api/finance/cost-centers") {
        const input = body as { name: string; code: string | null };
        const created = { id: id(300 + server.costCenters.length), name: input.name, code: input.code, active: true };
        server.costCenters.push(created);
        return ok({ costCenter: created });
      }
      const offCc = /^\/api\/finance\/cost-centers\/([^/]+)\/deactivate$/u.exec(path);
      if (offCc) {
        const found = server.costCenters.find((c) => c.id === offCc[1])!;
        found.active = false;
        return ok({ costCenter: found });
      }
      if (path === "/api/finance/cancelled-returns/fix") {
        const { items, totals } = server.period.cancelledReturns;
        server.period.cancelledReturns = noCancelledReturns();
        return ok({ notes: items.length, totals });
      }
      if (path === "/api/finance/period-lock/preview") return ok({ preview: { previewHash: "a".repeat(64), summary: { entries: 3, cashInCents: 100_001, cashOutCents: 50, openLateFacts: server.period.openLateFacts, pendingStatementLines: 2 } } });
      if (path === "/api/finance/period-lock/close" || path === "/api/finance/period-lock/reopen") {
        const input = body as { closedThrough: string | null; reason?: string };
        const event = { id: `e${server.period.history.length}`, action: path.endsWith("close") ? "fechar" as const : "reabrir" as const, toThrough: input.closedThrough, reason: input.reason ?? null, createdAt: "2026-12-01T12:00:00.000Z" };
        server.period.history.unshift(event);
        server.period.closedThrough = input.closedThrough;
        return ok({ event });
      }
      const resolved = /^\/api\/finance\/late-facts\/([^/]+)\/resolve$/u.exec(path);
      if (resolved) {
        server.period.lateFacts = server.period.lateFacts.filter((fact) => fact.id !== resolved[1]);
        return ok({});
      }
      throw new Error(`chamada inesperada: POST ${path}`);
    },
    patch: (path, body) => {
      record("PATCH", path, body);
      const f = forced("PATCH", path, body);
      if (f.hit) return f.value;
      if (path === "/api/finance/settings") {
        server.settings = { ...server.settings, ...(body as Partial<FinanceSettings>) };
        return ok({ settings: server.settings });
      }
      const cat = /^\/api\/finance\/categories\/([^/]+)$/u.exec(path);
      if (cat) {
        const found = server.categories.find((c) => c.id === cat[1])!;
        Object.assign(found, body);
        return ok({ category: found });
      }
      const cc = /^\/api\/finance\/cost-centers\/([^/]+)$/u.exec(path);
      if (cc) {
        const found = server.costCenters.find((c) => c.id === cc[1])!;
        Object.assign(found, body);
        return ok({ costCenter: found });
      }
      throw new Error(`chamada inesperada: PATCH ${path}`);
    },
    put: (path, body) => {
      record("PUT", path, body);
      const f = forced("PUT", path, body);
      if (f.hit) return f.value;
      if (path === "/api/finance/dunning-policy") { server.dunning = { ...(body as SavedDunningPolicy), version: `${server.dunning.version}+` }; return ok({ policy: server.dunning }); }
      if (path === "/api/finance/approval-policies") { server.approvals = { policies: (body as { policies: ApprovalPolicy[] }).policies, isDefault: false, version: `${server.approvals.version}+` }; return ok(server.approvals); }
      throw new Error(`chamada inesperada: PUT ${path}`);
    },
    delete: (path) => { throw new Error(`chamada inesperada: DELETE ${path}`); },
  };
}

/** Liga os `vi.fn()` do `api` falso às rotas. */
export function wireApi(api: unknown, routes: ReturnType<typeof settingsRoutes>): void {
  const mock = api as Record<keyof typeof routes, { mockReset: () => void; mockImplementation: (fn: (...args: unknown[]) => Promise<unknown>) => void }>;
  for (const method of ["get", "post", "patch", "put", "delete"] as const) {
    mock[method].mockReset();
    mock[method].mockImplementation(async (path: unknown, arg?: unknown, options?: unknown) => routes[method](path as string, arg, options));
  }
}
