import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { LIBRARY_COMPLETA, SINTETICO_METRIC, sinteticoResult } from "@/features/reports/test-utils";
import { ACCESS_DONO, savedView, serveApi, setServerProfile, type FakeCall, type FakeHandler } from "@/features/reports/test-utils-builder";
import { queryClient } from "@/lib/query-client";
import { apiError, apiMock, setViewport } from "@/test/parties";
import type { Tenant } from "@/types/tenant";

/**
 * J2-D19 — "Voltar à primeira página" depois do cursor recusado (o dia virou com "mês atual") precisa LER DE NOVO no servidor.
 * A página é a que a rota entrega e o cliente de consultas é o do app (staleTime de 5 minutos): com o cliente dos outros testes
 * (staleTime 0) o defeito não aparece. Só a rede é falsa; dados SINTETICOS.
 */
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: ACCESS_DONO, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(ACCESS_DONO, resource, action) }) };
});

import { ReportsPage } from "./ReportsPage";

const TENANT = {
  tenant: { company: { id: "empresa-1" }, workspace: { id: "ws-1" }, membership: { userId: "usuario-1", role: "owner" } } as unknown as Tenant,
  tenants: [], switchTenant: async () => undefined,
} satisfies TenantContextValue;

const VIEW = savedView();
const OLD_PERIOD = "Período 01/12/2026 a 31/12/2026";
const NEW_PERIOD = "Período 01/01/2027 a 01/01/2027";

/** O "servidor": antes da virada responde o período de dezembro; depois, recusa o cursor de dezembro e responde o de janeiro. */
let dayTurned = false;
function report(query: Record<string, string>) {
  const stamp = dayTurned ? "janeiro" : "dezembro";
  if (query.cursor !== undefined && !query.cursor.startsWith(`cursor-${stamp}`)) throw apiError(400, "REPORT_CURSOR_INVALID", "Esta continuação não vale mais SINTETICO.");
  const page = Number(query.page ?? "1");
  return sinteticoResult({
    period: dayTurned ? { from: "2027-01-01", to: "2027-01-01" } : { from: "2026-12-01", to: "2026-12-31" },
    page: { page, pageSize: 50, total: 120, nextCursor: page < 3 ? `cursor-${stamp}-${page}` : null },
  });
}

let calls: FakeCall[] = [];
function serve(path: string, handler: FakeHandler) {
  calls = serveApi(apiMock(http), {
    "GET /api/reports/views": () => ({ items: [VIEW] }),
    "GET /api/reports/library": () => ({ items: LIBRARY_COMPLETA }),
    "GET /api/reports/metrics": () => ({ items: [SINTETICO_METRIC] }),
    [`GET ${path}`]: handler,
  });
}

const page = (route: string) => render(
  <QueryClientProvider client={queryClient}>
    <TenantContext.Provider value={TENANT}>
      <MemoryRouter initialEntries={[route]}><ReportsPage /></MemoryRouter>
    </TenantContext.Provider>
  </QueryClientProvider>,
);

/** Avança até a 2ª página, vira o dia, toma a recusa do cursor, volta à primeira e avança de novo. */
async function walkThroughDayTurn(path: string) {
  const user = userEvent.setup();
  const reads = () => calls.filter((call) => call.path === path).map((call) => call.query);
  const next = () => screen.getByRole("button", { name: "Próxima página" });

  await screen.findByText("Página 1 de 3");
  expect(screen.getByText(OLD_PERIOD, { exact: false })).toBeInTheDocument();
  await user.click(next());
  await screen.findByText("Página 2 de 3");
  dayTurned = true;
  await user.click(next());
  expect(await screen.findByText("A lista mudou desde a última página")).toBeInTheDocument();
  const before = reads().length;

  await user.click(screen.getByRole("button", { name: "Voltar à primeira página" }));
  expect(await screen.findByText(NEW_PERIOD, { exact: false })).toBeInTheDocument();
  expect(screen.queryByText(OLD_PERIOD, { exact: false })).not.toBeInTheDocument();
  expect(reads().slice(before)).toEqual([expect.objectContaining({ page: "1" })]);
  expect(reads().at(-1)).not.toHaveProperty("cursor");

  await user.click(next());
  await screen.findByText("Página 2 de 3");
  expect(reads().at(-1)).toMatchObject({ page: "2", cursor: "cursor-janeiro-1" });
}

/** Cache de outro relatório, de outra visão e de outra empresa: a volta à primeira página não pode apagar. */
function seedNeighbours(keys: ReadonlyArray<ReadonlyArray<unknown>>) {
  for (const key of keys) queryClient.setQueryData(key, "SINTETICO");
  return () => keys.map((key) => queryClient.getQueryData(key));
}

beforeEach(() => {
  queryClient.clear();
  Object.values(http).forEach((fn) => fn.mockReset());
  setServerProfile(ACCESS_DONO);
  dayTurned = false;
  setViewport(1280);
  window.localStorage.clear();
});

describe("Relatórios — 'Voltar à primeira página' lê de novo no servidor (J2-D19)", () => {
  it("biblioteca: pede a página 1 outra vez, mostra o período novo e avança com o cursor novo", async () => {
    const path = "/api/reports/library/tarefas";
    serve(path, ({ query }) => ({ report: report(query) }));
    const neighbours = seedNeighbours([
      ["reports", "empresa-1", "result", "vendas", { page: 1 }],
      ["reports", "empresa-2", "result", "tarefas", { page: 1 }],
    ]);
    page("/dashboard/relatorios?aba=biblioteca&relatorio=tarefas");
    await walkThroughDayTurn(path);
    expect(neighbours()).toEqual(["SINTETICO", "SINTETICO"]);
  });

  it("visões salvas: pede a página 1 da visão outra vez, mostra o período novo e avança com o cursor novo", async () => {
    const path = `/api/reports/views/${VIEW.id}/run`;
    serve(path, ({ query }) => ({ view: VIEW, report: report(query) }));
    const neighbours = seedNeighbours([
      ["reports", "empresa-1", "builder", "view-run", "outra-visao", 1, null],
      ["reports", "empresa-2", "builder", "view-run", VIEW.id, 1, null],
      ["reports", "empresa-1", "result", "vendas", { page: 1 }],
    ]);
    page("/dashboard/relatorios?aba=visoes-salvas");
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${VIEW.name}` }));
    await walkThroughDayTurn(path);
    expect(neighbours()).toEqual(["SINTETICO", "SINTETICO", "SINTETICO"]);
  });
});
