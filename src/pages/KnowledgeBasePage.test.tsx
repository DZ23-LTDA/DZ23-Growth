import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CompanySettingsApiClient } from "@/services/company-settings.service";
import { useInboxStore } from "@/stores/inboxStore";

import { KnowledgeBasePage } from "./KnowledgeBasePage";

const article = {
  id: "11111111-1111-4111-8111-111111111111",
  createdAt: "2026-08-13T00:00:00.000Z",
  title: "Artigo persistente",
  category: "Suporte",
  tags: ["ajuda"],
  modules: ["sofia"],
  content: "Resposta persistida para o Inbox.",
  status: "Publicado" as const,
};

vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "company-1" } } }) }));
vi.mock("@/services/hooks/useEntityCrud", () => ({
  useEntityCrud: () => ({ items: [article], create: vi.fn(), update: vi.fn(), remove: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/services/company-settings.service", () => ({
  CompanySettingsApiClient: { get: vi.fn(), update: vi.fn() },
}));

describe("KnowledgeBasePage", () => {
  beforeEach(() => {
    useInboxStore.setState({ macros: [{ id: "m1", title: "Saudação", body: "Olá" }] });
    vi.mocked(CompanySettingsApiClient.get).mockResolvedValue({ tenantId: "tenant-1", companyId: "company-1", serviceSettings: { timezone: "America/Sao_Paulo", macros: [{ id: "m1", title: "Saudação", body: "Olá" }] } });
    vi.mocked(CompanySettingsApiClient.update).mockResolvedValue({ tenantId: "tenant-1", companyId: "company-1" });
  });

  it("persists a knowledge article as an idempotent Inbox macro", async () => {
    render(<KnowledgeBasePage />);
    await userEvent.click(screen.getAllByRole("button", { name: "Usar no Inbox" })[0]!);

    await waitFor(() => expect(CompanySettingsApiClient.update).toHaveBeenCalledWith("company-1", {
      serviceSettings: {
        timezone: "America/Sao_Paulo",
        macros: [
          { id: "m1", title: "Saudação", body: "Olá" },
          { id: `knowledge:${article.id}`, title: article.title, body: article.content },
        ],
      },
    }));
    expect(useInboxStore.getState().macros).toHaveLength(2);
  });

  // F0-B7 (DEC-44): ao regravar as configurações de atendimento, os canais removidos que vieram
  // de uma configuração antiga do servidor não voltam para a API.
  it("F0-B7: regrava serviceSettings sem os canais removidos", async () => {
    const removido = "canal_removido_x"; // F0-E1: nome sintético, nenhum canal real
    vi.mocked(CompanySettingsApiClient.get).mockResolvedValue({
      tenantId: "tenant-1",
      companyId: "company-1",
      serviceSettings: {
        macros: [],
        channels: [{ channel: "WhatsApp", enabled: true, sectorId: null }, { channel: removido, enabled: true, sectorId: null }],
        sectors: [{ id: "s1", name: "Vendas", memberIds: [], channels: ["Chat", removido] }],
      },
    } as never);
    render(<KnowledgeBasePage />);
    await userEvent.click(screen.getAllByRole("button", { name: "Usar no Inbox" })[0]!);

    await waitFor(() => expect(CompanySettingsApiClient.update).toHaveBeenCalled());
    const sent = vi.mocked(CompanySettingsApiClient.update).mock.calls.at(-1)?.[1] as { serviceSettings: Record<string, unknown> };
    expect(sent.serviceSettings.channels).toEqual([{ channel: "WhatsApp", enabled: true, sectorId: null }]);
    expect(sent.serviceSettings.sectors).toEqual([{ id: "s1", name: "Vendas", memberIds: [], channels: ["Chat"] }]);
  });
});
