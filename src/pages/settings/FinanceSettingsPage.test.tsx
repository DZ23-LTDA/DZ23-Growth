import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "@/features/finance-settings/test-utils";
import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { restoreViewport, setViewport } from "@/features/catalog/test-utils";

import { FinanceSettingsPage } from "./FinanceSettingsPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn(async () => ({ businessTimezone: "America/Sao_Paulo" })) } }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  setViewport(1280);
});
afterEach(() => restoreViewport());

const URL = "/dashboard/configuracoes/financeiro";

describe("Configurações › Financeiro (F3-I7)", () => {
  it("abre em Categorias, com o título da página e as seis abas", async () => {
    renderSettings(<FinanceSettingsPage />, URL);
    expect(screen.getByRole("heading", { level: 1, name: "Configurações do financeiro" })).toBeInTheDocument();
    expect(await screen.findByRole("tree", { name: "Categorias de despesa" })).toBeInTheDocument();
    const abas = screen.getAllByRole("tab").map((t) => t.textContent);
    expect(abas).toEqual(["Categorias", "Centros de custo", "Padrões", "Régua de cobrança", "Alçadas", "Do sistema antigo"]);
    expect(document.title).toMatch(/Configurações do financeiro/u);
  });

  it("a aba vem da URL (?aba=) e muda com o clique e com o teclado", async () => {
    renderSettings(<FinanceSettingsPage />, `${URL}?aba=alcadas`);
    expect(await screen.findByLabelText("Faixa 1")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "Padrões" }));
    expect(await screen.findByLabelText("Multa (% uma vez)")).toBeInTheDocument();
    act(() => screen.getByRole("tab", { name: "Padrões" }).focus());
    await user.keyboard("{ArrowRight}");
    expect(await screen.findByRole("heading", { name: /Régua de cobrança ligada/u })).toBeInTheDocument();
  });

  it("aba desconhecida cai em Categorias", async () => {
    renderSettings(<FinanceSettingsPage />, `${URL}?aba=xyz`);
    expect(await screen.findByRole("tree")).toBeInTheDocument();
  });

  it("sem acesso ao financeiro: tela de sem permissão e nenhuma consulta ao servidor", async () => {
    mocks.access.current = fakeAccess({ deny: ["finance_setup"] });
    renderSettings(<FinanceSettingsPage />, URL);
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(server.calls).toHaveLength(0);
  });

  it("acesso ainda carregando: esqueleto, não a tela", async () => {
    mocks.access.current = fakeAccess({ status: "loading" });
    renderSettings(<FinanceSettingsPage />, URL);
    expect(await screen.findByText("Conferindo o seu acesso…")).toBeInTheDocument();
    expect(server.calls).toHaveLength(0);
  });

  it("quem não administra a empresa não vê a aba do sistema antigo", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["settings", "edit"]] });
    renderSettings(<FinanceSettingsPage />, URL);
    await screen.findByRole("tree");
    expect(screen.queryByRole("tab", { name: "Do sistema antigo" })).toBeNull();
  });

  it("a aba do sistema antigo lista os itens do relatório", async () => {
    server.legacy = { notMigratedCount: 1, generatedAt: null, items: [{ resource: "finance", id: "bbbbbbbb-0000-4000-8000-000000000001", reason: "Título sem valor: lance de novo no Financeiro com o valor certo.", label: "Mensalidade" }] };
    renderSettings(<FinanceSettingsPage />, `${URL}?aba=antigo`);
    expect(await screen.findByText("Mensalidade")).toBeInTheDocument();
    expect(screen.getByText(/Título sem valor/u)).toBeInTheDocument();
  });

  it("a aba da régua traz a autorização na cobrança por WhatsApp junto com a régua", async () => {
    renderSettings(<FinanceSettingsPage />, `${URL}?aba=regua`);
    expect(await screen.findByRole("region", { name: "Autorização para cobrar por WhatsApp" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: /Régua de cobrança ligada/u })).toBeInTheDocument();
  });

  it("390 px: abas rolam dentro da própria faixa e o conteúdo é uma coluna só (sem tabela)", async () => {
    setViewport(390);
    renderSettings(<FinanceSettingsPage />, `${URL}?aba=alcadas`);
    await screen.findByLabelText("Faixa 1");
    const lista = screen.getByRole("tablist");
    expect(lista.parentElement!.className).toMatch(/overflow-x-auto/u);
    expect(screen.queryByRole("table")).toBeNull();
    expect(within(screen.getByLabelText("Faixa 1")).getByLabelText("De (R$) — faixa 1")).toBeInTheDocument();
  });

  it.each([
    ["categorias", "tree"],
    ["centros", "list"],
    ["padroes", "form"],
    ["regua", "form"],
    ["alcadas", "form"],
  ])("axe: aba %s sem violações", async (aba) => {
    const { container } = renderSettings(<FinanceSettingsPage />, `${URL}?aba=${aba}`);
    await screen.findAllByRole("tabpanel");
    await screen.findByRole(aba === "categorias" ? "tree" : aba === "centros" ? "list" : "form", {}, { timeout: 3000 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expectNoAxeViolations(container);
  });
});
