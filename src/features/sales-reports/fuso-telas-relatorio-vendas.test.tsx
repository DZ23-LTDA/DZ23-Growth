import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { apiMock, ok, routeApi } from "@/test/parties";

import { SalesReportSection } from "./SalesReportSection";
import { monthToDate, type SalesReport } from "./api";

/*
 * FUSO-TELAS: o período "do dia 1 do mês até hoje" do relatório de vendas é o da EMPRESA, e a hora do relatório também. Instantes
 * (UTC) de 10/12/2026: Noronha 01:30Z/02:30Z, São Paulo 02:30Z/03:30Z, Manaus 03:30Z/04:30Z, Rio Branco 04:30Z/05:30Z
 * (23h30 de 09/12 e 00h30 de 10/12 no relógio da empresa). Dados SINTETICO; relógio controlado (só o `Date`).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const mocked = apiMock(api);
const SETTINGS = "/api/companies/empresa-sintetico/settings";

const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;

const state = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>>, settings: null as unknown }));

function makeReport(query: Record<string, unknown>): SalesReport {
  return {
    from: String(query.from), to: String(query.to), groupBy: "dia", kind: "venda",
    totals: { count: 1, grossCents: 1000, discountCents: 0, netCents: 1000, averageTicketCents: 1000, receivableOpenCents: 0, receivedCents: 1000 },
    groups: [{ key: String(query.to), label: String(query.to), count: 1, netCents: 1000 }],
    reconciliation: { salesNetCents: 1000, receivablesCents: 1000, differenceCents: 0 },
    restricted: false, generatedAt: "2026-12-10T03:30:00.000Z", source: "vendas confirmadas + contas a receber vinculadas",
  };
}

function tenant(): TenantContextValue {
  const id = "empresa-sintetico";
  return {
    tenant: {
      company: { id, name: "Empresa SINTETICO", slug: id, plan: "starter", branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
      workspace: { id: "ws", companyId: id, name: "SINTETICO", slug: "ws" },
      membership: { id: "m", userId: "u", companyId: id, workspaceId: "ws", role: "owner" },
    },
    tenants: [],
    switchTenant: async () => undefined,
  };
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenant()}>
        <MemoryRouter><SalesReportSection /></MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

function empresaEm(zone: string) {
  state.settings = { businessTimezone: zone };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  state.calls = [];
  state.settings = null;
  routeApi(mocked, {
    get: (path, options) => {
      if (path === SETTINGS) {
        if (state.settings instanceof Error) throw state.settings;
        if (state.settings === "pendente") return new Promise(() => undefined);
        return ok(state.settings);
      }
      if (path === "/api/sales/reports/summary") {
        const query = ((options as { query?: Record<string, unknown> })?.query) ?? {};
        state.calls.push(query);
        return ok(makeReport(query));
      }
      throw new Error(`GET inesperado ${path}`);
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

const campoDe = () => screen.getByLabelText("De") as HTMLInputElement;
const campoAte = () => screen.getByLabelText("Até") as HTMLInputElement;

describe("Relatório de vendas: o período padrão é o do dia da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 pede 01/12 a 09/12; depois da meia-noite da empresa pede 01/12 a 10/12`, async () => {
      empresaEm(zone);
      vi.useFakeTimers({ now: new Date(antes), toFake: ["Date"] });
      const primeira = renderSection();
      await waitFor(() => expect(campoAte().value).toBe("2026-12-09"));
      expect(campoDe().value).toBe("2026-12-01");
      await waitFor(() => expect(state.calls.at(-1)).toMatchObject({ from: "2026-12-01", to: "2026-12-09" }));
      primeira.unmount();

      state.calls = [];
      vi.setSystemTime(new Date(depois));
      renderSection();
      await waitFor(() => expect(campoAte().value).toBe("2026-12-10"));
      await waitFor(() => expect(state.calls.at(-1)).toMatchObject({ from: "2026-12-01", to: "2026-12-10" }));
    });
  }

  it("virada do mês: Manaus 23h30 de 30/11 (já é dezembro em UTC) pede novembro inteiro", async () => {
    empresaEm("America/Manaus");
    vi.useFakeTimers({ now: new Date("2026-12-01T03:30:00Z"), toFake: ["Date"] });
    renderSection();
    await waitFor(() => expect(campoAte().value).toBe("2026-11-30"));
    expect(campoDe().value).toBe("2026-11-01");
  });

  it("computador na Nova Zelândia e empresa em Manaus: vale o relógio de Manaus", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      empresaEm("America/Manaus");
      vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
      renderSection();
      await waitFor(() => expect(campoAte().value).toBe("2026-12-09"));
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("tela aberta desde ontem: ao voltar para a aba depois da meia-noite, o período sugerido avança e pede o dia novo", async () => {
    empresaEm("America/Manaus");
    vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
    renderSection();
    await waitFor(() => expect(campoAte().value).toBe("2026-12-09"));
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(campoAte().value).toBe("2026-12-10"));
    await waitFor(() => expect(state.calls.at(-1)).toMatchObject({ to: "2026-12-10" }));
  });

  it("o dia que a pessoa escolheu não muda na virada", async () => {
    empresaEm("America/Manaus");
    vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
    renderSection();
    await waitFor(() => expect(campoAte().value).toBe("2026-12-09"));
    fireEvent.change(campoAte(), { target: { value: "2026-12-05" } });
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(campoAte().value).toBe("2026-12-05");
  });

  it("a hora do relatório é a do relógio da empresa (03:30Z = 23:30 em Manaus, 01:30 em Noronha)", async () => {
    empresaEm("America/Manaus");
    const manaus = renderSection();
    expect(await screen.findByText(/gerado às .*23:30/u)).toBeInTheDocument();
    manaus.unmount();
    empresaEm("America/Noronha");
    renderSection();
    expect(await screen.findByText(/gerado às .*01:30/u)).toBeInTheDocument();
  });

  it("fuso carregando: nenhum período sugerido, nenhuma consulta e o aviso na tela", async () => {
    state.settings = "pendente";
    renderSection();
    expect(await screen.findByText(/Lendo o fuso horário da empresa/u)).toBeInTheDocument();
    expect(campoDe().value).toBe("");
    expect(campoAte().value).toBe("");
    expect(state.calls).toEqual([]);
  });

  it("fuso com erro: o período fica vazio, o aviso aparece e a pessoa escolhe as datas", async () => {
    state.settings = new Error("sem rede");
    renderSection();
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(campoDe().value).toBe("");
    expect(campoAte().value).toBe("");
    expect(state.calls).toEqual([]);
    fireEvent.change(campoDe(), { target: { value: "2026-12-01" } });
    fireEvent.change(campoAte(), { target: { value: "2026-12-09" } });
    await waitFor(() => expect(state.calls.at(-1)).toMatchObject({ from: "2026-12-01", to: "2026-12-09" }));
  });
});

describe("monthToDate: o fuso é obrigatório", () => {
  it("dá o mês até o dia da empresa, em cada fuso", () => {
    const instante = new Date("2026-12-10T03:30:00Z");
    expect(monthToDate(instante, "America/Noronha")).toEqual({ from: "2026-12-01", to: "2026-12-10" });
    expect(monthToDate(instante, "America/Sao_Paulo")).toEqual({ from: "2026-12-01", to: "2026-12-10" });
    expect(monthToDate(instante, "America/Manaus")).toEqual({ from: "2026-12-01", to: "2026-12-09" });
    expect(monthToDate(instante, "America/Rio_Branco")).toEqual({ from: "2026-12-01", to: "2026-12-09" });
  });
});
