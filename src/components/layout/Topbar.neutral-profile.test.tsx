import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fakeAccess } from "@/test/access";
import { useProfileStore } from "@/stores/profileStore";

import { Topbar } from "./Topbar";

/**
 * F02-FIX4 item 3: sem nome/e-mail da pessoa, o menu mostra algo neutro ("Sua conta"), nunca
 * o perfil de demonstração que vinha como padrão da store.
 */
const auth = vi.hoisted(() => ({
  user: null as null | { id: string; name: string; email: string; role: string; permissions: string[] },
}));

vi.mock("@/components/layout/CompanySwitcher", () => ({
  CompanySwitcher: () => <button type="button">Seletor de empresa</button>,
}));
vi.mock("@/components/layout/TopbarSearch", () => ({
  TopbarSearch: () => <input aria-label="Busca do topo" />,
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: auth.user, signOut: vi.fn() }),
}));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => fakeAccess(),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: { company: { id: "empresa-a", name: "Empresa A", plan: "growth" }, membership: { role: "owner" } },
    tenants: [{ company: { id: "empresa-a", name: "Empresa A", plan: "growth" }, membership: { role: "owner" } }],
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

const DEMO = /Ana Souza|ana\.souza@sofia\.os|Head of Growth|\+55 11 99999-0000/u;

describe("Topbar — perfil sem dados da pessoa (F02-FIX4 item 3)", () => {
  beforeEach(() => {
    localStorage.clear();
    useProfileStore.getState().reset();
  });

  it("a store de perfil não traz pessoa de demonstração como padrão", () => {
    const { name, email, phone, role } = useProfileStore.getState();
    expect(`${name} ${email} ${phone} ${role}`).not.toMatch(DEMO);
    expect(name).toBe("");
    expect(email).toBe("");
  });

  it("perfil de demonstração salvo por versões antigas é descartado", async () => {
    localStorage.setItem(
      "sofia_os_profile",
      JSON.stringify({
        state: {
          name: "Ana Souza",
          email: "ana.souza@sofia.os",
          phone: "+55 11 99999-0000",
          role: "Head of Growth",
          language: "pt-BR",
          timezone: "America/Sao_Paulo",
        },
        version: 0,
      }),
    );
    await useProfileStore.persist.rehydrate();
    const { name, email, phone, role } = useProfileStore.getState();
    expect(`${name} ${email} ${phone} ${role}`).not.toMatch(DEMO);
  });

  it("sem usuário com nome/e-mail, o menu mostra 'Sua conta' e nenhum dado fictício", async () => {
    auth.user = { id: "u1", name: "", email: "", role: "admin", permissions: [] };
    const user = userEvent.setup();
    renderTopbar();

    const trigger = screen.getByRole("button", { name: "Sua conta" });
    expect(document.body.textContent ?? "").not.toMatch(DEMO);

    await user.click(trigger);
    expect(await screen.findByText("Sua conta", { selector: "p" })).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(DEMO);
  });

  it("com o nome da pessoa, continua 'Conta de <nome>'", () => {
    auth.user = { id: "u1", name: "Dona A", email: "dona@a.test", role: "admin", permissions: [] };
    renderTopbar();
    expect(screen.getByRole("button", { name: "Conta de Dona A" })).toBeInTheDocument();
  });
});
