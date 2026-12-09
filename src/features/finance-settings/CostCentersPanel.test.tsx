import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { CostCentersPanel } from "./CostCentersPanel";
import { CC_LOJA, apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown }, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn(async () => ({ businessTimezone: "America/Sao_Paulo" })) } }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});

describe("Centros de custo (F3-I7)", () => {
  it("lista com código e situação", async () => {
    renderSettings(<CostCentersPanel />);
    expect(await screen.findByText("Loja")).toBeInTheDocument();
    expect(screen.getByText(/Código L01 · Ativo/u)).toBeInTheDocument();
  });

  it("cria com chave de idempotência e fecha o painel", async () => {
    renderSettings(<CostCentersPanel />);
    await screen.findByText("Loja");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Novo centro de custo" }));
    const painel = await screen.findByRole("dialog");
    await user.type(within(painel).getByLabelText("Nome"), "Oficina");
    await user.type(within(painel).getByLabelText("Código (opcional)"), "O02");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "POST")).toBeTruthy());
    const body = server.calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: "Oficina", code: "O02" });
    expect(String(body.idempotencyKey).length).toBeGreaterThanOrEqual(8);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("nome repetido: mostra a mensagem do servidor e mantém o painel", async () => {
    server.overrides.set("POST /api/finance/cost-centers", () => { throw apiError(409, "FINANCE_COST_CENTER_NAME_DUPLICATE", "Já existe um centro de custo com este nome."); });
    renderSettings(<CostCentersPanel />);
    await screen.findByText("Loja");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Novo centro de custo" }));
    const painel = await screen.findByRole("dialog");
    await user.type(within(painel).getByLabelText("Nome"), "Loja");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findByText("Já existe um centro de custo com este nome.")).toBeInTheDocument();
  });

  it("desativa e reativa", async () => {
    renderSettings(<CostCentersPanel />);
    await screen.findByText("Loja");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Desativar Loja" }));
    await waitFor(() => expect(server.calls.some((c) => c.path === `/api/finance/cost-centers/${CC_LOJA}/deactivate`)).toBe(true));
    await user.click(await screen.findByRole("button", { name: "Reativar Loja" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "PATCH")!.body).toEqual({ active: true }));
  });

  it("vazio traz a próxima ação; sem permissão não há botões", async () => {
    server.costCenters = [];
    mocks.access.current = fakeAccess({ denyActions: [["finance_setup", "edit"]] });
    renderSettings(<CostCentersPanel />);
    expect(await screen.findByText("Nenhum centro de custo ainda")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Novo centro de custo" })).toBeNull();
  });

  it("axe: sem violações", async () => {
    const { container } = renderSettings(<CostCentersPanel />);
    await screen.findByText("Loja");
    await expectNoAxeViolations(container);
  });
});
