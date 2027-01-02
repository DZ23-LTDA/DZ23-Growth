import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { fakeAccess } from "@/test/access";

import { Topbar } from "./Topbar";

// Os dois blocos que E2 (seletor de empresa) e G2 (busca/paleta) vão trocar ficam em arquivos
// próprios; o Topbar só os posiciona. Aqui eles viram marcadores para provar esse contrato.
vi.mock("@/components/layout/CompanySwitcher", () => ({
  CompanySwitcher: () => <button type="button">Seletor de empresa</button>,
}));
vi.mock("@/components/layout/TopbarSearch", () => ({
  TopbarSearch: () => <input aria-label="Busca do topo" />,
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "u1", name: "Dona A", email: "dona@a.test", role: "admin", permissions: [] },
    signOut: vi.fn(),
  }),
}));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => fakeAccess(),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: { company: { id: "empresa-a", name: "Empresa A", plan: "growth" }, membership: { role: "owner" } },
    tenants: [
      { company: { id: "empresa-a", name: "Empresa A", plan: "growth" }, membership: { role: "owner" } },
      { company: { id: "empresa-b", name: "Empresa B", plan: "growth" }, membership: { role: "owner" } },
    ],
    switchTenant: vi.fn(),
  }),
}));

// F4-J1: com a fase em F4 o sino lê os avisos fiscais; aqui o servidor não tem nenhum (o sino em si tem teste próprio).
vi.mock("@/features/fiscal/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/fiscal/hooks")>()),
  useFiscalAlerts: () => ({ alerts: [], loading: false, failed: [], refetch: vi.fn() }),
}));
// F5-J1: com a fase em F5 o sino também lê os avisos de estoque, compras e caixa; aqui o servidor não tem nenhum (o sino em si tem teste próprio).
vi.mock("@/features/home/useOperationsAlerts", () => ({
  useOperationsAlerts: () => ({ alerts: [], loading: false, failed: [], refetch: vi.fn() }),
}));
// O sino também lê o aviso de perfil com área fechada; aqui não há nenhum (tem teste próprio).
vi.mock("@/features/access/useClosedAreaAlerts", () => ({
  useClosedAreaAlerts: () => ({ alerts: [], loading: false, failed: [], refetch: vi.fn() }),
}));
// F6-F3: o sino também lê o aviso de envio agendado suspenso (só a partir da F6); aqui não há nenhum (o sino em si tem teste próprio).
vi.mock("@/features/reports/useReconciliationAlerts", () => ({
  useReconciliationAlerts: () => ({ alerts: [], loading: false, failed: [], refetch: vi.fn() }),
}));
vi.mock("@/features/charges/useStoppedNoticeAlerts", () => ({
  useStoppedNoticeAlerts: () => ({ alerts: [], loading: false, failed: [], refetch: vi.fn() }),
}));
vi.mock("@/features/reports/useScheduleAlerts", () => ({
  useScheduleAlerts: () => ({ alerts: [], loading: false, failed: [], refetch: vi.fn() }),
}));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES.nao_definido };
});

function renderTopbar() {
  return render(
    <MemoryRouter>
      <Topbar />
    </MemoryRouter>,
  );
}

describe("Topbar (F1-B4)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cabeçalho na ordem: empresa, busca, Novo, notificações, usuário", () => {
    renderTopbar();
    const header = screen.getByRole("banner");
    const ordem = [
      within(header).getByRole("button", { name: "Seletor de empresa" }),
      within(header).getByRole("textbox", { name: "Busca do topo" }),
      within(header).getByRole("button", { name: "Novo" }),
      within(header).getByRole("button", { name: "Notificações" }),
      within(header).getByRole("button", { name: /Dona/u }),
    ];
    for (let i = 1; i < ordem.length; i += 1) {
      expect(ordem[i - 1].compareDocumentPosition(ordem[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("'Novo' abre o menu próprio de Novo registro (F1-G3), não a paleta", async () => {
    const user = userEvent.setup();
    const teclas: KeyboardEvent[] = [];
    const ouvir = (event: KeyboardEvent) => teclas.push(event);
    document.addEventListener("keydown", ouvir);
    renderTopbar();

    await user.click(screen.getByRole("button", { name: "Novo" }));
    document.removeEventListener("keydown", ouvir);

    const menu = await screen.findByRole("menu", { name: "Novo" });
    expect(within(menu).getByRole("menuitem", { name: /Novo cliente/u })).toBeInTheDocument();
    expect(teclas.some((event) => event.key === "k" && event.ctrlKey)).toBe(false);
  });

  it("notificações: o sino abre os avisos e leva às preferências de notificação (desde a F4 é um menu, não um link)", async () => {
    const user = userEvent.setup();
    renderTopbar();
    await user.click(screen.getByRole("button", { name: "Notificações" }));
    expect(await screen.findByRole("menuitem", { name: "Preferências de notificação" })).toHaveAttribute(
      "href",
      "/dashboard/configuracoes?section=notificacoes",
    );
  });

  it("F1-E2: trocar de empresa só pelo seletor — o menu do usuário não tem uma segunda lista", async () => {
    const user = userEvent.setup();
    renderTopbar();
    await user.click(screen.getByRole("button", { name: /Conta de Dona/u }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByText("Alternar empresa")).not.toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Sair" })).toBeInTheDocument();
  });

  it("não tem violações de acessibilidade (axe)", async () => {
    const { container } = renderTopbar();
    await expectNoAxeViolations(container);
  });
});
