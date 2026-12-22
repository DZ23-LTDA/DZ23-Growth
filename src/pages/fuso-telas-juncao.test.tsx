import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { ReceivedList } from "@/features/fiscal/received/ReceivedList";
import { NOTE_1, makeReceived, newReceivedFake, receivedRoutes } from "@/features/fiscal/received/received-test-support";
import { PosSalesReportPanel } from "@/features/pos/PosSalesReportPanel";
import { api } from "@/lib/api";
import { apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { DashboardPage } from "./DashboardPage";

/*
 * JUNCAO-W6: J1 (Início), J2 (relatório do caixa) e J3 (notas recebidas) da FUSO-TELAS. O "hoje" das três é o da EMPRESA. Instantes
 * de 10/12/2026: 23h30 de 09/12 e 00h30 de 10/12 no relógio da empresa, em quatro fusos. Dados SINTETICO; relógio controlado.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const { fakeAccess } = await import("@/test/access");
  return { ...(await importOriginal<typeof import("@/features/access/useAccess")>()), useAccess: () => fakeAccess({ allow: ["fiscal_received", "pos"] as never }) };
});
const state = vi.hoisted(() => ({ settings: null as unknown, painel: [] as Array<Record<string, unknown>> }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { name: "Ana SINTETICO", permissions: [] } }) }));
vi.mock("@/features/missions/MissionsPanel", () => ({ MissionsPanel: () => null }));
vi.mock("@/features/missions/useMissions", () => ({ useMissions: () => ({ data: { missions: [], done: 0, total: 0 }, isPending: false, isError: false }) }));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { resolveBranchProfile } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => resolveBranchProfile("nao_definido") };
});
vi.mock("@/services/dashboard.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dashboard.service")>()),
  getDashboardSummary: vi.fn(async (filters: Record<string, unknown>) => { state.painel.push(filters); throw new Error("SINTETICO: só o pedido interessa"); }),
}));

const mocked = apiMock(api);
const EMPRESA = "empresa-sintetico";
const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;

const tenant = {
  tenant: {
    company: { id: EMPRESA, name: "Empresa SINTETICO", slug: EMPRESA, plan: "starter", branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
    workspace: { id: "ws", companyId: EMPRESA, name: "SINTETICO", slug: "ws" },
    membership: { id: "m", userId: "u", companyId: EMPRESA, workspaceId: "ws", role: "owner" },
  },
  tenants: [], switchTenant: async () => undefined,
} satisfies TenantContextValue;

function show(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenant}><MemoryRouter>{ui}</MemoryRouter></TenantContext.Provider>
    </QueryClientProvider>,
  );
}
const at = (instant: string) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(instant)); };
const caixa: Array<Record<string, unknown>> = [];

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  setViewport(1280);
  state.painel = [];
  caixa.length = 0;
  const received = receivedRoutes(newReceivedFake({ notes: [makeReceived({ id: NOTE_1, manifestationDeadline: "2026-12-12" })] }));
  routeApi(mocked, {
    ...received,
    get: (path, options) => {
      if (path === `/api/companies/${EMPRESA}/settings`) {
        if (state.settings instanceof Error) throw state.settings;
        if (state.settings === "pendente") return new Promise(() => undefined);
        return ok({ businessTimezone: state.settings });
      }
      if (path === "/api/pos/v2/terminals") return ok({ items: [] });
      if (path === "/api/pos/v2/reports/sales") {
        const query = (options as { query: Record<string, unknown> }).query;
        caixa.push(query);
        return ok({
          from: query.from, to: query.to, timeZone: state.settings, generatedAt: "2026-12-10T03:30:00.000Z", ownOnly: false,
          filters: { shiftId: null, terminalId: null, sellerId: null },
          totals: { salesCount: 0, totalCents: 0, discountCents: 0, averageTicketCents: 0, canceledCount: 0, canceledTotalCents: 0 },
          byPayment: [], bySeller: [], byProduct: { count: 0, limit: 100, items: [] },
        });
      }
      if (path === "/api/reports/library/vendas_do_caixa") return ok({ report: null });
      return received.get!(path, options);
    },
  });
});
afterEach(() => { vi.useRealTimers(); });

describe("J1: o período do Início conta no fuso da empresa", () => {
  it.each(FUSOS)("$zone vai ao servidor, mesmo com o computador em outro fuso", async ({ zone }) => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      state.settings = zone;
      show(<DashboardPage />);
      await waitFor(() => expect(state.painel.at(-1)).toMatchObject({ companyId: EMPRESA, period: "30d", timezone: zone }));
      expect(state.painel.every((filters) => filters.timezone === zone)).toBe(true);
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("fuso carregando ou com erro: avisa e não pede número nenhum", async () => {
    state.settings = "pendente";
    const view = show(<DashboardPage />);
    expect(await screen.findByText(/Lendo o fuso horário da empresa/u)).toBeInTheDocument();
    view.unmount();
    state.settings = new Error("SINTETICO");
    show(<DashboardPage />);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(state.painel).toEqual([]);
  });
});

describe("J2: o relatório do caixa sugere os últimos 30 dias da empresa", () => {
  it.each(FUSOS.flatMap(({ zone, antes, depois }) => [
    { zone, instant: antes, from: "2026-11-10", to: "2026-12-09" },
    { zone, instant: depois, from: "2026-11-11", to: "2026-12-10" },
  ]))("$zone em $instant: $from a $to", async ({ zone, instant, from, to }) => {
    at(instant);
    state.settings = zone;
    show(<PosSalesReportPanel />);
    await waitFor(() => expect(caixa.at(-1)).toMatchObject({ from, to }));
    expect(caixa.every((query) => query.to === to)).toBe(true);
    const hora = { "America/Noronha": "10/12, 01:30", "America/Sao_Paulo": "10/12, 00:30", "America/Manaus": "09/12, 23:30", "America/Rio_Branco": "09/12, 22:30" }[zone];
    expect(await screen.findByText(new RegExp(`calculado pelo servidor às ${hora}`, "u"))).toBeInTheDocument();
  });

  it("fuso com erro: campos vazios, aviso, e nada é pedido", async () => {
    state.settings = new Error("SINTETICO");
    show(<PosSalesReportPanel />);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("De")).toHaveValue("");
    expect(screen.getByLabelText("Até")).toHaveValue("");
    expect(caixa).toEqual([]);
  });
});

describe("J3: o prazo da nota recebida conta do dia da empresa", () => {
  it.each(FUSOS.flatMap(({ zone, antes, depois }) => [
    { zone, instant: antes, text: "vence em 3 dias" },
    { zone, instant: depois, text: "vence em 2 dias" },
  ]))("$zone em $instant: $text", async ({ zone, instant, text }) => {
    at(instant);
    state.settings = zone;
    show(<ReceivedList />);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("sem o fuso lido o prazo relativo não aparece", async () => {
    at("2026-12-10T12:00:00Z");
    state.settings = new Error("SINTETICO");
    show(<ReceivedList />);
    expect(await screen.findByRole("table", { name: "Notas recebidas" })).toBeInTheDocument();
    expect(screen.queryByText(/vence em/u)).toBeNull();
  });
});
