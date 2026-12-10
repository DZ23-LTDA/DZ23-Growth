/**
 * F3-I5 — "servidor" falso por caminho para os testes dos relatórios (fluxo de caixa e DRE gerencial).
 * Os testes trocam `@/lib/api` por `vi.fn()` (`vi.mock`) e ligam `serve` nele.
 */
import { apiMock, ok, routeApi } from "@/test/parties";

import type { CashFlowReport, DreLayout, DreReport } from "./api";
import { BALANCES, BANK_ACCOUNTS, CATEGORIES, COST_CENTERS, cashFlow, copyLayout, dre, layout } from "./test-fixtures";

export interface Call { method: string; path: string; query?: Record<string, unknown>; body?: Record<string, unknown> }

export interface Scenario {
  cashFlow?: CashFlowReport | ((query: Record<string, unknown>) => CashFlowReport);
  dre?: (query: Record<string, unknown>) => DreReport;
  layouts?: DreLayout[];
  balances?: unknown;
  /** Erros por "MÉTODO caminho" (lança o erro). */
  errors?: Record<string, unknown>;
  /** Respostas forçadas por "MÉTODO caminho". */
  replies?: Record<string, (body: Record<string, unknown> | undefined) => unknown>;
}

export function serve(api: unknown, scenario: Scenario = {}): Call[] {
  const calls: Call[] = [];
  const mocked = apiMock(api);
  const forced = (method: string, path: string, body?: Record<string, unknown>) => {
    const key = `${method} ${path}`;
    if (scenario.errors?.[key]) throw scenario.errors[key];
    return scenario.replies?.[key] ? { value: scenario.replies[key]!(body) } : null;
  };
  routeApi(mocked, {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query ?? {};
      calls.push({ method: "GET", path, query });
      const hit = forced("GET", path);
      if (hit) return hit.value;
      if (path === "/api/finance/balances") return ok(scenario.balances ?? BALANCES);
      if (path === "/api/finance/cash-flow") {
        const report = scenario.cashFlow ?? cashFlow();
        return ok(typeof report === "function" ? report(query) : report);
      }
      if (path === "/api/finance/dre") return ok({ report: (scenario.dre ?? ((q) => dre(q.basis === "caixa" ? "caixa" : "competencia")))(query) });
      if (path === "/api/finance/dre-layouts") return ok({ items: scenario.layouts ?? [layout(), copyLayout()] });
      if (path === "/api/finance/bank-accounts") return ok({ items: BANK_ACCOUNTS });
      if (path === "/api/finance/categories") return ok({ items: CATEGORIES });
      if (path === "/api/finance/cost-centers") return ok({ items: COST_CENTERS });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, arg) => {
      const body = arg as Record<string, unknown> | undefined;
      calls.push({ method: "POST", path, ...(body ? { body } : {}) });
      const hit = forced("POST", path, body);
      if (hit) return hit.value;
      if (/\/duplicate$/u.test(path)) return ok({ layout: copyLayout({ name: String(body?.name ?? "Cópia de DRE padrão") }) });
      if (path === "/api/finance/dre-layouts") return ok({ layout: copyLayout({ name: String(body?.name ?? "Novo") }) });
      throw new Error(`POST inesperado ${path}`);
    },
    patch: (path, arg) => {
      const body = arg as Record<string, unknown> | undefined;
      calls.push({ method: "PATCH", path, ...(body ? { body } : {}) });
      const hit = forced("PATCH", path, body);
      if (hit) return hit.value;
      return ok({ layout: copyLayout({ ...(body?.name ? { name: String(body.name) } : {}) }) });
    },
    delete: (path) => {
      calls.push({ method: "DELETE", path });
      const hit = forced("DELETE", path);
      if (hit) return hit.value;
      return ok({ deleted: true });
    },
  });
  return calls;
}
