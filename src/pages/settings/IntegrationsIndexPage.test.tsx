import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import { IntegrationsIndexPage } from "@/pages/settings/IntegrationsIndexPage";

type Row = Record<string, unknown> & { providerId: string; status: string };

const connectionQuery = vi.hoisted(() => ({
  data: [] as Row[] | undefined,
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
}));
const oauthQuery = vi.hoisted(() => ({
  data: [] as Row[] | undefined,
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
}));

vi.mock("@/components/integrations/IntegrationCard", () => ({
  IntegrationCard: ({ provider }: { provider: { id: string; name: string } }) => (
    <article data-testid={`integration-${provider.id}`}>{provider.name}</article>
  ),
}));

// F3-F1: a seção de saúde dos provedores tem o próprio teste (ProviderHealthSection.test.tsx).
vi.mock("@/features/integrations/ProviderHealthSection", () => ({
  ProviderHealthSection: () => <section aria-label="Financeiro e cobrança" data-testid="provider-health-section" />,
}));

vi.mock("@/services/integration-connections.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/integration-connections.service")>();
  return {
    ...actual,
    useIntegrationConnections: () => connectionQuery,
  };
});

vi.mock("@/services/integration-oauth.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/integration-oauth.service")>();
  return {
    ...actual,
    useOAuthConnections: () => oauthQuery,
  };
});

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

function renderPage() {
  return render(<MemoryRouter><IntegrationsIndexPage /></MemoryRouter>);
}

describe("IntegrationsIndexPage", () => {
  it("F3-F1: mostra a seção Financeiro e cobrança (cartão de saúde dos provedores)", () => {
    renderPage();
    expect(screen.getByTestId("provider-health-section")).toBeInTheDocument();
  });

  beforeEach(() => {
    connectionQuery.data = [];
    connectionQuery.isError = false;
    connectionQuery.isLoading = false;
    connectionQuery.refetch.mockReset();
    oauthQuery.data = [];
    oauthQuery.isError = false;
    oauthQuery.isLoading = false;
    oauthQuery.refetch.mockReset();
  });

  it("sem nenhuma conectada: título sem contagem e estado vazio com ação Conectar WhatsApp", () => {
    renderPage();

    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading.textContent).not.toMatch(/\d/);
    expect(screen.queryByText(/disponíveis agora ·/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+\s+integra/i)).not.toBeInTheDocument();

    const mine = screen.getByRole("region", { name: "Suas integrações" });
    expect(within(mine).getByText("Nenhuma integração conectada ainda")).toBeInTheDocument();
    expect(within(mine).getByRole("link", { name: "Conectar WhatsApp" })).toHaveAttribute(
      "href",
      "/dashboard/configuracoes/integracoes/evolution",
    );

    const catalog = screen.getByRole("region", { name: "Disponíveis para conectar" });
    expect(within(catalog).getByTestId("integration-deepseek")).toBeInTheDocument();
    expect(within(catalog).getByTestId("integration-evolution")).toBeInTheDocument();
    expect(within(catalog).getByTestId("integration-meta_whatsapp")).toBeInTheDocument();
    for (const retired of ["traccar", "kiwify", "hotmart", "notazz", "imei_info", "gmail", "google_calendar"]) {
      expect(screen.queryByTestId(`integration-${retired}`)).not.toBeInTheDocument();
    }
  });

  it("mostra primeiro as conectadas, com estado, último teste, escopo e quem conectou", () => {
    connectionQuery.data = [
      { providerId: "deepseek", status: "connected", lastTestedAt: hoursAgo(2) },
      { providerId: "resend", status: "error", lastTestedAt: hoursAgo(1), lastErrorCode: "INVALID_KEY" },
    ];
    oauthQuery.data = [
      { providerId: "google_workspace", status: "connected", updatedAt: hoursAgo(3), connectedAt: hoursAgo(30), grantedScopes: ["email"] },
    ];

    renderPage();

    const mine = screen.getByRole("region", { name: "Suas integrações" });
    const catalog = screen.getByRole("region", { name: "Disponíveis para conectar" });
    // Conectadas vêm antes do catálogo.
    expect(mine.compareDocumentPosition(catalog) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(mine).queryByText("Nenhuma integração conectada ainda")).not.toBeInTheDocument();

    const deepseek = within(mine).getByRole("article", { name: "DeepSeek" });
    expect(within(deepseek).getByText("Funcionando")).toBeInTheDocument();
    expect(within(deepseek).getByText("Último teste")).toBeInTheDocument();
    expect(within(deepseek).getByText(/· sucesso$/)).toBeInTheDocument();
    expect(within(deepseek).getByText("Escopo")).toBeInTheDocument();
    expect(within(deepseek).getByText("Esta empresa")).toBeInTheDocument();
    expect(within(deepseek).getByText("Quem conectou")).toBeInTheDocument();
    expect(within(deepseek).getByText("Sem registro")).toBeInTheDocument();

    const resend = within(mine).getByRole("article", { name: /Resend/ });
    expect(within(resend).getByText("Com erro")).toBeInTheDocument();
    expect(within(resend).getByText(/· falhou$/)).toBeInTheDocument();
    expect(within(resend).queryByText("Funcionando")).not.toBeInTheDocument();
    expect(within(resend).queryByText("Conectada")).not.toBeInTheDocument();

    expect(within(mine).getByRole("article", { name: /Google Workspace/ })).toBeInTheDocument();

    // Quem já está em uso sai do catálogo.
    expect(within(catalog).queryByTestId("integration-deepseek")).not.toBeInTheDocument();
    expect(within(catalog).queryByTestId("integration-resend")).not.toBeInTheDocument();
    expect(within(catalog).getByTestId("integration-evolution")).toBeInTheDocument();
  });

  it("nunca anuncia como funcionando sem teste recente nem como conectada antes da verificação", () => {
    connectionQuery.data = [
      { providerId: "deepseek", status: "connected", lastTestedAt: hoursAgo(72) },
      { providerId: "evolution", status: "pending_verification", lastTestedAt: hoursAgo(1) },
    ];

    renderPage();

    const mine = screen.getByRole("region", { name: "Suas integrações" });
    const deepseek = within(mine).getByRole("article", { name: "DeepSeek" });
    expect(within(deepseek).getByText("Conectada")).toBeInTheDocument();
    expect(within(deepseek).queryByText("Funcionando")).not.toBeInTheDocument();

    const evolution = within(mine).getByRole("article", { name: /WhatsApp \/ Evolution/ });
    expect(within(evolution).getByText("Em teste")).toBeInTheDocument();
    expect(within(evolution).queryByText("Conectada")).not.toBeInTheDocument();
    expect(within(evolution).getByText(/aguardando verificação/i)).toBeInTheDocument();
  });

  it("enquanto verifica, não mostra estado vazio", () => {
    connectionQuery.data = undefined;
    connectionQuery.isLoading = true;

    renderPage();

    const mine = screen.getByRole("region", { name: "Suas integrações" });
    expect(within(mine).getByText(/verificando conexões/i)).toBeInTheDocument();
    expect(within(mine).queryByText("Nenhuma integração conectada ainda")).not.toBeInTheDocument();
  });

  it("não transforma falha de consulta em integrações desconectadas", async () => {
    const user = userEvent.setup();
    connectionQuery.data = undefined;
    connectionQuery.isError = true;
    oauthQuery.data = undefined;
    oauthQuery.isError = true;

    renderPage();

    expect(screen.getByText("Não foi possível confirmar todas as conexões")).toBeInTheDocument();
    expect(screen.getByText(/Nenhuma integração foi considerada desconectada sem resposta do servidor/i)).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma integração conectada ainda")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /tentar novamente/i }));
    expect(connectionQuery.refetch).toHaveBeenCalledTimes(1);
    expect(oauthQuery.refetch).toHaveBeenCalledTimes(1);
  });

  it("a busca filtra o catálogo", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.type(screen.getByPlaceholderText("Buscar integração…"), "deep");
    const catalog = screen.getByRole("region", { name: "Disponíveis para conectar" });
    expect(within(catalog).getByTestId("integration-deepseek")).toBeInTheDocument();
    expect(within(catalog).queryByTestId("integration-evolution")).not.toBeInTheDocument();
  });
});
