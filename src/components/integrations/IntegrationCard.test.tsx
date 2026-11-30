import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { IntegrationCard } from "./IntegrationCard";
import type { IntegrationProvider } from "@/types/integrations";

const provider: IntegrationProvider = {
  id: "google_workspace",
  name: "Google Workspace",
  vendor: "Google",
  category: "productivity",
  authKinds: ["oauth"],
  primaryAuth: "oauth",
  shortDescription: "Sincronize agendas com o DZ23.",
  permissions: [],
  oauth: {
    scopes: ["calendar.events"],
    redirectPath: "/settings/integrations/oauth/callback",
  },
  logoInitials: "GW",
};

describe("IntegrationCard", () => {
  const renderCard = (cardProvider: IntegrationProvider, connectionLookupState?: "loading" | "ready" | "error") => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <IntegrationCard provider={cardProvider} connectionLookupState={connectionLookupState} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  it("advertises the OAuth connection backed by the secure backend", () => {
    renderCard(provider);

    expect(screen.getByText("Desconectado")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^conectar$/i })).toHaveAttribute(
      "href",
      "/dashboard/configuracoes/integracoes/google_workspace",
    );
    expect(screen.queryByRole("link", { name: /ver disponibilidade/i })).not.toBeInTheDocument();
  });

  it("opens the real management route for an operational provider", () => {
    renderCard({
            ...provider,
            id: "developer_surface",
            name: "Painel próprio",
            availability: "operational",
            managementPath: "/dashboard/desenvolvedores",
          });

    expect(screen.getByText("Operacional")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /abrir integração/i })).toHaveAttribute(
      "href",
      "/dashboard/desenvolvedores",
    );
  });

  it("keeps catalog-only providers non-navigable with an explicit reason", () => {
    renderCard({ ...provider, id: "future_provider", name: "Future Provider", availability: "catalog", oauth: undefined });

    expect(screen.getByText("Em preparação")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: /em breve/i });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", expect.stringMatching(/contrato backend/i));
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("treats a fictitious provider without backend registration as catalog-only", () => {
    renderCard({ ...provider, id: "provedor_ficticio_b6", name: "Provedor Fictício", availability: undefined, oauth: undefined });

    expect(screen.getByText("Em preparação")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /em breve/i })).toBeDisabled();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("keeps an explicit catalog override non-navigable even when the provider is registered", () => {
    renderCard({ ...provider, id: "deepseek", name: "DeepSeek", availability: "catalog", oauth: undefined });

    expect(screen.getByText("Em preparação")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /em breve/i })).toBeDisabled();
    expect(screen.queryByRole("link", { name: /conectar/i })).not.toBeInTheDocument();
  });

  it("distinguishes an unavailable status lookup from a disconnected account", () => {
    renderCard(provider, "error");

    expect(screen.getByText("Status indisponível")).toBeInTheDocument();
    expect(screen.queryByText("Desconectado")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /ver detalhes/i })).toBeInTheDocument();
  });
});
