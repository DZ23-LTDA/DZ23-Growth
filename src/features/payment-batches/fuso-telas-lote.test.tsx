import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { CompanySettingsApiClient, type CompanySettingsDto } from "@/services/company-settings.service";
import { useAuthStore } from "@/stores/authStore";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { BatchForm } from "./BatchForm";
import { ME, PAG_ALUGUEL, batchesRoutes, linhaDe, newFake, type FakeBatches } from "./test-fixtures";

/*
 * FUSO-TELAS (R-F6-31): a data do pagamento do lote novo nasce com o dia da EMPRESA, sem Brasília por chute. Dados SINTETICOS.
 * Instantes de 10/12/2026: Noronha 01:30Z/02:30Z, São Paulo 02:30Z/03:30Z, Manaus 03:30Z/04:30Z, Rio Branco 04:30Z/05:30Z.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const mocked = apiMock(api);
const mockedSettings = vi.mocked(CompanySettingsApiClient.get);
let server: FakeBatches;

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
      membership: { id: `${id}-membership`, userId: ME, companyId: id, workspaceId: `${id}-workspace`, role: "owner" },
    },
    tenants: [],
    switchTenant: async () => undefined,
  };
}

function montar() {
  server = newFake();
  routeApi(mocked, batchesRoutes(server));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantOf("empresa-a")}>
        <MemoryRouter>
          <BatchForm open onOpenChange={vi.fn()} mode={{ kind: "new", installmentIds: [PAG_ALUGUEL] }} onSaved={vi.fn()} />
        </MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

const posts = () => server.calls.filter((call) => call.method === "POST" && call.path === "/api/finance/payment-batches");

async function salvarRascunho(user: ReturnType<typeof userEvent.setup>) {
  const aluguel = await screen.findByRole("group", { name: /Aluguel do galpão/u });
  await user.type(within(aluguel).getByLabelText("Linha digitável do boleto"), linhaDe(300_000, "2030-01-15"));
  await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
  await waitFor(() => expect(posts()).toHaveLength(1));
  return posts()[0]!.body as { scheduledFor: string };
}

beforeEach(() => {
  accessState.options = {};
  useAuthStore.setState({ user: { id: ME } as never });
  for (const fn of Object.values(mocked)) fn.mockReset();
  mockedSettings.mockReset();
  mockedSettings.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
  setViewport(1280);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("BatchForm: a data do pagamento do lote novo é o dia da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 sugere 09/12 e 00h30 sugere 10/12`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = montar();
      await waitFor(() => expect(screen.getByLabelText("Data do pagamento")).toHaveValue("2026-12-09"));
      primeiro.unmount();
      vi.setSystemTime(new Date(depois));
      montar();
      await waitFor(() => expect(screen.getByLabelText("Data do pagamento")).toHaveValue("2026-12-10"));
    });
  }

  it("tela aberta desde ontem: o dia virou e o lote vai com o dia novo (e a data mínima não barra)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    montar();
    await waitFor(() => expect(screen.getByLabelText("Data do pagamento")).toHaveValue("2026-12-09"));
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    expect((await salvarRascunho(user)).scheduledFor).toBe("2026-12-10");
  });

  it("fuso com erro: data vazia, aviso na tela e nada é enviado até a pessoa escolher o dia", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const user = userEvent.setup();
    montar();
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Data do pagamento")).toHaveValue("");
    const aluguel = await screen.findByRole("group", { name: /Aluguel do galpão/u });
    await user.type(within(aluguel).getByLabelText("Linha digitável do boleto"), linhaDe(300_000, "2030-01-15"));
    await user.click(screen.getByRole("button", { name: "Salvar rascunho" }));
    expect(await screen.findByText("Escolha a data do pagamento.")).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });
});

describe("internet lenta: o lote novo espera o dia da empresa", () => {
  it("os botões de salvar esperam o fuso e liberam quando ele chega", async () => {
    let chegar = () => undefined as void;
    mockedSettings.mockReturnValue(new Promise((resolve) => { chegar = () => resolve(settingsOf("empresa-a", "America/Manaus")); }));
    montar();
    const salvar = await screen.findByRole("button", { name: "Salvar rascunho" });
    expect(salvar).toBeDisabled();
    expect(screen.getByRole("button", { name: "Salvar e enviar para aprovação" })).toBeDisabled();
    await act(async () => chegar());
    await waitFor(() => expect(salvar).toBeEnabled());
  });
});
