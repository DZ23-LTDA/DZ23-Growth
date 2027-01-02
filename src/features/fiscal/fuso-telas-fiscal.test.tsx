import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { ReadingDialog } from "./gas/ReadingDialog";
import { IbsCbsByDocument } from "./reforma/IbsCbsByDocument";
import { ItemSimulator } from "./reforma/ItemSimulator";
import { reformaRoutes, withReforma, type FakeReforma } from "./reforma/reforma-test-support";
import { SupplierCredit } from "./reforma/SupplierCredit";
import { OperationRulesSection } from "./settings/OperationRulesSection";
import { RegimeSection } from "./settings/RegimeSection";
import { ESTAB_MATRIZ, bindSettingsApi, newSettingsFake, type FakeSettings } from "./settings/settings-test-support";
import { makeDoc, newFake } from "./test-utils";

/*
 * FUSO-TELAS (R-F6-31), telas fiscais. O dia sugerido é o da EMPRESA (reforma, regras de operação) ou o do ESTABELECIMENTO
 * (regime, emissor), nunca o de Brasília por chute nem o do computador. Relógio controlado, dados SINTETICO. Em 10/12/2026:
 *   Noronha 01:30Z/02:30Z | São Paulo 02:30Z/03:30Z | Manaus 03:30Z/04:30Z | Rio Branco 04:30Z/05:30Z
 * (23h30 do dia 09 e 00h30 do dia 10 no relógio de cada empresa).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;

const COMPANY = "empresa-a";
function tenantOf(id: string): TenantContextValue {
  const tenant = {
    company: { id, name: "Empresa SINTETICO", slug: id, plan: "starter" as const, branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
    workspace: { id: `${id}-ws`, companyId: id, name: "SINTETICO", slug: "sintetico" },
    membership: { id: `${id}-m`, userId: "u1", companyId: id, workspaceId: `${id}-ws`, role: "owner" as const },
  };
  return { tenant, tenants: [tenant], switchTenant: async () => undefined };
}

/** Empresa com o fuso já lido (o mesmo cache que `useCompanyTimezone` usa) ou, com `null`, com o fuso ainda sem resposta. */
function renderIn(ui: React.ReactElement, companyZone: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (companyZone !== null) client.setQueryData(financeSettingsKeys.timezone(COMPANY), { businessTimezone: companyZone });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantOf(COMPANY)}>
        <MemoryRouter initialEntries={["/dashboard/configuracoes/fiscal"]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

/** Como `waitFor`, mas andando o relógio falso (o `waitFor` do testing-library não anda nele e ficaria preso). */
async function esperar(verificar: () => void): Promise<void> {
  let ultimo: unknown;
  for (let volta = 0; volta < 60; volta += 1) {
    try { verificar(); return; } catch (erro) { ultimo = erro; }
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }
  throw ultimo;
}
async function achar<T>(buscar: () => T): Promise<T> {
  let resultado: T | undefined;
  await esperar(() => { resultado = buscar(); });
  return resultado as T;
}
async function assentar() {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}
async function irPara(iso: string) {
  await act(async () => { await vi.advanceTimersByTimeAsync(Date.parse(iso) - Date.now()); });
}

let settings: FakeSettings;
let reforma: FakeReforma;
const originalTz = process.env.TZ;

beforeEach(() => {
  mocks.access.options = {};
  setViewport(1280);
  vi.useFakeTimers({ now: new Date("2026-12-10T12:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
  for (const fn of Object.values(mockedApi)) fn.mockReset();
  settings = newSettingsFake();
  bindSettingsApi(mockedApi as unknown as Parameters<typeof bindSettingsApi>[0], settings);
  reforma = withReforma(newFake({ documents: [makeDoc({ number: "201", series: "1", factDate: "2026-12-09" })] }));
});
afterEach(() => {
  vi.useRealTimers();
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const regimeWrites = () => settings.writes.filter((write) => write.path === `/api/fiscal/profile/${ESTAB_MATRIZ}/regime`);
const profileReads = () => mockedApi.get.mock.calls.filter((call) => String(call[0]) === `/api/fiscal/profile/${ESTAB_MATRIZ}/regime`);
const onOf = (call: unknown[]) => (call[1] as { query?: { on?: string } } | undefined)?.query?.on;

describe("Regime tributário: o dia sugerido é o do ESTABELECIMENTO", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 sugere 09/12 e 00h30 sugere 10/12, e o servidor é consultado com o mesmo dia`, async () => {
      vi.setSystemTime(new Date(antes));
      renderIn(<RegimeSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz", timeZone: zone }} />, "America/Sao_Paulo");
      await assentar();
      expect(await achar(() => screen.getByLabelText("A partir de"))).toHaveValue("2026-12-09");
      expect(profileReads().map(onOf)).toEqual(["2026-12-09"]);

      vi.setSystemTime(new Date(depois));
      fireEvent.focus(window);
      await assentar();
      expect(screen.getByLabelText("A partir de")).toHaveValue("2026-12-10");
    });
  }

  it("o computador em outro fuso (Nova Zelândia) não muda o dia do estabelecimento em Manaus", async () => {
    process.env.TZ = "Pacific/Auckland";
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    expect(new Date().getDate()).toBe(10);
    renderIn(<RegimeSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz", timeZone: "America/Manaus" }} />, "America/Sao_Paulo");
    await assentar();
    expect(await achar(() => screen.getByLabelText("A partir de"))).toHaveValue("2026-12-09");
  });

  it("registrar sem mexer na data manda o dia do estabelecimento NO MOMENTO de salvar (tela aberta desde ontem)", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    renderIn(<RegimeSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz", timeZone: "America/Manaus" }} />, "America/Sao_Paulo");
    await assentar();
    await achar(() => screen.getByLabelText("A partir de"));
    // vira o dia e o temporizador ainda não rodou (aba em segundo plano)
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    fireEvent.change(screen.getByLabelText("Motivo da mudança"), { target: { value: "Mudança de regime SINTETICO" } });
    fireEvent.click(screen.getByRole("button", { name: "Registrar regime" }));
    await assentar();
    await esperar(() => expect(regimeWrites()).toHaveLength(1));
    expect(regimeWrites()[0]?.body).toMatchObject({ validFrom: "2026-12-10" });
  });

  it("estabelecimento sem fuso: avisa, não sugere dia e não consulta o servidor com dia chutado; a pessoa escolhe e grava o dia dela", async () => {
    vi.setSystemTime(new Date("2026-12-10T02:30:00Z"));
    renderIn(<RegimeSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz" }} />, "America/Sao_Paulo");
    await assentar();
    expect(await achar(() => screen.getByText(/Não consegui ler o fuso horário/u))).toBeInTheDocument();
    expect(profileReads()).toHaveLength(0);
    expect(screen.queryByLabelText("A partir de")).toBeNull();
  });
});

describe("Regras de operação (empresa): a nova versão começa no dia da EMPRESA", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: leitura e nova versão no dia certo dos dois lados da virada`, async () => {
      vi.setSystemTime(new Date(antes));
      renderIn(<OperationRulesSection />, zone);
      await assentar();
      fireEvent.click(await achar(() => screen.getByRole("button", { name: "Editar a regra Venda de mercadoria" })));
      const dialog = await achar(() => screen.getByRole("dialog", { name: "Editar a regra Venda de mercadoria" }));
      expect(within(dialog).getByLabelText("A partir de")).toHaveValue("2026-12-09");
      const reads = mockedApi.get.mock.calls.filter((call) => String(call[0]) === "/api/fiscal/operation-rules");
      expect(reads.length).toBeGreaterThan(0);
      for (const call of reads) expect(onOf(call)).toBe("2026-12-09");

      await irPara(depois);
      expect(within(dialog).getByLabelText("A partir de")).toHaveValue("2026-12-10");
    });
  }

  it("empresa com o fuso ainda carregando: nenhuma leitura com dia chutado", async () => {
    mockedApi.get.mockImplementation(async (path) => {
      if (String(path).includes("/settings")) return new Promise(() => undefined);
      return { success: true, data: { items: [] } };
    });
    renderIn(<OperationRulesSection />, null);
    await assentar();
    expect(mockedApi.get.mock.calls.filter((call) => String(call[0]) === "/api/fiscal/operation-rules")).toHaveLength(0);
    expect(screen.getByText(/Lendo o fuso horário da empresa/u)).toBeInTheDocument();
  });
});

describe("IBS/CBS por nota e crédito por fornecedor: o período vai do 1º do mês de hoje até hoje, no dia da EMPRESA", () => {
  const listCalls = () => reforma.calls.filter((call) => call.path === "/api/fiscal/v2/documents");
  const supplierCalls = () => reforma.calls.filter((call) => call.path.includes("supplier"));

  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: IBS/CBS por nota nos dois lados da virada`, async () => {
      routeApi(mockedApi, reformaRoutes(reforma));
      vi.setSystemTime(new Date(antes));
      renderIn(<IbsCbsByDocument />, zone);
      await assentar();
      await esperar(() => expect(listCalls().length).toBeGreaterThan(0));
      expect(listCalls().at(-1)?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-09" });
      await irPara(depois);
      await esperar(() => expect(listCalls().at(-1)?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-10" }));
    });
  }

  it("virada de mês na empresa em Manaus: 23h30 de 31/12 é dezembro, 00h30 de 01/01 já é janeiro", async () => {
    routeApi(mockedApi, reformaRoutes(reforma));
    vi.setSystemTime(new Date("2027-01-01T03:30:00Z"));
    renderIn(<IbsCbsByDocument />, "America/Manaus");
    await assentar();
    await esperar(() => expect(listCalls().length).toBeGreaterThan(0));
    expect(listCalls().at(-1)?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-31" });
    await irPara("2027-01-01T04:30:00Z");
    await esperar(() => expect(listCalls().at(-1)?.query).toMatchObject({ from: "2027-01-01", to: "2027-01-01" }));
  });

  it("fuso da empresa com erro: não lista nada com o período chutado; avisa e a pessoa escolhe as datas", async () => {
    routeApi(mockedApi, reformaRoutes(reforma));
    mockedApi.get.mockImplementation(async (path, arg) => {
      if (String(path).includes("/settings")) throw new Error("falhou");
      return (reformaRoutes(reforma).get as (p: string, a?: unknown) => unknown)(String(path), arg);
    });
    renderIn(<IbsCbsByDocument />, null);
    await assentar();
    expect((await achar(() => screen.getAllByRole("status")))[0]).toHaveTextContent(/Não consegui ler o fuso horário/u);
    expect(listCalls()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Emissão de"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("Emissão até"), { target: { value: "2026-12-05" } });
    await assentar();
    await esperar(() => expect(listCalls().at(-1)?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-05" }));
  });

  it("crédito por fornecedor: Rio Branco, 23h30 e 00h30", async () => {
    routeApi(mockedApi, reformaRoutes(reforma));
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    renderIn(<SupplierCredit />, "America/Rio_Branco");
    await assentar();
    await esperar(() => expect(supplierCalls().length).toBeGreaterThan(0));
    expect(supplierCalls().at(-1)?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-09" });
    await irPara("2026-12-10T05:30:00Z");
    await esperar(() => expect(supplierCalls().at(-1)?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-10" }));
  });
});

describe("Simulador de item: a data do fato gerador começa no dia da EMPRESA", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: dos dois lados da virada, e as regras são pedidas com o mesmo dia`, async () => {
      routeApi(mockedApi, reformaRoutes(reforma));
      vi.setSystemTime(new Date(antes));
      renderIn(<ItemSimulator />, zone);
      await assentar();
      expect(await achar(() => screen.getByLabelText("Data do fato gerador"))).toHaveValue("2026-12-09");
      expect(reforma.calls.find((call) => call.path === "/api/fiscal/operation-rules")?.query).toMatchObject({ on: "2026-12-09" });
      await irPara(depois);
      expect(screen.getByLabelText("Data do fato gerador")).toHaveValue("2026-12-10");
    });
  }
});

describe("internet lenta: a leitura de gás espera o dia", () => {
  it('"Registrar leitura" espera o fuso, e a data digitada libera', async () => {
    mockedApi.get.mockImplementation(async () => new Promise(() => undefined));
    renderIn(<ReadingDialog open onOpenChange={vi.fn()} unit={{ id: "uc-sintetica", code: "UC-0", meter: { serial: "MED-0" } } as never} last={null} />, null);
    await assentar();
    const registrar = screen.getByRole("button", { name: "Registrar leitura" });
    expect(registrar).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Data da leitura"), { target: { value: "2026-12-09" } });
    expect(registrar).toBeEnabled();
  });
});
