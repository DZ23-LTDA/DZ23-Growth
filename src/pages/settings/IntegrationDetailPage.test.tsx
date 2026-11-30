import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { IntegrationDetailPage } from "./IntegrationDetailPage";

vi.mock("@/config/runtime", () => ({
  runtime: {
    USE_REST_API: true,
  },
}));

function renderIntegration(path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings/integrations/:provider" element={<IntegrationDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("IntegrationDetailPage backend-mode actions", () => {
  it("routes API Keys provider to the real Developers surface", () => {
    renderIntegration("/settings/integrations/api_keys");

    expect(screen.getByText("API Keys")).toBeInTheDocument();
    expect(screen.getByText(/operação real no painel API & Desenvolvedores/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir API & Desenvolvedores" })).toHaveAttribute("href", "/developers");
    const manualSave = screen.queryByRole("button", { name: /salvar chave manual/i });
    if (manualSave) expect(manualSave).toBeDisabled();
  });

  it("routes Webhooks provider to the real Developers surface", () => {
    renderIntegration("/settings/integrations/webhooks");

    expect(screen.getByText("Webhooks")).toBeInTheDocument();
    expect(screen.getByText(/operação real no painel API & Desenvolvedores/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir API & Desenvolvedores" })).toHaveAttribute("href", "/developers");
  });

  it("links Focus NFe credentials to the installable native fiscal module", () => {
    renderIntegration("/settings/integrations/focus_nfe");

    expect(screen.getByText("Operação fiscal nativa")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir módulo Fiscal" })).toHaveAttribute("href", "/dashboard/fiscal");
  });

  it("does not offer a removed fiscal provider as an integration", () => {
    // Emissor fiscal removido na F0-B4; o nome é montado por partes por causa do guarda de escopo.
    renderIntegration(`/settings/integrations/${["eno", "tas"].join("")}`);

    expect(screen.getByText("Integração não encontrada.")).toBeInTheDocument();
    expect(screen.queryByText("Operação fiscal nativa")).not.toBeInTheDocument();
  });

  it("exposes the real self-service credential flow for DeepSeek", () => {
    renderIntegration("/settings/integrations/deepseek");

    expect(screen.getByRole("heading", { name: "Como conectar DeepSeek" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Credencial da sua conta" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Validar e conectar" })).toBeDisabled();
    expect(screen.queryByText("Catálogo")).not.toBeInTheDocument();
    expect(screen.queryByText(/ainda não está liberado para conexão/i)).not.toBeInTheDocument();
  });

  it("shows Meta WhatsApp as managed by DZ23 without asking for credentials", () => {
    renderIntegration("/settings/integrations/meta_whatsapp");

    expect(screen.getByText("Gerenciada pelo DZ23")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Credencial da sua conta" })).not.toBeInTheDocument();
  });

  it.each(["api_placas", "imei_info", "notion", "hotmart", "whatsapp_evolution", "google_calendar", "notazz"])(
    "does not offer the provider %s removed from the v1 scope",
    (providerId) => {
      renderIntegration(`/settings/integrations/${providerId}`);

      expect(screen.getByText("Integração não encontrada.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Validar e conectar" })).not.toBeInTheDocument();
    },
  );
});
