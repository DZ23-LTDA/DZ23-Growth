import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { SettingsPage } from "./SettingsPage";

/*
 * FIX-TELAS2 item 5: Configurações ganhou a seção "Menu" (painel de itens fixados) e, em "Dados da empresa",
 * o campo "Fuso horário da empresa" (businessTimezone).
 */

const state = vi.hoisted(() => ({
  access: null as unknown,
  get: vi.fn(),
  update: vi.fn(),
  updateCompany: vi.fn(),
}));

vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, USE_REST_API: true, runtime: { ...original.runtime, USE_REST_API: true } };
});
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => state.access,
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Dona", email: "d@a.test", role: "admin", permissions: [] }, setRole: vi.fn(), loading: false }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "growth" } }, tenants: [], switchTenant: vi.fn() }),
}));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES.servicos };
});
vi.mock("@/services/company-settings.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/company-settings.service")>()),
  CompanySettingsApiClient: { get: state.get, update: state.update, updateCompany: state.updateCompany },
}));
vi.mock("@/services/branding.service", () => ({
  BrandingApiClient: { get: vi.fn().mockResolvedValue({}), update: vi.fn(), uploadLogo: vi.fn(), deleteAsset: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), message: vi.fn() }) }));

function renderSettings(search: string) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/dashboard/configuracoes${search}`]}>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.access = fakeAccess();
  state.get.mockReset();
  state.update.mockReset();
  state.updateCompany.mockReset();
  state.get.mockResolvedValue({ tenantId: "t", companyId: "empresa-a", businessTimezone: "America/Manaus", menuPinned: [] });
  state.updateCompany.mockResolvedValue({ id: "empresa-a", name: "Empresa A", slug: "a", createdAt: "2026-01-01T00:00:00.000Z" });
  state.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({ tenantId: "t", companyId: "empresa-a", ...patch }));
});
afterEach(cleanup);

describe("FIX-TELAS2 item 5: seção 'Menu' em Configurações", () => {
  it("o menu lateral de Configurações tem 'Menu' e a seção mostra o painel de itens fixados", async () => {
    const user = userEvent.setup();
    renderSettings("");
    await user.click(within(screen.getByRole("navigation")).getByRole("button", { name: "Menu" }));
    expect(await screen.findByRole("heading", { name: "Menu principal" })).toBeInTheDocument();
    expect(screen.getByLabelText("Mostrar Caixa no menu principal")).toBeInTheDocument();
  });

  it("abre direto pelo endereço ?section=menu", async () => {
    renderSettings("?section=menu");
    expect(await screen.findByRole("heading", { name: "Menu principal" })).toBeInTheDocument();
  });

  it("sem settings.view a seção do menu é da empresa e não abre", () => {
    state.access = fakeAccess({ deny: ["settings"] });
    renderSettings("?section=menu");
    expect(screen.queryByRole("heading", { name: "Menu principal" })).toBeNull();
  });
});

describe("FIX-TELAS2 item 5: 'Fuso horário da empresa' em Dados da empresa", () => {
  it("mostra o fuso que o servidor tem e o aviso do que muda", async () => {
    renderSettings("?section=empresa");
    const select = await screen.findByLabelText("Fuso horário da empresa");
    await waitFor(() => expect(select).toHaveValue("America/Manaus"));
    expect(screen.getByText(/Muda o que é “hoje”, os vencimentos e o horário em que a régua de cobrança envia/u)).toBeInTheDocument();
  });

  it("trocar o fuso e salvar manda businessTimezone no PATCH das configurações", async () => {
    const user = userEvent.setup();
    renderSettings("?section=empresa");
    const select = await screen.findByLabelText("Fuso horário da empresa");
    await waitFor(() => expect(select).toHaveValue("America/Manaus"));
    await user.selectOptions(select, "America/Rio_Branco");
    await user.click(screen.getByRole("button", { name: "Salvar empresa" }));
    await waitFor(() => expect(state.update).toHaveBeenCalled());
    expect(state.update.mock.calls[0]![1]).toMatchObject({ businessTimezone: "America/Rio_Branco" });
  });

  it("sem mexer no fuso, o PATCH não leva businessTimezone (não mexe no que não mudou)", async () => {
    const user = userEvent.setup();
    renderSettings("?section=empresa");
    const select = await screen.findByLabelText("Fuso horário da empresa");
    await waitFor(() => expect(select).toHaveValue("America/Manaus"));
    await user.click(screen.getByRole("button", { name: "Salvar empresa" }));
    await waitFor(() => expect(state.update).toHaveBeenCalled());
    expect(state.update.mock.calls[0]![1]).not.toHaveProperty("businessTimezone");
  });

  it("fuso recusado pelo servidor mostra erro e mantém a tela", async () => {
    const user = userEvent.setup();
    state.update.mockRejectedValue(new Error("Fuso horário inválido."));
    renderSettings("?section=empresa");
    const select = await screen.findByLabelText("Fuso horário da empresa");
    await waitFor(() => expect(select).toHaveValue("America/Manaus"));
    await user.selectOptions(select, "America/Eirunepe");
    await user.click(screen.getByRole("button", { name: "Salvar empresa" }));
    await waitFor(() => expect(state.update).toHaveBeenCalled());
    expect(screen.getByLabelText("Fuso horário da empresa")).toHaveValue("America/Eirunepe");
    expect(screen.queryByRole("link", { name: "Ir para Fechar o mês" })).toBeNull();
  });

  // R27 DIN-1 (R-DIN-08): com mês fechado no financeiro o servidor recusa a troca.
  it("com mês fechado, diz junto do campo por que não trocou e leva a quem reabre; nada foi salvo", async () => {
    const user = userEvent.setup();
    const reason = "O financeiro está fechado até 31/12/2025, por isso o fuso horário da empresa não pode mudar. Para trocar, reabra todos os meses.";
    state.update.mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message: reason, details: { serverCode: "FINANCE_PERIOD_TIMEZONE_LOCKED" } }));
    renderSettings("?section=empresa");
    const select = await screen.findByLabelText("Fuso horário da empresa");
    await waitFor(() => expect(select).toHaveValue("America/Manaus"));
    await user.selectOptions(select, "America/Eirunepe");
    await user.click(screen.getByRole("button", { name: "Salvar empresa" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(reason);
    expect(alert).toHaveTextContent("Nada foi salvo.");
    expect(within(alert).getByRole("link", { name: "Ir para Fechar o mês" })).toHaveAttribute("href", "/dashboard/configuracoes/financeiro?aba=fechamento");
    expect(state.updateCompany).not.toHaveBeenCalled();
    await expectNoAxeViolations(alert.parentElement!);

    // Voltar ao fuso de antes tira o aviso e deixa salvar o resto.
    await user.selectOptions(screen.getByLabelText("Fuso horário da empresa"), "America/Manaus");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Salvar empresa" }));
    await waitFor(() => expect(state.updateCompany).toHaveBeenCalled());
    expect(state.update.mock.calls[1]![1]).not.toHaveProperty("businessTimezone");
  });

  it("quem não vê as configurações do financeiro lê a quem pedir, sem link", async () => {
    const user = userEvent.setup();
    state.access = fakeAccess({ deny: ["finance_setup"] });
    state.update.mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "O financeiro está fechado.", details: { serverCode: "FINANCE_PERIOD_TIMEZONE_LOCKED" } }));
    renderSettings("?section=empresa");
    const select = await screen.findByLabelText("Fuso horário da empresa");
    await waitFor(() => expect(select).toHaveValue("America/Manaus"));
    await user.selectOptions(select, "America/Eirunepe");
    await user.click(screen.getByRole("button", { name: "Salvar empresa" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Peça a quem cuida do financeiro.");
    expect(within(alert).queryByRole("link")).toBeNull();
  });
});
