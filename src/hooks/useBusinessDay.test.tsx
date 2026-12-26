import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { useBranchProfile } from "@/features/branch/useBranchProfile";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import { CompanySettingsApiClient, type CompanySettingsDto } from "@/services/company-settings.service";

import { useBusinessDay, useBusinessDayField, useSeedDays } from "./useBusinessDay";

/*
 * FUSO-TELAS: o "hoje" das telas é o dia da EMPRESA ativa. Dados SINTETICOS; relógio controlado.
 * Instantes (UTC) de 09 e 10/12/2026, as duas pontas da virada de cada fuso, 23h30 e 00h30 no relógio da empresa:
 *   Noronha (UTC−2)  01:30Z → 09/12 23:30   |  02:30Z → 10/12 00:30
 *   São Paulo (UTC−3) 02:30Z → 09/12 23:30  |  03:30Z → 10/12 00:30
 *   Manaus (UTC−4)   03:30Z → 09/12 23:30   |  04:30Z → 10/12 00:30
 *   Rio Branco (UTC−5) 04:30Z → 09/12 23:30 |  05:30Z → 10/12 00:30
 */
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn() } }));

const mockedGet = vi.mocked(CompanySettingsApiClient.get);

const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;

function settingsOf(companyId: string, businessTimezone: string | undefined): CompanySettingsDto {
  return { tenantId: "tenant-sintetico", companyId, ...(businessTimezone ? { businessTimezone } : {}) };
}

function tenantOf(id: string): TenantContextValue {
  return {
    tenant: {
      company: { id, name: `Empresa SINTETICO ${id}`, slug: id, plan: "starter", branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
      workspace: { id: `${id}-workspace`, companyId: id, name: "SINTETICO", slug: "sintetico" },
      membership: { id: `${id}-membership`, userId: "u1", companyId: id, workspaceId: `${id}-workspace`, role: "owner" },
    },
    tenants: [],
    switchTenant: async () => undefined,
  };
}

function criar(companyId: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const state = { companyId };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      {state.companyId === null ? children : <TenantContext.Provider value={tenantOf(state.companyId)}>{children}</TenantContext.Provider>}
    </QueryClientProvider>
  );
  return { wrapper, state, client };
}

async function assentar() {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

async function irPara(iso: string) {
  await act(async () => { await vi.advanceTimersByTimeAsync(Date.parse(iso) - Date.now()); });
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-10T12:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
  mockedGet.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useBusinessDay: o dia vem do fuso da empresa ativa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 ainda é 09/12 e 00h30 já é 10/12 no relógio da empresa`, async () => {
      vi.setSystemTime(new Date(antes));
      mockedGet.mockResolvedValue(settingsOf("empresa-a", zone));
      const { wrapper } = criar("empresa-a");
      const { result } = renderHook(() => useBusinessDay(), { wrapper });
      await assentar();
      expect(result.current).toMatchObject({ state: "ready", timeZone: zone, today: "2026-12-09" });
      expect(result.current.todayNow()).toBe("2026-12-09");

      await irPara(depois);
      expect(result.current.today).toBe("2026-12-10");
      expect(result.current.todayNow()).toBe("2026-12-10");
    });
  }

  it("o computador da pessoa em outro fuso não muda o dia da empresa (Manaus, máquina na Nova Zelândia)", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      // 03:30Z = 23h30 do dia 09 em Manaus; na máquina (UTC+13) já são 16h30 do dia 10.
      vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
      expect(new Date().getDate()).toBe(10);
      mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
      const { wrapper } = criar("empresa-a");
      const { result } = renderHook(() => useBusinessDay(), { wrapper });
      await assentar();
      expect(result.current.today).toBe("2026-12-09");
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("o computador em Brasília e a empresa em Rio Branco: vale o relógio de Rio Branco", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Rio_Branco"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current.today).toBe("2026-12-09");
  });

  it("carregando o fuso: não há dia nenhum (nada de Brasília por chute)", async () => {
    mockedGet.mockReturnValue(new Promise(() => undefined));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current).toMatchObject({ state: "loading", timeZone: null, today: "" });
    expect(result.current.todayNow()).toBe("");
  });

  it("erro ao ler o fuso: não há dia nenhum e dá para tentar de novo", async () => {
    mockedGet.mockRejectedValueOnce(new Error("falhou"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current).toMatchObject({ state: "error", timeZone: null, today: "" });

    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    await act(async () => { result.current.retry(); });
    await assentar();
    expect(result.current).toMatchObject({ state: "ready", timeZone: "America/Manaus" });
  });

  it("resposta sem fuso, ou com nome inválido, também é erro (não cai em Brasília)", async () => {
    mockedGet.mockResolvedValue(settingsOf("empresa-a", undefined));
    const primeira = criar("empresa-a");
    const semFuso = renderHook(() => useBusinessDay(), { wrapper: primeira.wrapper });
    await assentar();
    expect(semFuso.result.current).toMatchObject({ state: "error", today: "" });

    mockedGet.mockResolvedValue(settingsOf("empresa-b", "BRT"));
    const segunda = criar("empresa-b");
    const invalido = renderHook(() => useBusinessDay(), { wrapper: segunda.wrapper });
    await assentar();
    expect(invalido.result.current).toMatchObject({ state: "error", today: "" });
  });

  it("trocar de empresa troca o dia: A em Noronha, B em Rio Branco, no mesmo instante", async () => {
    vi.setSystemTime(new Date("2026-12-10T02:30:00Z"));
    mockedGet.mockImplementation(async (id) => settingsOf(id, id === "empresa-a" ? "America/Noronha" : "America/Rio_Branco"));
    const { wrapper, state } = criar("empresa-a");
    const { result, rerender } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current).toMatchObject({ state: "ready", today: "2026-12-10" });

    state.companyId = "empresa-b";
    rerender();
    expect(result.current.today).toBe("");
    await assentar();
    expect(result.current).toMatchObject({ state: "ready", timeZone: "America/Rio_Branco", today: "2026-12-09" });
  });

  it("a empresa troca o fuso nas Configurações (a consulta do fuso é refeita): o dia muda na hora, sem esperar o cache", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Sao_Paulo"));
    const { wrapper, client } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current).toMatchObject({ timeZone: "America/Sao_Paulo", today: "2026-12-10" });

    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    await act(async () => { await client.invalidateQueries({ queryKey: financeSettingsKeys.timezone("empresa-a") }); });
    await assentar();
    expect(result.current).toMatchObject({ timeZone: "America/Manaus", today: "2026-12-09" });
  });

  it("FECHO-W7: o menu (ramo) e o dia da empresa saem da MESMA leitura das configurações: um pedido só", async () => {
    mockedGet.mockResolvedValue({ ...settingsOf("empresa-a", "America/Manaus"), businessBranch: "comercio" });
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => ({ day: useBusinessDay(), branch: useBranchProfile() }), { wrapper });
    await assentar();
    expect(result.current.day).toMatchObject({ state: "ready", timeZone: "America/Manaus" });
    expect(result.current.branch.branch).toBe("comercio");
    expect(mockedGet).toHaveBeenCalledTimes(1);
  });

  it("telas fiscais: o fuso do ESTABELECIMENTO vale no lugar do da empresa (sem ler o fuso da empresa); ausente ou inválido é erro", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    const { wrapper } = criar("empresa-a");
    const rioBranco = renderHook(() => useBusinessDay({ timeZone: "America/Rio_Branco" }), { wrapper });
    await assentar();
    expect(rioBranco.result.current).toMatchObject({ state: "ready", timeZone: "America/Rio_Branco", today: "2026-12-09" });
    expect(mockedGet).not.toHaveBeenCalled();

    for (const given of [undefined, null, "", "BRT"]) {
      const invalido = renderHook(() => useBusinessDay({ timeZone: given }), { wrapper });
      await assentar();
      expect(invalido.result.current).toMatchObject({ state: "error", timeZone: null, today: "" });
    }
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it("sem empresa ativa (tela fora do provedor): vale o padrão do produto, Brasília", async () => {
    vi.setSystemTime(new Date("2026-12-10T02:30:00Z"));
    const { wrapper } = criar(null);
    const { result } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current).toMatchObject({ state: "ready", timeZone: "America/Sao_Paulo", today: "2026-12-09" });
    expect(mockedGet).not.toHaveBeenCalled();
  });

  it("a tela aberta desde ontem: o dia vira sozinho à meia-noite da empresa, mesmo sem nada acontecer na tela", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:00:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current.today).toBe("2026-12-09");
    await irPara("2026-12-10T03:59:00Z");
    expect(result.current.today).toBe("2026-12-09");
    await irPara("2026-12-10T04:01:00Z");
    expect(result.current.today).toBe("2026-12-10");
    // e vira de novo no dia seguinte
    await irPara("2026-12-11T04:01:00Z");
    expect(result.current.today).toBe("2026-12-11");
  });

  it("ao voltar para a aba (relógio andou com o computador dormindo), o dia é refeito na hora", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:00:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDay(), { wrapper });
    await assentar();
    expect(result.current.today).toBe("2026-12-09");
    // o relógio pula sem os temporizadores rodarem (suspensão da máquina)
    vi.setSystemTime(new Date("2026-12-10T06:00:00Z"));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(result.current.today).toBe("2026-12-10");
  });
});

describe("useBusinessDayField: campo de data que segue o dia até a pessoa escolher", () => {
  it("sem escolha, acompanha o dia da empresa; ao salvar, o valor é o do relógio naquele instante", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDayField(), { wrapper });
    expect(result.current.value).toBe("");
    expect(result.current.current()).toBe("");
    await assentar();
    expect(result.current.value).toBe("2026-12-09");
    expect(result.current.touched).toBe(false);

    // vira o dia e o temporizador ainda não rodou (aba em segundo plano): ao salvar, vale o dia certo
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    expect(result.current.current()).toBe("2026-12-10");
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  });

  it("depois que a pessoa escolhe, o dia dela fica (mesmo virando o dia), até limpar a escolha", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDayField(), { wrapper });
    await assentar();
    act(() => result.current.set("2026-12-01"));
    expect(result.current).toMatchObject({ value: "2026-12-01", touched: true });
    await irPara("2026-12-10T04:30:00Z");
    expect(result.current.value).toBe("2026-12-01");
    expect(result.current.current()).toBe("2026-12-01");
    act(() => result.current.reset());
    expect(result.current.value).toBe("2026-12-10");
  });

  it("a pessoa que apaga o campo não leva o dia de volta sozinho", async () => {
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDayField(), { wrapper });
    await assentar();
    act(() => result.current.set(""));
    expect(result.current.value).toBe("");
    expect(result.current.current()).toBe("");
  });

  it("fuso com erro: o campo fica vazio e a pessoa escolhe", async () => {
    mockedGet.mockRejectedValue(new Error("falhou"));
    const { wrapper } = criar("empresa-a");
    const { result } = renderHook(() => useBusinessDayField(), { wrapper });
    await assentar();
    expect(result.current.value).toBe("");
    expect(result.current.day.state).toBe("error");
    act(() => result.current.set("2026-12-05"));
    expect(result.current.current()).toBe("2026-12-05");
  });
});

describe("useSeedDays: formulário com vários campos de data sementes", () => {
  type Values = { emissao: string; vencimento: string; observacao: string };

  function usar(options: { enabled?: boolean } = {}) {
    return renderHook(
      () => {
        const day = useBusinessDay();
        const [values, setValues] = useState<Values>({ emissao: "", vencimento: "", observacao: "" });
        useSeedDays(day, setValues, ["emissao", "vencimento"], options);
        return { values, setValues, day };
      },
      { wrapper: criar("empresa-a").wrapper },
    );
  }

  it("preenche as datas vazias quando o fuso chega e as acompanha na virada do dia", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { result } = usar();
    expect(result.current.values).toEqual({ emissao: "", vencimento: "", observacao: "" });
    await assentar();
    expect(result.current.values).toEqual({ emissao: "2026-12-09", vencimento: "2026-12-09", observacao: "" });
    await irPara("2026-12-10T04:30:00Z");
    expect(result.current.values).toEqual({ emissao: "2026-12-10", vencimento: "2026-12-10", observacao: "" });
  });

  it("não mexe no campo que a pessoa mudou, nem no que ela apagou", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { result } = usar();
    await assentar();
    act(() => result.current.setValues((v) => ({ ...v, emissao: "2026-12-01", vencimento: "" })));
    await irPara("2026-12-10T04:30:00Z");
    expect(result.current.values).toEqual({ emissao: "2026-12-01", vencimento: "", observacao: "" });
  });

  it("com o fuso em erro, as datas ficam vazias para a pessoa escolher", async () => {
    mockedGet.mockRejectedValue(new Error("falhou"));
    const { result } = usar();
    await assentar();
    expect(result.current.values).toEqual({ emissao: "", vencimento: "", observacao: "" });
  });

  it("desligado (edição de documento existente): nunca troca a data gravada", async () => {
    vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
    mockedGet.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    const { result } = usar({ enabled: false });
    await assentar();
    expect(result.current.values).toEqual({ emissao: "", vencimento: "", observacao: "" });
  });
});
