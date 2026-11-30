import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import { IntegrationsIndexPage } from "@/pages/settings/IntegrationsIndexPage";

const connectionQuery = vi.hoisted(() => ({
  data: [{ providerId: "deepseek", status: "connected" }] as Array<{ providerId: string; status: string }> | undefined,
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
}));
const oauthQuery = vi.hoisted(() => ({
  data: [{ providerId: "google_workspace", status: "connected" }] as Array<{ providerId: string; status: string }> | undefined,
  isError: false,
  isLoading: false,
  refetch: vi.fn(),
}));

vi.mock("@/components/integrations/IntegrationCard", () => ({
  IntegrationCard: ({ provider }: { provider: { id: string; name: string } }) => (
    <article data-testid={`integration-${provider.id}`}>{provider.name}</article>
  ),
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

describe("IntegrationsIndexPage", () => {
  beforeEach(() => {
    connectionQuery.data = [{ providerId: "deepseek", status: "connected" }];
    connectionQuery.isError = false;
    connectionQuery.isLoading = false;
    connectionQuery.refetch.mockReset();
    oauthQuery.data = [{ providerId: "google_workspace", status: "connected" }];
    oauthQuery.isError = false;
    oauthQuery.isLoading = false;
    oauthQuery.refetch.mockReset();
  });

  it("separa conectores utilizáveis e gerenciados, sem catálogo futuro na v1", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><IntegrationsIndexPage /></MemoryRouter>);

    expect(screen.getByText(/disponíveis agora · 2 gerenciadas · 0 em breve/i)).toBeInTheDocument();
    expect(screen.getByTestId("integration-deepseek")).toBeInTheDocument();
    expect(screen.getByTestId("integration-evolution")).toBeInTheDocument();
    expect(screen.getByTestId("integration-meta_whatsapp")).toBeInTheDocument();
    for (const retired of ["traccar", "kiwify", "hotmart", "notazz", "imei_info", "gmail", "google_calendar"]) {
      expect(screen.queryByTestId(`integration-${retired}`)).not.toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: /Disponíveis agora \d+/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /Todas \d+/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /conectadas 2/i }));
    expect(screen.getByTestId("integration-deepseek")).toBeInTheDocument();
    expect(screen.getByTestId("integration-google_workspace")).toBeInTheDocument();
    expect(screen.queryByTestId("integration-resend")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /gerenciadas 2/i }));
    expect(screen.getByTestId("integration-stripe")).toBeInTheDocument();
    expect(screen.getByTestId("integration-meta_whatsapp")).toBeInTheDocument();
    expect(screen.queryByTestId("integration-deepseek")).not.toBeInTheDocument();
  });

  it("não transforma falha de consulta em integrações desconectadas", async () => {
    const user = userEvent.setup();
    connectionQuery.data = undefined;
    connectionQuery.isError = true;
    oauthQuery.data = undefined;
    oauthQuery.isError = true;

    render(<MemoryRouter><IntegrationsIndexPage /></MemoryRouter>);

    expect(screen.getByText("Não foi possível confirmar todas as conexões")).toBeInTheDocument();
    expect(screen.getByText(/Nenhuma integração foi considerada desconectada sem resposta do servidor/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /tentar novamente/i }));
    expect(connectionQuery.refetch).toHaveBeenCalledTimes(1);
    expect(oauthQuery.refetch).toHaveBeenCalledTimes(1);
  });
});
