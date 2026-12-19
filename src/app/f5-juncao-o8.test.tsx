import { readFileSync } from "node:fs";

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CalendarClock } from "lucide-react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Topbar } from "@/components/layout/Topbar";
import { AGENDA_SETTINGS_PATH } from "@/features/appointments/api";
import { purchaseOrderLink } from "@/features/inventory/api";
import { DEPOSITO, PRODUTO_ACUCAR, PRODUTO_FARINHA, fakeApi, installFake, newFake, renderPurchases, type FakePurchases } from "@/features/purchases/test-utils";
import { api } from "@/lib/api";
import { PurchasesPage } from "@/pages/PurchasesPage";
import { ReconciliationPage } from "@/pages/ReconciliationPage";
import { AGENDA_SETTINGS_PATH as SETTINGS_AGENDA_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "@/pages/settings/settings-navigation";
import type { FakeAccessOptions } from "@/test/access";
import { setViewport } from "@/test/parties";
import { deriveRouterRouteInventory } from "../../scripts/lib/router-route-inventory.mjs";

/*
 * Junção da onda 8 da F5 (D7 telas do caixa, F3 inventário/produção/indicadores, E6 tela da agenda), lado do navegador:
 *   - E6: Configurações › Agenda (entrada no menu de Configurações e rota protegida por calendar.view);
 *   - D7: o "Sair" do topo apaga o catálogo e o turno do PDV neste aparelho e avisa as vendas que ainda não foram enviadas;
 *   - D7: a conciliação de cartões também aparece em Financeiro › Conciliação (DEC-63);
 *   - F3 → F1: "Criar pedido de compra" da reposição abre o pedido novo de Compras já com os itens e o depósito.
 * Nada do servidor muda nesta onda (sem teste de junção do backend).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const mocks = vi.hoisted(() => ({
  access: { options: {} as import("@/test/access").FakeAccessOptions },
  calls: [] as string[],
  logout: vi.fn(),
  signOut: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn(), message: vi.fn() },
}));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const { fakeAccess } = await import("@/test/access");
  return { ...(await importOriginal<typeof import("@/features/access/useAccess")>()), useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("sonner", async (importOriginal) => ({ ...(await importOriginal<typeof import("sonner")>()), toast: mocks.toast }));
vi.mock("@/services/pos.service", () => ({ posService: { offline: { logout: mocks.logout } } }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Dona A", email: "dona@a.test", role: "admin", permissions: [] }, signOut: mocks.signOut }),
}));
// O topo: seletor de empresa, busca, sino e perfil do ramo têm testes próprios; aqui só o "Sair" importa.
vi.mock("@/components/layout/CompanySwitcher", () => ({ CompanySwitcher: () => <button type="button">Seletor de empresa</button> }));
vi.mock("@/components/layout/TopbarSearch", () => ({ TopbarSearch: () => <input aria-label="Busca do topo" /> }));
vi.mock("@/components/layout/NotificationsBell", () => ({ NotificationsBell: () => <button type="button">Notificações</button> }));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES.nao_definido };
});
// A conciliação bancária e a de cartões têm testes próprios; aqui só a ligação na página.
vi.mock("@/features/reconciliation/ReconciliationWorkspace", () => ({ ReconciliationWorkspace: () => <p>Área da conciliação bancária</p> }));
vi.mock("@/features/card-reconciliation/CardReconciliationPanel", () => ({ CardReconciliationPanel: () => <p>Painel da conciliação de cartões</p> }));

const router = readFileSync("src/app/router.tsx", "utf8");

describe("junção F5 onda 8: Configurações › Agenda (E6)", () => {
  it("entrada no menu de Configurações, grupo Operação, com calendar.view e o ícone CalendarClock", () => {
    expect(AGENDA_SETTINGS_PATH).toBe("/dashboard/configuracoes/agenda");
    // A navegação de Configurações tem a própria constante (os roteiros de scripts/ leem o arquivo no Node): o mesmo valor da E6.
    expect(SETTINGS_AGENDA_PATH).toBe(AGENDA_SETTINGS_PATH);
    const agenda = SETTINGS_PAGE_LINKS.find((link) => link.id === "agenda");
    expect(agenda).toMatchObject({ id: "agenda", label: "Agenda", to: AGENDA_SETTINGS_PATH, group: "Operação", access: { resource: "calendar", action: "view" } });
    expect(agenda?.icon).toBe(CalendarClock);
    const ids = (can: (resource: string) => boolean) => visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("agenda");
    expect(ids((resource) => resource !== "calendar")).not.toContain("agenda");
  });

  it("rota protegida por calendar.view com a página AgendaSettingsPage", () => {
    expect(router).toMatch(/const AgendaSettingsPage = lazyNamed\(\(\) => import\("@\/pages\/settings\/AgendaSettingsPage"\), "AgendaSettingsPage"\);/u);
    expect(router).toMatch(/protectedRoute\("dashboard\/configuracoes\/agenda", <AgendaSettingsPage \/>, \{ access: \{ resource: "calendar", action: "view" \} \}\)/u);
  });

  it("o inventário de rotas da auditoria conhece a rota nova (estática, auditável)", () => {
    expect(deriveRouterRouteInventory(router)).toContainEqual(expect.objectContaining({
      path: AGENDA_SETTINGS_PATH, scope: "authenticated", auditable: true,
    }));
  });
});

function renderTopbar() {
  return render(<MemoryRouter><Topbar /></MemoryRouter>);
}

async function clickSair() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Conta de Dona/u }));
  await user.click(await screen.findByRole("menuitem", { name: "Sair" }));
}

describe("junção F5 onda 8: 'Sair' do topo limpa o PDV do aparelho (D7, ADR-0008 §2.7)", () => {
  const AVISO = "Há 2 vendas sem enviar neste aparelho; elas ficam aqui até alguém da empresa entrar e enviar.";

  beforeEach(() => {
    mocks.calls.length = 0;
    mocks.access.options = {};
    for (const fn of [mocks.logout, mocks.signOut, ...Object.values(mocks.toast)]) fn.mockReset();
    mocks.signOut.mockImplementation(async () => { mocks.calls.push("signOut"); });
  });

  it("apaga o catálogo/turno ANTES de encerrar a sessão e avisa as vendas que ficaram na fila", async () => {
    mocks.logout.mockImplementation(async () => { mocks.calls.push("pdv"); return { unsent: 2, warning: AVISO }; });
    renderTopbar();
    await clickSair();
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith(AVISO));
    expect(mocks.calls).toEqual(["pdv", "signOut"]);
    expect(mocks.toast.success).toHaveBeenCalledWith("Sessão encerrada");
  });

  it("sem venda na fila não há aviso", async () => {
    mocks.logout.mockImplementation(async () => { mocks.calls.push("pdv"); return { unsent: 0, warning: null }; });
    renderTopbar();
    await clickSair();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Sessão encerrada"));
    expect(mocks.calls).toEqual(["pdv", "signOut"]);
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("se a limpeza do aparelho falhar, a pessoa sai do mesmo jeito", async () => {
    mocks.logout.mockImplementation(async () => { mocks.calls.push("pdv"); throw new Error("IndexedDB indisponível"); });
    renderTopbar();
    await clickSair();
    await waitFor(() => expect(mocks.signOut).toHaveBeenCalledTimes(1));
    expect(mocks.calls).toEqual(["pdv", "signOut"]);
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });
});

describe("junção F5 onda 8: conciliação de cartões em Financeiro › Conciliação (D7, DEC-63)", () => {
  beforeEach(() => { mocks.access.options = {}; });

  it("a página mostra a seção 'Conciliação de cartões' com o painel, depois da conciliação bancária", () => {
    render(<MemoryRouter><ReconciliationPage /></MemoryRouter>);
    const section = screen.getByRole("region", { name: "Conciliação de cartões" });
    expect(within(section).getByRole("heading", { level: 2, name: "Conciliação de cartões" })).toBeInTheDocument();
    expect(within(section).getByText("Painel da conciliação de cartões")).toBeInTheDocument();
    const banco = screen.getByText("Área da conciliação bancária");
    expect(banco.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("sem acesso à conciliação, nem a bancária nem a de cartões aparecem", () => {
    mocks.access.options = { deny: ["reconciliation"] } as FakeAccessOptions;
    render(<MemoryRouter><ReconciliationPage /></MemoryRouter>);
    expect(screen.queryByText("Painel da conciliação de cartões")).not.toBeInTheDocument();
    expect(screen.queryByText("Área da conciliação bancária")).not.toBeInTheDocument();
  });
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="endereco">{location.search}</output>;
}

describe("junção F5 onda 8: reposição do estoque (F3) abre o pedido de compra preenchido (F1)", () => {
  const mockedApi = fakeApi(api);
  let server: FakePurchases;

  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    // A farinha é estocada em KG: a linha do pedido vem na unidade de ESTOQUE, com fator 1 (o link não traz fator de compra).
    const original = mockedApi.get.getMockImplementation()!;
    mockedApi.get.mockImplementation(async (path: string, ...rest: unknown[]) => {
      const response = await original(path, ...rest);
      if (path !== "/api/catalog/items") return response;
      const body = response as { success: true; data: { items: Array<{ id: string; unit: string }> } };
      return { ...body, data: { ...body.data, items: body.data.items.map((item) => (item.id === PRODUTO_FARINHA ? { ...item, unit: "KG" } : item)) } };
    });
    mocks.access.options = {};
    setViewport(1280);
  });

  it("o link leva os itens e o depósito; o pedido novo abre com eles, na unidade de estoque e fator 1", async () => {
    const to = purchaseOrderLink([{ productId: PRODUTO_FARINHA, qtyMilli: 12_500 }, { productId: PRODUTO_ACUCAR, qtyMilli: 3_000 }], DEPOSITO);
    expect(to).toBe(`/dashboard/compras?novo=1&itens=${PRODUTO_FARINHA}%7E12500%2C${PRODUTO_ACUCAR}%7E3000&deposito=${DEPOSITO}`);
    renderPurchases(<><PurchasesPage /><LocationProbe /></>, to);

    const panel = await screen.findByRole("dialog", { name: "Novo pedido" });
    const valuesOf = (role: "combobox" | "textbox", name: string | RegExp) =>
      (within(panel).getAllByRole(role, { name }) as Array<HTMLSelectElement | HTMLInputElement>).map((field) => field.value);
    // Produtos, unidades e depósitos chegam do servidor: espera tudo carregado antes de conferir.
    await waitFor(() => {
      expect(valuesOf("combobox", "Produto")).toEqual([PRODUTO_FARINHA, PRODUTO_ACUCAR]);
      expect(valuesOf("textbox", "Unidade de compra")).toEqual(["KG", "UN"]);
      expect(valuesOf("combobox", "Depósito que vai receber")).toEqual([DEPOSITO]);
    });
    expect(valuesOf("textbox", "Quantidade")).toEqual(["12,5", "3"]);
    expect(valuesOf("textbox", /^Fator/u)).toEqual(["1", "1"]);
    expect(within(panel).getByText(/unidade de estoque/u)).toBeInTheDocument();
  });

  it("fechar o pedido tira itens e depósito do endereço (não reabre preenchido)", async () => {
    const user = userEvent.setup();
    renderPurchases(<><PurchasesPage /><LocationProbe /></>, purchaseOrderLink([{ productId: PRODUTO_ACUCAR, qtyMilli: 1_000 }], DEPOSITO));
    const panel = await screen.findByRole("dialog", { name: "Novo pedido" });
    await user.click(within(panel).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Novo pedido" })).not.toBeInTheDocument());
    const search = new URLSearchParams(screen.getByTestId("endereco").textContent ?? "");
    expect(search.has("itens")).toBe(false);
    expect(search.has("deposito")).toBe(false);
    expect(search.has("novo")).toBe(false);
  });

  it("par sem produto ou com quantidade inválida é descartado; sem item válido o pedido abre vazio", async () => {
    renderPurchases(<PurchasesPage />, `/dashboard/compras?novo=1&itens=~100,${PRODUTO_ACUCAR}~0,${PRODUTO_FARINHA}~1.5,${PRODUTO_FARINHA}~abc`);
    const panel = await screen.findByRole("dialog", { name: "Novo pedido" });
    const products = within(panel).getAllByRole("combobox", { name: "Produto" }) as HTMLSelectElement[];
    expect(products).toHaveLength(1);
    expect(products[0].value).toBe("");
    expect(within(panel).queryByText(/unidade de estoque/u)).not.toBeInTheDocument();
  });
});
