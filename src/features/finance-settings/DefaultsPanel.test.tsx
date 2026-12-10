import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { DefaultsPanel } from "./DefaultsPanel";
import { CONTA_ITAU, apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown }, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn(async () => ({ businessTimezone: "America/Manaus" })) } }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});

const ready = () => screen.findByLabelText("Multa (% uma vez)");

describe("Padrões do financeiro (F3-I7)", () => {
  it("mostra multa, juros e as contas escolhidas", async () => {
    renderSettings(<DefaultsPanel />);
    expect(await ready()).toHaveValue("2");
    expect(screen.getByLabelText("Juros (% ao mês)")).toHaveValue("1");
    expect((await screen.findAllByRole("option", { name: "Itaú empresa" })).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByLabelText("Cobranças (boleto, Pix, link)")).toHaveValue(CONTA_ITAU));
  });

  it("multa acima de 2 % avisa do limite para pessoa física; até 2 % não avisa", async () => {
    renderSettings(<DefaultsPanel />);
    const multa = await ready();
    const user = userEvent.setup();
    expect(screen.queryByText(/limitada a 2 %/u)).toBeNull();
    await user.clear(multa);
    await user.type(multa, "3");
    expect(await screen.findByText(/para cliente pessoa física a multa é limitada a 2 %/u)).toBeInTheDocument();
    await user.clear(multa);
    await user.type(multa, "2");
    expect(screen.queryByText(/limitada a 2 %/u)).toBeNull();
  });

  it("explica o arredondamento NBR 5891 feito no servidor", async () => {
    renderSettings(<DefaultsPanel />);
    await ready();
    expect(screen.getByText(/NBR 5891/u)).toBeInTheDocument();
  });

  it("salva só o que mudou, em pontos-base", async () => {
    renderSettings(<DefaultsPanel />);
    const multa = await ready();
    const user = userEvent.setup();
    await user.clear(multa);
    await user.type(multa, "2,5");
    const juros = screen.getByLabelText("Juros (% ao mês)");
    await user.clear(juros);
    await user.type(juros, "1,5");
    await user.click(screen.getByRole("button", { name: "Salvar padrões" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(server.calls.find((c) => c.method === "PATCH")!.body).toEqual({ defaultFineBp: 250, defaultInterestMonthlyBp: 150 });
  });

  it("troca e limpa contas", async () => {
    renderSettings(<DefaultsPanel />);
    await ready();
    await screen.findAllByRole("option", { name: "Itaú empresa" });
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText("Pagamentos em lote"), CONTA_ITAU);
    await user.selectOptions(screen.getByLabelText("Cobranças (boleto, Pix, link)"), "");
    await user.click(screen.getByRole("button", { name: "Salvar padrões" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(server.calls.find((c) => c.method === "PATCH")!.body).toEqual({ paymentBatchAccountId: CONTA_ITAU, chargesAccountId: null });
  });

  it("percentual inválido ou acima de 10 não envia", async () => {
    renderSettings(<DefaultsPanel />);
    const multa = await ready();
    const user = userEvent.setup();
    await user.clear(multa);
    await user.type(multa, "12");
    await user.click(screen.getByRole("button", { name: "Salvar padrões" }));
    expect(await screen.findByText(/percentual de 0 a 10/u)).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("erro do servidor (conta inválida) aparece", async () => {
    server.overrides.set("PATCH /api/finance/settings", () => { throw apiError(422, "FINANCE_SETTINGS_ACCOUNT_INVALID", "Escolha uma conta ativa desta empresa."); });
    renderSettings(<DefaultsPanel />);
    const multa = await ready();
    const user = userEvent.setup();
    await user.clear(multa);
    await user.type(multa, "1");
    await user.click(screen.getByRole("button", { name: "Salvar padrões" }));
    expect(await screen.findByText("Escolha uma conta ativa desta empresa.")).toBeInTheDocument();
  });

  it("sem acesso às contas bancárias: explica e trava a escolha", async () => {
    mocks.access.current = fakeAccess({ deny: ["bank_accounts"] });
    renderSettings(<DefaultsPanel />);
    await ready();
    expect(screen.getByText(/não vê as contas bancárias/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Pagamentos em lote")).toBeDisabled();
    expect(server.calls.some((c) => c.path === "/api/finance/bank-accounts")).toBe(false);
  });

  it("axe: sem violações", async () => {
    const { container } = renderSettings(<DefaultsPanel />);
    await ready();
    await screen.findAllByRole("option", { name: "Itaú empresa" });
    await expectNoAxeViolations(container);
  });
});
