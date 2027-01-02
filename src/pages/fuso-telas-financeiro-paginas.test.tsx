import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { CompanySettingsApiClient, type CompanySettingsDto } from "@/services/company-settings.service";

import { CommissionsPage } from "./CommissionsPage";
import { FinancialDocumentsPage } from "./FinancialDocumentsPage";

/*
 * FUSO-TELAS (R-F6-31): Comissões (período padrão) e Documentos Financeiros (data de emissão) usam o dia da EMPRESA.
 * Dados SINTETICOS. Instantes de 10/12/2026: Noronha 01:30Z/02:30Z, São Paulo 02:30Z/03:30Z, Manaus 03:30Z/04:30Z, Rio Branco 04:30Z/05:30Z.
 */
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn() } }));
const mocks = vi.hoisted(() => ({ list: vi.fn(), summary: vi.fn(), rules: vi.fn(), create: vi.fn() }));
vi.mock("@/features/commissions/api", async (original) => ({
  ...(await original<typeof import("@/features/commissions/api")>()),
  listCommissions: mocks.list,
  getCommissionSummary: mocks.summary,
}));
vi.mock("@/features/pricing/api", async (original) => ({ ...(await original<typeof import("@/features/pricing/api")>()), listCommissionRules: mocks.rules }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: ["commissions", "documents"] }) };
});
vi.mock("@/services/hooks/useFinancialDocuments", () => ({
  useFinancialDocuments: () => ({ data: [] }),
  useCreateFinancialDocument: () => ({ mutate: mocks.create, mutateAsync: vi.fn(), isPending: false }),
  useUpdateFinancialDocument: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useDeleteFinancialDocument: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));

const mockedSettings = vi.mocked(CompanySettingsApiClient.get);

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

function montar(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantOf("empresa-a")}><MemoryRouter initialEntries={["/dashboard/comissoes"]}>{ui}</MemoryRouter></TenantContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockedSettings.mockReset();
  mockedSettings.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
  mocks.list.mockReset().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
  mocks.summary.mockReset().mockResolvedValue({ items: [], totals: { expectedCents: 0, releasedCents: 0, paidCents: 0, payableCents: 0 } });
  mocks.rules.mockReset().mockResolvedValue([]);
  mocks.create.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("CommissionsPage: o período padrão é o do dia da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 de 09/12 e 00h30 de 10/12`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = montar(<CommissionsPage />);
      await waitFor(() => expect(mocks.summary).toHaveBeenCalledWith({ from: "2026-12-01", to: "2026-12-09" }));
      primeiro.unmount();
      mocks.summary.mockClear();
      vi.setSystemTime(new Date(depois));
      montar(<CommissionsPage />);
      await waitFor(() => expect(mocks.summary).toHaveBeenCalledWith({ from: "2026-12-01", to: "2026-12-10" }));
    });
  }

  it("virada de mês: Manaus 23h30 de 31/12 ainda é dezembro, 00h30 já é janeiro", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T03:30:00Z") });
    const primeiro = montar(<CommissionsPage />);
    await waitFor(() => expect(mocks.summary).toHaveBeenCalledWith({ from: "2026-12-01", to: "2026-12-31" }));
    primeiro.unmount();
    mocks.summary.mockClear();
    vi.setSystemTime(new Date("2027-01-01T04:30:00Z"));
    montar(<CommissionsPage />);
    await waitFor(() => expect(mocks.summary).toHaveBeenCalledWith({ from: "2027-01-01", to: "2027-01-01" }));
  });

  it("a data que a pessoa escolheu fica quando o dia vira; a outra segue o dia", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    montar(<CommissionsPage />);
    await waitFor(() => expect(screen.getByLabelText("Até")).toHaveValue("2026-12-09"));
    await user.clear(screen.getByLabelText("De"));
    await user.type(screen.getByLabelText("De"), "2026-11-15");
    expect(screen.getByLabelText("De")).toHaveValue("2026-11-15");
    expect(screen.getByLabelText("Até")).toHaveValue("2026-12-09");
  });

  it("fuso com erro: período vazio, aviso na tela e nenhuma consulta com dia chutado", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    montar(<CommissionsPage />);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("De")).toHaveValue("");
    expect(screen.getByLabelText("Até")).toHaveValue("");
    expect(await screen.findByText("Escolha um período válido para ver as comissões.")).toBeInTheDocument();
    expect(mocks.summary).not.toHaveBeenCalled();
  });
});

describe("FinancialDocumentsPage: a data de emissão do documento novo é o dia da empresa", () => {
  beforeEach(() => {
    // O seletor (Radix) pede estas duas funções, que o jsdom não tem.
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
  });

  /** Os campos deste diálogo antigo não ligam o rótulo ao campo: acha o campo irmão do texto. */
  const campo = async (rotulo: string): Promise<HTMLInputElement> => {
    const texto = within(await screen.findByRole("dialog")).getByText(rotulo);
    return texto.parentElement!.querySelector("input")!;
  };

  async function abrirNovo(user: ReturnType<typeof userEvent.setup>) {
    const seletor = screen.getAllByRole("combobox").find((item) => item.textContent?.includes("Novo documento"))!;
    seletor.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    return campo("Data de emissão");
  }

  it("Manaus 23h30 sugere 09/12; depois da meia-noite da empresa, 10/12", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    montar(<FinancialDocumentsPage />);
    await waitFor(() => expect(mockedSettings).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(await abrirNovo(user)).toHaveValue("2026-12-09");
  });

  it("FIX-F6-W6: a pessoa apaga a data de emissão e ela fica vazia (não volta sozinha para hoje)", async () => {
    const user = userEvent.setup();
    montar(<FinancialDocumentsPage />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    const emissao = await abrirNovo(user);
    expect(emissao).not.toHaveValue("");
    await user.clear(emissao);
    expect(await campo("Data de emissão")).toHaveValue("");
  });

  it("fuso com erro: emissão vazia, aviso na tela, e salvar pede a data", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const user = userEvent.setup();
    montar(<FinancialDocumentsPage />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(await abrirNovo(user)).toHaveValue("");
    expect(screen.getByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    await user.type(await campo("Credor"), "Credor SINTETICO");
    await user.type(await campo("Devedor"), "Devedor SINTETICO");
    await user.click(screen.getByRole("button", { name: /^Salvar/u }));
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("internet lenta: o documento financeiro novo espera o dia da empresa", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
  });

  it('"Salvar" espera o fuso e libera quando ele chega', async () => {
    let chegar = () => undefined as void;
    mockedSettings.mockReturnValue(new Promise((resolve) => { chegar = () => resolve(settingsOf("empresa-a", "America/Manaus")); }));
    const user = userEvent.setup();
    montar(<FinancialDocumentsPage />);
    const seletor = screen.getAllByRole("combobox").find((item) => item.textContent?.includes("Novo documento"))!;
    seletor.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    const salvar = within(await screen.findByRole("dialog")).getByRole("button", { name: /^Salvar/u });
    expect(salvar).toBeDisabled();
    await act(async () => chegar());
    await waitFor(() => expect(salvar).toBeEnabled());
  });
});
