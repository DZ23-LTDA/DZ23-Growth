/**
 * F3-I1 — apoio dos testes do Financeiro: dados sintéticos e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `financeRoutes` nele (mesmo padrão da F2).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import type { AmountDue, TitleDetailData, TitleListItem, TitlesPage } from "./api";

export const CAT_ALUGUEL = "aaaaaaaa-0000-4000-8000-000000000001";
export const CAT_VENDAS = "aaaaaaaa-0000-4000-8000-000000000002";
export const CAT_SERVICOS = "aaaaaaaa-0000-4000-8000-000000000003";
export const CC_LOJA = "bbbbbbbb-0000-4000-8000-000000000001";
export const CC_OFICINA = "bbbbbbbb-0000-4000-8000-000000000002";
export const CONTA_ITAU = "cccccccc-0000-4000-8000-000000000001";
export const CONTA_CAIXA = "cccccccc-0000-4000-8000-000000000002";
export const PESSOA_PF = "dddddddd-0000-4000-8000-000000000001";
export const PESSOA_PJ = "dddddddd-0000-4000-8000-000000000002";
export const DOC_ID = "eeeeeeee-0000-4000-8000-000000000001";
export const PARC_1 = "ffffffff-0000-4000-8000-000000000001";
export const PARC_2 = "ffffffff-0000-4000-8000-000000000002";
export const BAIXA_1 = "99999999-0000-4000-8000-000000000001";

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

/** Monta com React Query (sem nova tentativa), empresa A e roteador de memória. */
export function renderFinance(ui: ReactElement, url = "/dashboard/financeiro") {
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

export function makeItem(overrides: Partial<TitleListItem> = {}): TitleListItem {
  return {
    installmentId: PARC_1,
    documentId: DOC_ID,
    direction: "receber",
    number: 1,
    installments: 1,
    partyId: PESSOA_PJ,
    partyName: "Padaria Sol",
    description: "Aluguel do espaço",
    documentNumber: null,
    competenceDate: "2026-12-01",
    dueDate: "2026-12-10",
    amountCents: 40000,
    paidCents: 0,
    openCents: 40000,
    status: "aberta",
    overdue: false,
    origin: "manual",
    originLabel: "Lançamento manual",
    documentStatus: "ativo",
    categoryIds: [CAT_ALUGUEL],
    categoryNames: ["Aluguel"],
    costCenterIds: [CC_LOJA],
    costCenterNames: ["Loja"],
    ownerId: "usuario-1",
    expectedBankAccountId: null,
    paymentMethod: null,
    dunningPaused: false,
    paidOn: null,
    createdAt: "2026-11-30T12:00:00.000Z",
    ...overrides,
  };
}

export function makePage(items: TitleListItem[], overrides: Partial<TitlesPage> = {}): TitlesPage {
  const sum = (pick: (item: TitleListItem) => number) => items.reduce((total, item) => total + pick(item), 0);
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 50,
    totals: {
      amountCents: sum((item) => item.amountCents),
      paidCents: sum((item) => item.paidCents),
      openCents: sum((item) => item.openCents),
      overdueCents: sum((item) => (item.overdue ? item.openCents : 0)),
    },
    partial: false,
    ...overrides,
  };
}

export function makeDetail(overrides: Partial<TitleDetailData> = {}): TitleDetailData {
  const base: TitleDetailData = {
    document: {
      id: DOC_ID, direction: "receber", partyId: PESSOA_PJ, description: "Aluguel do espaço", documentNumber: null, competenceDate: "2026-12-01",
      origin: "manual", originRef: null, totalCents: 40000, installmentsCount: 1, fineBp: 200, interestMonthlyBp: 100, status: "ativo",
      renegotiationId: null, ownerId: "usuario-1", notes: null, createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
      createdBy: "usuario-1", updatedBy: null,
    },
    originLabel: "Lançamento manual",
    locked: false,
    lockedMessage: null,
    allocations: [{ documentId: DOC_ID, line: 1, categoryId: CAT_ALUGUEL, costCenterId: CC_LOJA, amountCents: 40000, categoryName: "Aluguel", costCenterName: "Loja" }],
    installments: [{
      id: PARC_1, documentId: DOC_ID, number: 1, dueDate: "2026-12-10", amountCents: 40000, discountCents: 0, discountUntil: null, status: "aberta",
      paidCents: 0, openCents: 40000, expectedBankAccountId: null, paymentMethod: null, ownerId: "usuario-1", dunningPaused: false,
      cancelledAt: null, cancelReason: null, createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z", createdBy: "usuario-1", updatedBy: null,
    }],
    settlements: [],
    attachments: [],
    historyPath: `/api/audit/records/fin_documents/${DOC_ID}`,
  };
  return { ...base, ...overrides };
}

/** Detalhe de um título que nasceu da Venda nº 123 (origem travada). */
export function makeSaleDetail(): TitleDetailData {
  const base = makeDetail();
  return {
    ...base,
    document: { ...base.document, origin: "venda", originRef: "venda-123", documentNumber: "123", description: "Venda nº 123 · parcela 1/3" },
    originLabel: "Venda",
    locked: true,
    lockedMessage: "Este título veio da Venda nº 123. Altere pela venda.",
  };
}

export function paidDetail(): TitleDetailData {
  const base = makeDetail();
  return {
    ...base,
    installments: [{ ...base.installments[0]!, status: "paga", paidCents: 40000, openCents: 0 }],
    settlements: [{
      id: BAIXA_1, installmentId: PARC_1, kind: "baixa", reversalOf: null, paidOn: "2026-12-10", bankAccountId: CONTA_ITAU, principalCents: 40000,
      fineCents: 0, interestCents: 0, discountCents: 0, totalCents: 40000, method: "pix", source: "manual", sourceRef: null, reason: null,
      createdAt: "2026-12-10T12:00:00.000Z", createdBy: "usuario-1",
    }],
  };
}

export const DUE_2_DAYS: AmountDue = { principalCents: 40000, fineCents: 800, interestCents: 27, discountCents: 0, totalCents: 40827, lateDays: 2 };

export interface FakeFinance {
  titles: TitleListItem[];
  detail: TitleDetailData;
  amountDue: AmountDue;
  calls: Array<{ method: string; path: string; body?: unknown; query?: Record<string, unknown> }>;
  /** Respostas forçadas por "MÉTODO caminho" (lança o erro ou devolve o valor). */
  overrides: Map<string, (body: unknown) => unknown>;
  suggestion: { categoryId: string; categoryName: string; source: "historico" | "regra_conciliacao"; uses?: number } | null;
  /** Faz o POST /documents esperar até `release()` (clique duplo, tentativa repetida). */
  hold: { promise: Promise<void> | null };
}

export function newFake(partial: Partial<FakeFinance> = {}): FakeFinance {
  return {
    titles: partial.titles ?? [makeItem()],
    detail: partial.detail ?? makeDetail(),
    amountDue: partial.amountDue ?? DUE_2_DAYS,
    calls: [],
    overrides: new Map(),
    suggestion: partial.suggestion ?? null,
    hold: { promise: null },
  };
}

export const CATEGORIES = [
  { id: CAT_ALUGUEL, name: "Aluguel", kind: "despesa", active: true, parentId: null },
  { id: CAT_VENDAS, name: "Vendas", kind: "receita", active: true, parentId: null },
  { id: CAT_SERVICOS, name: "Serviços", kind: "receita", active: true, parentId: null },
];
export const COST_CENTERS = [{ id: CC_LOJA, name: "Loja", code: null, active: true }, { id: CC_OFICINA, name: "Oficina", code: null, active: true }];
export const BANK_ACCOUNTS = [
  { id: CONTA_ITAU, name: "Itaú empresa", kind: "conta_corrente", isDefault: true, active: true },
  { id: CONTA_CAIXA, name: "Caixa da loja", kind: "caixa", isDefault: false, active: true },
];

/** Pessoas do cadastro (formato de `/api/parties`). */
export const PARTIES = [
  { id: PESSOA_PF, kind: "pf", roles: ["customer"], name: "Maria Souza", active: true, tags: [], addresses: [], contacts: [] },
  { id: PESSOA_PJ, kind: "pj", roles: ["customer", "supplier"], name: "Padaria Sol", active: true, tags: [], addresses: [], contacts: [] },
];

/** Liga o `api` falso a um servidor de financeiro em memória. */
export function financeRoutes(server: FakeFinance): ApiRoutes {
  const forced = (method: string, path: string, body: unknown) => {
    const handler = server.overrides.get(`${method} ${path}`);
    return handler ? { hit: true, value: handler(body) } : { hit: false, value: undefined };
  };
  return {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
      server.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
      const f = forced("GET", path, undefined);
      if (f.hit) return f.value;
      if (path === "/api/finance/titles") {
        const direction = query?.direction;
        return ok(makePage(server.titles.filter((item) => !direction || item.direction === direction)));
      }
      if (/^\/api\/finance\/documents\/[^/]+$/u.test(path)) return ok({ document: server.detail });
      if (path.endsWith("/amount-due")) return ok({ amountDue: server.amountDue });
      // FUSO-TELAS: o "hoje" das telas vem do fuso da empresa (`useBusinessDay`); a empresa dos testes está em Brasília.
      if (/^\/api\/companies\/[^/]+\/settings$/u.test(path)) return ok({ tenantId: "ws-a", companyId: "empresa-a", businessTimezone: "America/Sao_Paulo" });
      if (path === "/api/finance/categories") return ok({ items: CATEGORIES });
      if (path === "/api/finance/cost-centers") return ok({ items: COST_CENTERS });
      if (path === "/api/finance/bank-accounts") return ok({ items: BANK_ACCOUNTS });
      if (path === "/api/finance/settings") return ok({ settings: { defaultFineBp: 200, defaultInterestMonthlyBp: 100 } });
      if (path === "/api/finance/suggestions/category") return ok({ suggestion: server.suggestion });
      const partyMatch = /^\/api\/parties\/([^/]+)$/u.exec(path);
      if (partyMatch) {
        const found = PARTIES.find((party) => party.id === partyMatch[1]);
        if (!found) throw apiError(404, "PARTY_NOT_FOUND", "Pessoa não encontrada.");
        return ok(found);
      }
      if (path === "/api/parties") return ok({ items: PARTIES, total: PARTIES.length, page: 1, pageSize: 100 });
      if (path === "/api/users") return ok({ items: [], total: 0 });
      if (path === "/api/finance/recurrences") return ok({ items: [], partial: false });
      if (path === "/api/finance/charges") return ok({ items: [], total: 0, page: 1, pageSize: 50 });
      if (/\/dunning$/u.test(path)) return ok({ installmentId: PARC_1, paused: false, status: "aberta", messages: [] });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, arg) => {
      server.calls.push({ method: "POST", path, body: arg });
      const f = forced("POST", path, arg);
      if (f.hit) return f.value;
      if (path === "/api/finance/documents") {
        const send = () => ok({ document: server.detail });
        return server.hold.promise ? server.hold.promise.then(send) : send();
      }
      if (/\/clone$/u.test(path)) {
        return ok({ draft: { direction: "receber", partyId: PESSOA_PJ, description: "Aluguel do espaço", documentNumber: null, competenceDate: "2026-12-01",
          allocations: [{ categoryId: CAT_ALUGUEL, costCenterId: CC_LOJA, amountCents: 40000 }], installments: [{ dueDate: "2026-12-10", amountCents: 40000 }],
          fineBp: 200, interestMonthlyBp: 100, expectedBankAccountId: null, paymentMethod: null, notes: null } });
      }
      if (/\/settle$/u.test(path)) return ok({ settlement: paidDetail().settlements[0], installment: paidDetail().installments[0] });
      if (/\/reschedule$/u.test(path)) return ok({ installment: server.detail.installments[0], charges: [] });
      if (/\/recurrences\/[^/]+\/(pause|resume|end)$/u.test(path)) return ok({ recurrence: {} });
      if (/\/reverse$/u.test(path)) return ok({ settlement: paidDetail().settlements[0], installment: server.detail.installments[0] });
      throw new Error(`POST inesperado ${path}`);
    },
    patch: (path, arg) => {
      server.calls.push({ method: "PATCH", path, body: arg });
      const f = forced("PATCH", path, arg);
      if (f.hit) return f.value;
      return ok({ document: server.detail });
    },
    delete: (path) => {
      server.calls.push({ method: "DELETE", path });
      const f = forced("DELETE", path, undefined);
      if (f.hit) return f.value;
      return ok({ deleted: true });
    },
  };
}

export { apiError };
