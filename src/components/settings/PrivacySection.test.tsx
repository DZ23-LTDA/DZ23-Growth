import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PrivacyApiClient } from "@/services/privacy-api-client";

import { PrivacySection } from "./PrivacySection";

vi.mock("@/services/privacy-api-client", () => ({ PrivacyApiClient: { retentionPolicy: vi.fn(), listErasureRequests: vi.fn(), exportPersonalData: vi.fn(), requestErasure: vi.fn(), cancelErasure: vi.fn() } }));

// FUSO-TELAS: a seção lê o fuso da empresa (consulta); o arranjo agora traz o provedor de consultas.
const renderSection = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PrivacySection /></QueryClientProvider>);

describe("PrivacySection", () => {
  beforeEach(() => {
    vi.mocked(PrivacyApiClient.retentionPolicy).mockResolvedValue({ version: "2026-07-27", reviewSlaDays: 15, categories: [{ category: "revoked_sessions", retentionDays: 90 }] });
    vi.mocked(PrivacyApiClient.listErasureRequests).mockResolvedValue([]);
    vi.mocked(PrivacyApiClient.requestErasure).mockReset();
  });

  it("shows the effective retention policy", async () => {
    renderSection();
    expect(await screen.findByText("Sessões revogadas")).toBeInTheDocument();
    expect(screen.getByText("90 dias")).toBeInTheDocument();
  });

  it("creates an auditable erasure request only after confirmation", async () => {
    const user = userEvent.setup();
    const created = { id: "a6d51587-2449-447f-9c51-cbb8e29172fa", status: "pending_review" as const, requestedAt: "2026-07-27T12:00:00.000Z", reviewDueAt: "2026-08-11T12:00:00.000Z" };
    vi.mocked(PrivacyApiClient.requestErasure).mockResolvedValue(created);
    renderSection();
    await user.click(screen.getByRole("button", { name: /solicitar exclusão/i }));
    expect(PrivacyApiClient.requestErasure).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /confirmar solicitação/i }));
    expect(await screen.findByText("Solicitação em revisão")).toBeInTheDocument();
    expect(PrivacyApiClient.requestErasure).toHaveBeenCalledWith("");
  });
});
