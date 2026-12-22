import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { defaultPeriod } from "@/features/commissions/api";
import { getCompanyToday } from "@/features/finance-reports/api";
import { useCompanyToday } from "@/features/finance-reports/hooks";
import { isoDateFromToday } from "@/features/finance/purchase-payable";
import { paidWithin } from "@/features/finance/invoice-summary";
import { api } from "@/lib/api";
import { CompanySettingsApiClient, type CompanySettingsDto } from "@/services/company-settings.service";
import type { FakeAccessOptions } from "@/test/access";

import { addDays } from "./finance-answers";
import { homeToday } from "./hooks";
import { getServiceOrdersOpenedOn, getStaleEnterableNotesCount } from "./operations-api";
import { useServiceOrdersToday, useStaleEnterableNotes } from "./operations-hooks";
import { STALE_NOTE_DAYS } from "./stale-note-days";

/*
 * FUSO-TELAS (R-F6-31): leituras que dependem do "hoje" (Início, fluxo de caixa e DRE, comissões, resumo do financeiro).
 * O dia é o da EMPRESA; sem o fuso lido (carregando ou erro) a leitura espera e nunca pergunta por um dia de Brasília.
 * Dados SINTETICOS. Instantes de 10/12/2026: Noronha 01:30Z/02:30Z, São Paulo 02:30Z/03:30Z, Manaus 03:30Z/04:30Z, Rio Branco 04:30Z/05:30Z.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn() } }));
vi.mock("./operations-api", async (original) => ({
  ...(await original<typeof import("./operations-api")>()),
  getServiceOrdersOpenedOn: vi.fn(),
  getStaleEnterableNotesCount: vi.fn(),
}));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mockedSettings = vi.mocked(CompanySettingsApiClient.get);
const mockedApiGet = vi.mocked(api.get);
const mockedOs = vi.mocked(getServiceOrdersOpenedOn);
const mockedNotes = vi.mocked(getStaleEnterableNotesCount);

const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;

function settingsOf(companyId: string, zone: string): CompanySettingsDto {
  return { tenantId: "tenant-sintetico", companyId, businessTimezone: zone };
}

function tenantOf(id: string): TenantContextValue {
  return {
    tenant: {
      company: { id, name: "Empresa SINTETICO", slug: id, plan: "starter", branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
      workspace: { id: `${id}-workspace`, companyId: id, name: "SINTETICO", slug: "sintetico" },
      membership: { id: `${id}-membership`, userId: "u1", companyId: id, workspaceId: `${id}-workspace`, role: "owner" },
    },
    tenants: [],
    switchTenant: async () => undefined,
  };
}

function wrapperFor(empresa: { id: string }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><TenantContext.Provider value={tenantOf(empresa.id)}>{children}</TenantContext.Provider></QueryClientProvider>
  );
}

beforeEach(() => {
  accessState.options = { deny: ["bank_accounts"] };
  mockedSettings.mockReset();
  mockedSettings.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
  mockedApiGet.mockReset();
  mockedOs.mockReset();
  mockedOs.mockResolvedValue(3);
  mockedNotes.mockReset();
  mockedNotes.mockResolvedValue(2);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("OS abertas hoje e notas sem entrada (Início): o dia é o da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: a OS de hoje é pedida com o dia 09 às 23h30 e com o dia 10 às 00h30`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = renderHook(() => useServiceOrdersToday(true), { wrapper: wrapperFor({ id: "empresa-a" }) });
      await waitFor(() => expect(mockedOs).toHaveBeenCalledWith("2026-12-09"));
      primeiro.unmount();
      mockedOs.mockClear();
      vi.setSystemTime(new Date(depois));
      renderHook(() => useServiceOrdersToday(true), { wrapper: wrapperFor({ id: "empresa-a" }) });
      await waitFor(() => expect(mockedOs).toHaveBeenCalledWith("2026-12-10"));
    });
  }

  it("o computador na Nova Zelândia não muda o dia (Manaus 23h30 = dia 09; notas sem entrada pelo mesmo dia)", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
      renderHook(() => useStaleEnterableNotes(true), { wrapper: wrapperFor({ id: "empresa-a" }) });
      await waitFor(() => expect(mockedNotes).toHaveBeenCalledWith(addDays("2026-12-09", -STALE_NOTE_DAYS)));
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("fuso com erro ou carregando: a leitura espera e nunca pergunta por um dia chutado", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const erro = renderHook(() => useServiceOrdersToday(true), { wrapper: wrapperFor({ id: "empresa-a" }) });
    await act(async () => { await Promise.resolve(); });
    expect(erro.result.current.isPending).toBe(true);
    expect(erro.result.current.fetchStatus).toBe("idle");
    mockedSettings.mockReturnValue(new Promise(() => undefined));
    const carregando = renderHook(() => useStaleEnterableNotes(true), { wrapper: wrapperFor({ id: "empresa-a" }) });
    await act(async () => { await Promise.resolve(); });
    expect(carregando.result.current.fetchStatus).toBe("idle");
    expect(mockedOs).not.toHaveBeenCalled();
    expect(mockedNotes).not.toHaveBeenCalled();
  });

  it("trocar de empresa troca o dia: A em Noronha, B em Rio Branco, no mesmo instante", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T02:30:00Z") });
    mockedSettings.mockImplementation(async (id) => settingsOf(id, id === "empresa-a" ? "America/Noronha" : "America/Rio_Branco"));
    const empresa = { id: "empresa-a" };
    const view = renderHook(() => useServiceOrdersToday(true), { wrapper: wrapperFor(empresa) });
    await waitFor(() => expect(mockedOs).toHaveBeenLastCalledWith("2026-12-10"));
    view.unmount();
    empresa.id = "empresa-b";
    renderHook(() => useServiceOrdersToday(true), { wrapper: wrapperFor(empresa) });
    await waitFor(() => expect(mockedOs).toHaveBeenLastCalledWith("2026-12-09"));
  });
});

describe("homeToday: o dia dos cartões financeiros do Início", () => {
  it("o dia dos saldos (servidor) vale; sem saldos vale o dia da empresa; sem fuso é null (espera)", () => {
    expect(homeToday(true, { isPending: false, data: { accounts: [{ asOf: "2026-12-09" }] } }, "2026-12-10")).toBe("2026-12-09");
    expect(homeToday(true, { isPending: false, data: { accounts: [] } }, "2026-12-10")).toBe("2026-12-10");
    expect(homeToday(false, { isPending: false }, "2026-12-09")).toBe("2026-12-09");
    expect(homeToday(true, { isPending: true }, "2026-12-09")).toBeNull();
    expect(homeToday(true, { isPending: false, data: { accounts: [] } }, "")).toBeNull();
    expect(homeToday(false, { isPending: false }, "")).toBeNull();
  });
});

describe("getCompanyToday e useCompanyToday (fluxo de caixa e DRE)", () => {
  it("o dia dos saldos vale; sem permissão, sem saldo ou com erro vale o dia da empresa; sem dia nenhum falha", async () => {
    mockedApiGet.mockResolvedValue({ success: true, data: { accounts: [{ asOf: "2026-12-09" }] } });
    await expect(getCompanyToday(true, () => "2026-12-10")).resolves.toBe("2026-12-09");
    await expect(getCompanyToday(false, () => "2026-12-10")).resolves.toBe("2026-12-10");
    mockedApiGet.mockResolvedValue({ success: true, data: { accounts: [] } });
    await expect(getCompanyToday(true, () => "2026-12-10")).resolves.toBe("2026-12-10");
    mockedApiGet.mockRejectedValue(new Error("sem rede"));
    await expect(getCompanyToday(true, () => "2026-12-10")).resolves.toBe("2026-12-10");
    await expect(getCompanyToday(true, () => "")).rejects.toThrow(/fuso horário da empresa/u);
  });

  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: sem permissão de contas o "hoje" é o dia da empresa (dia 09 às 23h30, dia 10 às 00h30)`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = renderHook(() => useCompanyToday(), { wrapper: wrapperFor({ id: "empresa-a" }) });
      await waitFor(() => expect(primeiro.result.current.data).toBe("2026-12-09"));
      primeiro.unmount();
      vi.setSystemTime(new Date(depois));
      const segundo = renderHook(() => useCompanyToday(), { wrapper: wrapperFor({ id: "empresa-a" }) });
      await waitFor(() => expect(segundo.result.current.data).toBe("2026-12-10"));
    });
  }

  it("fuso com erro: sem saldos o dia não existe e a consulta falha (a tela mostra o erro com 'Tentar de novo')", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const { result } = renderHook(() => useCompanyToday(), { wrapper: wrapperFor({ id: "empresa-a" }) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });
});

describe("funções puras que recebiam 'hoje' de Brasília por padrão", () => {
  it("período de comissões: do dia 1º do mês até o dia da empresa; sem dia, vazio para a pessoa escolher", () => {
    expect(defaultPeriod("2026-12-09")).toEqual({ from: "2026-12-01", to: "2026-12-09" });
    expect(defaultPeriod("2027-01-01")).toEqual({ from: "2027-01-01", to: "2027-01-01" });
    expect(defaultPeriod("")).toEqual({ from: "", to: "" });
  });

  it("resumo do financeiro: sem o dia da empresa nenhuma janela de dias é contada", () => {
    const paga = { status: "paga" as const, paidAt: "2026-12-09" };
    expect(paidWithin(paga, 30, "2026-12-09")).toBe(true);
    expect(paidWithin(paga, 30, "")).toBe(false);
    expect(paidWithin(paga, null, "")).toBe(true);
  });

  it("dia somado a partir do dia da empresa (sem relógio do computador)", () => {
    expect(isoDateFromToday("2026-12-09", 14)).toBe("2026-12-23");
    expect(isoDateFromToday("2026-12-31", 1)).toBe("2027-01-01");
  });
});
