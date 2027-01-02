import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { apiMock, ok, routeApi, setViewport, type ApiRoutes } from "@/test/parties";

import { BomEditor } from "./BomEditor";
import { LotsList } from "./LotsList";
import { id, inventoryRoutes, lotRow, newFake, bomRow, type FakeInventory } from "./test-fixtures";

/*
 * FUSO-TELAS: a ficha técnica nasce valendo "a partir de hoje" e a faixa de validade do lote conta dias a partir de hoje, ambos NO
 * DIA DA EMPRESA. Instantes (UTC) de 10/12/2026: Noronha 01:30Z/02:30Z, São Paulo 02:30Z/03:30Z, Manaus 03:30Z/04:30Z, Rio Branco
 * 04:30Z/05:30Z (23h30 de 09/12 e 00h30 de 10/12 no relógio da empresa). Dados SINTETICO; relógio controlado (só o `Date`).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-sintetico" } } }) }));
vi.mock("@/features/catalog/lookups", async () => (await import("./test-fixtures")).catalogLookupsMock());
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake({}) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const mocked = apiMock(api);
const SETTINGS = "/api/companies/empresa-sintetico/settings";
let server: FakeInventory;
const empresa = vi.hoisted(() => ({ settings: null as unknown }));

const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;
/** Dia da empresa nos dois lados da virada, por fuso. */
const DIAS: Record<string, [string, string]> = {
  "America/Noronha": ["2026-12-09", "2026-12-10"],
  "America/Sao_Paulo": ["2026-12-09", "2026-12-10"],
  "America/Manaus": ["2026-12-09", "2026-12-10"],
  "America/Rio_Branco": ["2026-12-09", "2026-12-10"],
};

function tenant(): TenantContextValue {
  const company = "empresa-sintetico";
  return {
    tenant: {
      company: { id: company, name: "Empresa SINTETICO", slug: company, plan: "starter", branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
      workspace: { id: "ws", companyId: company, name: "SINTETICO", slug: "ws" },
      membership: { id: "m", userId: "u", companyId: company, workspaceId: "ws", role: "owner" },
    },
    tenants: [],
    switchTenant: async () => undefined,
  };
}

function montar(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenant()}>
        <MemoryRouter initialEntries={["/dashboard/estoque"]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

function preparar(partial: Partial<FakeInventory> = {}) {
  server = newFake(partial);
  const base: ApiRoutes = inventoryRoutes(server);
  routeApi(mocked, {
    ...base,
    get: (path, options) => {
      if (path === SETTINGS) {
        if (empresa.settings instanceof Error) throw empresa.settings;
        return ok(empresa.settings);
      }
      return base.get!(path, options);
    },
  });
  setViewport(1280);
}

function empresaEm(zone: string) {
  empresa.settings = { businessTimezone: zone };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  empresa.settings = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Ficha técnica: a versão vale a partir do dia da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: "Vale a partir de" mostra o dia da empresa nos dois lados da virada`, async () => {
      empresaEm(zone);
      preparar();
      vi.useFakeTimers({ now: new Date(antes), toFake: ["Date"] });
      const primeira = montar(<BomEditor open base={bomRow()} onOpenChange={vi.fn()} />);
      const campo = async () => (await screen.findByLabelText("Vale a partir de")) as HTMLInputElement;
      await waitFor(async () => expect((await campo()).value).toBe(DIAS[zone]![0]));
      primeira.unmount();

      vi.setSystemTime(new Date(depois));
      montar(<BomEditor open base={bomRow()} onOpenChange={vi.fn()} />);
      await waitFor(async () => expect((await campo()).value).toBe(DIAS[zone]![1]));
    });
  }

  it("Manaus 23h30 sugere o dia 09 (e não o de Brasília, já dia 10); se o dia vira com a tela aberta, a versão sai com o dia 10", async () => {
    empresaEm("America/Manaus");
    preparar();
    vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
    montar(<BomEditor open base={bomRow()} onOpenChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    await waitFor(() => expect(within(dialog).getByLabelText("Vale a partir de")).toHaveValue("2026-12-09"));
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z")); // o dia vira com a tela aberta, e a pessoa não mexeu na data
    const user = userEvent.setup();
    await user.click(within(dialog).getByRole("button", { name: "Salvar versão" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "POST" && call.path === "/api/inventory/v2/boms")).toBe(true));
    expect(server.calls.find((call) => call.path === "/api/inventory/v2/boms" && call.method === "POST")?.body).toMatchObject({ validFrom: "2026-12-10" });
  });

  it("fuso com erro: a data fica vazia, o aviso aparece e salvar pede a data", async () => {
    empresa.settings = new Error("sem rede");
    preparar();
    vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
    montar(<BomEditor open base={bomRow()} onOpenChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    expect(await within(dialog).findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Vale a partir de")).toHaveValue("");
    const user = userEvent.setup();
    await user.click(within(dialog).getByRole("button", { name: "Salvar versão" }));
    expect(await within(dialog).findByText("Escolha a data em que a versão começa a valer.")).toBeInTheDocument();
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
  });
});

describe("Lotes: a faixa de validade conta a partir do dia da empresa", () => {
  const VENCE_DIA_09 = lotRow({ id: id(321), code: "L-DIA09", expiresOn: "2026-12-09" });

  it("lote que vence em 09/12: em Manaus (23h30 de 09/12) ainda vale hoje; em São Paulo (00h30 de 10/12) já venceu", async () => {
    empresaEm("America/Manaus");
    preparar({ lots: [VENCE_DIA_09] });
    vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
    const manaus = montar(<LotsList />);
    expect(within(await screen.findByRole("row", { name: /L-DIA09/u })).getByText("Vence em até 7 dias")).toBeInTheDocument();
    manaus.unmount();

    empresaEm("America/Sao_Paulo");
    montar(<LotsList />);
    expect(within(await screen.findByRole("row", { name: /L-DIA09/u })).getByText("Vencido")).toBeInTheDocument();
  });

  it("o computador na Nova Zelândia não muda a faixa (vale o relógio de Manaus)", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      empresaEm("America/Manaus");
      preparar({ lots: [VENCE_DIA_09] });
      vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
      montar(<LotsList />);
      expect(within(await screen.findByRole("row", { name: /L-DIA09/u })).getByText("Vence em até 7 dias")).toBeInTheDocument();
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("fuso com erro: sem faixa de dias (só o 'Vencido' que o servidor diz), filtro de vencimento desligado e aviso na tela", async () => {
    empresa.settings = new Error("sem rede");
    const vencido = lotRow({ id: id(322), code: "L-VENCIDO", expiresOn: "2026-12-01", expired: true });
    preparar({ lots: [VENCE_DIA_09, vencido] });
    vi.useFakeTimers({ now: new Date("2026-12-10T03:30:00Z"), toFake: ["Date"] });
    montar(<LotsList />);
    const emDia = await screen.findByRole("row", { name: /L-DIA09/u });
    expect(within(emDia).queryByText(/Vence em até|Em dia|Sem validade|Vencido/u)).not.toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /L-VENCIDO/u })).getByText("Vencido")).toBeInTheDocument();
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Vencimento")).toBeDisabled();
  });
});

describe("internet lenta: a ficha técnica espera o dia da empresa", () => {
  it('"Salvar versão" espera o fuso e libera quando ele chega', async () => {
    preparar();
    let chegar = () => undefined as void;
    const base = mocked.get.getMockImplementation()!;
    mocked.get.mockImplementation((path, options) => path === SETTINGS
      ? new Promise((resolve) => { chegar = () => resolve(ok({ businessTimezone: "America/Manaus" })); })
      : base(path, options));
    montar(<BomEditor open base={bomRow()} onOpenChange={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Nova versão da ficha técnica" });
    const salvar = within(dialog).getByRole("button", { name: "Salvar versão" });
    expect(salvar).toBeDisabled();
    await waitFor(() => expect(mocked.get.mock.calls.some((call) => call[0] === SETTINGS)).toBe(true));
    await act(async () => chegar());
    await waitFor(() => expect(salvar).toBeEnabled());
    expect(within(dialog).getByLabelText("Vale a partir de")).not.toHaveValue("");
  });
});
