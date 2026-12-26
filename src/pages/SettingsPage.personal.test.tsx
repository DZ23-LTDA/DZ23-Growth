import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { EffectiveAccess } from "../../backend/shared/src/access-control";
import { canAccess } from "@/features/access/useAccess";

import { ProfileApiClient } from "@/services/profile.service";
import { useAuthStore } from "@/stores/authStore";
import type { User } from "@/types/auth";

import { SettingsPage } from "./SettingsPage";

/*
 * F1-FIX4 item 3: as seções PESSOAIS de Configurações (Minha conta, Preferências, notificações deste
 * dispositivo, Segurança com 2FA e sessões, App instalável) abrem para todo membro autenticado. As
 * seções da EMPRESA (dados da empresa, equipe, canais, cobrança, LGPD, chaves e avisos para outros
 * sistemas) continuam exigindo settings.view. O servidor já decide por usuário nas ações pessoais.
 */

const { accessState, statusMock, setupMock, confirmMock, disableMock } = vi.hoisted(() => ({
  accessState: { access: null as EffectiveAccess | null },
  statusMock: vi.fn(),
  setupMock: vi.fn(),
  confirmMock: vi.fn(),
  disableMock: vi.fn(),
}));

vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, USE_REST_API: true, runtime: { ...original.runtime, USE_REST_API: true } };
});
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return {
    ...original,
    useAccess: () => ({
      access: accessState.access,
      status: accessState.access ? "ready" : "loading",
      can: (resource: Parameters<typeof canAccess>[1], action?: Parameters<typeof canAccess>[2]) => canAccess(accessState.access, resource, action),
    }),
  };
});
vi.mock("@/services/auth/totp-api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/auth/totp-api-client")>()),
  TotpApiClient: { status: statusMock, setup: setupMock, confirm: confirmMock, disable: disableMock },
}));
vi.mock("@/services/profile.service", () => ({
  ProfileApiClient: {
    get: vi.fn().mockResolvedValue({ name: "Vera Vendedora", email: "vera@empresa.com.br", phone: "", language: "pt-BR", timezone: "America/Sao_Paulo" }),
    update: vi.fn(),
  },
}));
// Cartões que falam com o servidor por conta própria: aqui só importa se aparecem ou não.
vi.mock("@/components/settings/PasskeysSection", () => ({ PasskeysSection: () => <p>cartão de passkeys</p> }));
vi.mock("@/components/settings/SessionsSection", () => ({ SessionsSection: () => <p>cartão de sessões</p> }));
vi.mock("@/components/settings/SecurityActivitySection", () => ({ SecurityActivitySection: () => <p>cartão de atividade</p> }));
vi.mock("@/components/settings/PushSection", () => ({ PushSection: () => <p>cartão de alertas do dispositivo</p> }));
vi.mock("@/components/settings/WebhooksSection", () => ({ WebhooksSection: () => <p>cartão de webhooks</p> }));
vi.mock("@/components/settings/BillingSection", () => ({ BillingSection: () => <p>cartão de cobrança</p> }));
vi.mock("@/components/settings/ApiKeysSection", () => ({ ApiKeysSection: () => <p>cartão de chaves</p> }));
vi.mock("@/components/settings/PrivacySection", () => ({ PrivacySection: () => <p>cartão de LGPD</p> }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), message: vi.fn() }) }));

const vendedor: EffectiveAccess = {
  profileId: "p-vendedor",
  profileName: "Vendedor",
  isOwner: false,
  grants: [
    { resource: "customers", actions: ["view", "create", "edit"], ownOnly: false },
    { resource: "sales", actions: ["view", "create", "edit"], ownOnly: true },
  ],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

const dono: EffectiveAccess = {
  profileId: "p-dono",
  profileName: "Dono",
  isOwner: true,
  grants: [],
  scopes: { bankAccountIds: "all", costCenterIds: "all" },
};

const otpauthUrl = "otpauth://totp/DZ23:vera%40empresa.com.br?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=DZ23&algorithm=SHA1&digits=6&period=30";
const recoveryCodes = Array.from({ length: 10 }, (_, index) => `abcd${index}-efgh${index}`);

function renderSettings(search = "") {
  // F1-B7: o perfil de "Minha conta" vem por uma consulta do React Query.
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/dashboard/configuracoes${search}`]}>
        <SettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function desktopNav() {
  return screen.getByRole("navigation");
}

const signedInUser: User = { id: "u-vera", name: "Vera", email: "vera@empresa.com.br", role: "sales", permissions: [] };

const COMPANY_LABELS = [
  "Dados da empresa", "Equipe", "Atendimento", "WhatsApp", "Plano e cobrança",
  "Privacidade e LGPD", "Chaves de integração", "Integrador", "API para desenvolvedores",
];

beforeEach(() => {
  for (const mock of [statusMock, setupMock, confirmMock, disableMock]) mock.mockReset();
  statusMock.mockResolvedValue({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
  useAuthStore.setState({ user: signedInUser });
});

afterEach(() => {
  cleanup();
  accessState.access = null;
});

describe("Minha conta: leitura do perfil", () => {
  it("espera a pessoa da sessão e pede o perfil uma vez só", async () => {
    accessState.access = vendedor;
    const get = vi.mocked(ProfileApiClient.get);
    get.mockClear();
    useAuthStore.setState({ user: null });
    renderSettings();
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    expect(get).not.toHaveBeenCalled();
    act(() => { useAuthStore.setState({ user: signedInUser }); });
    await waitFor(() => expect(screen.getByDisplayValue("Vera Vendedora")).toBeInTheDocument());
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("F1-FIX4 item 3: Configurações pessoais para todo membro", () => {
  it("vendedor abre Minha conta e liga o 2FA em Segurança", async () => {
    accessState.access = vendedor;
    setupMock.mockResolvedValue({ otpauthUrl });
    confirmMock.mockResolvedValue({ recoveryCodes });
    const actor = userEvent.setup();
    renderSettings();

    expect(screen.getByRole("heading", { name: "Minha conta" })).toBeInTheDocument();
    expect(screen.queryByText("Sem permissão para ver esta tela")).not.toBeInTheDocument();

    await actor.click(within(desktopNav()).getByRole("button", { name: "Segurança" }));
    await actor.click(await screen.findByRole("button", { name: "Ligar verificação em duas etapas" }));
    await actor.type(await screen.findByLabelText("Senha atual"), "minha-senha-atual");
    await actor.click(screen.getByRole("button", { name: "Continuar" }));
    await waitFor(() => expect(setupMock).toHaveBeenCalledWith("minha-senha-atual"));
    await actor.type(await screen.findByLabelText("Código do aplicativo"), "287082");
    await actor.click(screen.getByRole("button", { name: "Confirmar e ligar" }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith("287082"));
    expect(await screen.findByRole("list", { name: "Códigos de recuperação" })).toBeInTheDocument();
    expect(screen.getByText("cartão de sessões")).toBeInTheDocument();
  });

  it("vendedor vê só as seções pessoais no menu de Configurações", () => {
    accessState.access = vendedor;
    renderSettings();
    const nav = desktopNav();
    for (const label of ["Minha conta", "Preferências", "Notificações", "Segurança", "App instalável (PWA)", "Primeiros passos"]) {
      expect(within(nav).getByRole("button", { name: label }), label).toBeInTheDocument();
    }
    for (const label of COMPANY_LABELS) {
      expect(within(nav).queryByRole("button", { name: label }), label).not.toBeInTheDocument();
      expect(within(nav).queryByRole("link", { name: label }), label).not.toBeInTheDocument();
    }
    const mobileOptions = screen.queryAllByRole("link").map((link) => link.textContent);
    expect(mobileOptions).not.toContain("Integrações");
  });

  it("vendedor NÃO abre uma seção da empresa pelo endereço: vê 'sem permissão' e nada da empresa", () => {
    accessState.access = vendedor;
    for (const section of ["empresa", "equipe", "billing", "api-keys", "privacidade", "whatsapp", "atendimento"]) {
      renderSettings(`?section=${section}`);
      expect(screen.getByText("Sem permissão para ver esta tela"), section).toBeInTheDocument();
      expect(screen.queryByText("cartão de cobrança")).not.toBeInTheDocument();
      expect(screen.queryByText("cartão de chaves")).not.toBeInTheDocument();
      expect(screen.queryByText("cartão de LGPD")).not.toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Dados da empresa" })).not.toBeInTheDocument();
      cleanup();
    }
  });

  it("notificações: o vendedor vê os alertas do próprio dispositivo, mas não os avisos da empresa (webhooks)", () => {
    accessState.access = vendedor;
    renderSettings("?section=notificacoes");
    expect(screen.getByText("cartão de alertas do dispositivo")).toBeInTheDocument();
    expect(screen.queryByText("cartão de webhooks")).not.toBeInTheDocument();
  });

  it("o dono continua vendo e abrindo as seções da empresa", () => {
    accessState.access = dono;
    renderSettings("?section=billing");
    expect(screen.getByText("cartão de cobrança")).toBeInTheDocument();
    const nav = desktopNav();
    for (const label of ["Dados da empresa", "Equipe", "Plano e cobrança", "Chaves de integração"]) {
      expect(within(nav).getByRole("button", { name: label }), label).toBeInTheDocument();
    }
    cleanup();
    renderSettings("?section=notificacoes");
    expect(screen.getByText("cartão de webhooks")).toBeInTheDocument();
  });

  it("acesso ainda chegando: seção da empresa não aparece (falha fechada), a pessoal sim", () => {
    accessState.access = null;
    renderSettings("?section=billing");
    expect(screen.queryByText("cartão de cobrança")).not.toBeInTheDocument();
    cleanup();
    renderSettings();
    expect(screen.getByRole("heading", { name: "Minha conta" })).toBeInTheDocument();
  });
});

describe("F1-FIX7 item 4: seletor de página inicial fala a língua do menu", () => {
  it("a opção da página inicial do app se chama Início, não Dashboard", () => {
    accessState.access = vendedor;
    renderSettings("?section=preferencias");
    const field = screen.getByText("Página inicial").closest("label")!;
    const trigger = within(field).getByRole("combobox");
    expect(trigger).toHaveTextContent("Início");
    expect(screen.queryByText("Dashboard")).not.toBeInTheDocument();
  });
});
