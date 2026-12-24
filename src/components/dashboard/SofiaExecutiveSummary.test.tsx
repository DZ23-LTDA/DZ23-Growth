import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { SofiaExecutiveSummary } from "./SofiaExecutiveSummary";

import type { DashboardInsightDto } from "@/services/dashboard.service";

function renderCard(props: Partial<Parameters<typeof SofiaExecutiveSummary>[0]> = {}) {
  return render(
    <MemoryRouter>
      <SofiaExecutiveSummary
        insight={undefined}
        loading={false}
        error={false}
        onRetry={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );
}

describe("SofiaExecutiveSummary", () => {
  it("shows the grounded summary, its risks and only the offered actions", () => {
    renderCard({ insight: insight() });

    expect(screen.getByText("Uma oportunidade aberta no período.")).toBeInTheDocument();
    expect(screen.getByText("1 oportunidade de R$ 1.250,00.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Pontos de atenção" })).toBeInTheDocument();
    expect(screen.getByText("O financeiro está indisponível para o seu perfil.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver oportunidades" })).toHaveAttribute("href", "/dashboard/oportunidades");
  });

  it("says the summary was discarded rather than showing an ungrounded number", () => {
    renderCard({ insight: insight({ status: "unavailable", reasonCode: "SOFIA_OUTPUT_UNGROUNDED", headline: null }) });

    expect(screen.getByText(/não está no painel/i)).toBeInTheDocument();
    expect(screen.queryByText(/1\.250/)).not.toBeInTheDocument();
  });

  it("states that Sofia is offline without touching the dashboard numbers", () => {
    renderCard({ insight: insight({ status: "unavailable", reasonCode: "SOFIA_LLM_UNAVAILABLE", headline: null }) });

    expect(screen.getByText(/A Sofia está fora do ar/i)).toBeInTheDocument();
  });

  it("explains an empty period instead of implying there is nothing happening", () => {
    renderCard({ insight: insight({ status: "unavailable", reasonCode: "DASHBOARD_DATA_UNAVAILABLE", headline: null }) });

    expect(screen.getByText(/não há dados autorizados no período/i)).toBeInTheDocument();
  });

  it("announces the loading state to assistive technology", () => {
    renderCard({ loading: true });

    expect(screen.getByRole("status", { name: "Carregando o resumo da Sofia" })).toBeInTheDocument();
  });

  it("offers a retry when the request itself failed", async () => {
    const onRetry = vi.fn();
    renderCard({ error: true, onRetry });

    const button = screen.getByRole("button", { name: "Tentar novamente" });
    button.click();

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("says why when the hourly limit of analyses is over", () => {
    renderCard({ error: true, limitMessage: "A empresa já pediu 60 análises do painel nesta hora, que é o limite. Tente de novo em 12 minutos." });

    expect(screen.getByRole("alert")).toHaveTextContent("Tente de novo em 12 minutos.");
    expect(screen.queryByText(/Não foi possível falar com a Sofia/i)).not.toBeInTheDocument();
  });

  it("keeps the link to the full Sofia experience in every state", () => {
    renderCard({ insight: insight({ status: "unavailable", reasonCode: "SOFIA_LLM_UNAVAILABLE", headline: null }) });

    expect(screen.getByRole("link", { name: /Abrir Sofia/i })).toHaveAttribute("href", "/dashboard/sofia");
  });
});

function insight(overrides: Partial<DashboardInsightDto> = {}): DashboardInsightDto {
  return {
    contractVersion: "2026-08-22",
    status: "available",
    headline: "Uma oportunidade aberta no período.",
    highlights: ["1 oportunidade de R$ 1.250,00."],
    risks: ["O financeiro está indisponível para o seu perfil."],
    suggestedActions: [{ label: "Ver oportunidades", href: "/dashboard/oportunidades" }],
    basedOn: {
      metrics: ["open_deals"],
      unavailableDatasets: ["finance"],
      period: { from: "2026-07-23T05:00:00.000Z", to: "2026-08-22T05:00:00.000Z", timezone: "America/Sao_Paulo" },
      summaryGeneratedAt: "2026-08-22T04:59:00.000Z",
    },
    provider: "ollama",
    model: "gpt-oss:20b",
    generatedAt: "2026-08-22T05:00:00.000Z",
    ...overrides,
  };
}

describe("SofiaExecutiveSummary while waiting", () => {
  it("tells the owner what the wait is for instead of showing grey bars forever", async () => {
    vi.useFakeTimers();
    try {
      renderCard({ loading: true });
      expect(screen.queryByText(/lendo os números do painel/i)).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
      expect(screen.getByText(/lendo os números do painel/i)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
