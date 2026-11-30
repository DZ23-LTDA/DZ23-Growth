import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InboxSettingsDialog } from "./InboxSettingsDialog";
import { InboxApiClient } from "@/services/inbox-api-client";

vi.mock("@/services/inbox-api-client", () => ({
  InboxApiClient: {
    listQueues: vi.fn(),
    listTeams: vi.fn(),
    listLabels: vi.fn(),
    listMacros: vi.fn(),
    listAudit: vi.fn(),
    listMembers: vi.fn(),
    listHolidays: vi.fn(),
    createQueue: vi.fn(),
    createTeam: vi.fn(),
    createLabel: vi.fn(),
    createMacro: vi.fn(),
    createHoliday: vi.fn(),
    saveMember: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    replaceBusinessHours: vi.fn(),
  },
}));

describe("InboxSettingsDialog", () => {
  beforeEach(() => {
    vi.mocked(InboxApiClient.listQueues).mockResolvedValue([]);
    vi.mocked(InboxApiClient.listTeams).mockResolvedValue([]);
    vi.mocked(InboxApiClient.listLabels).mockResolvedValue([]);
    vi.mocked(InboxApiClient.listMacros).mockResolvedValue([]);
    vi.mocked(InboxApiClient.listAudit).mockResolvedValue([]);
    vi.mocked(InboxApiClient.listMembers).mockResolvedValue([]);
    vi.mocked(InboxApiClient.listHolidays).mockResolvedValue([]);
  });

  it("renders accessible empty states for every administrative resource", async () => {
    render(<InboxSettingsDialog />);
    fireEvent.click(screen.getByRole("button", { name: "Configurar atendimento" }));
    expect(await screen.findByRole("heading", { name: "Filas" })).toBeVisible();
    expect(screen.getAllByText("Nenhum cadastro.")).toHaveLength(6);
    expect(screen.getByLabelText("Nome ou título")).toBeVisible();
  });

  it("keeps successful sections visible when one request fails", async () => {
    vi.mocked(InboxApiClient.listQueues).mockResolvedValue([
      {
        id: "queue-1",
        name: "Suporte",
        routingMode: "manual",
        maxConcurrentPerAgent: 10,
        timezone: "UTC",
        active: true,
      },
    ]);
    vi.mocked(InboxApiClient.listMacros).mockRejectedValue(new Error("offline"));
    render(<InboxSettingsDialog />);
    fireEvent.click(screen.getByRole("button", { name: "Configurar atendimento" }));
    expect(await screen.findByText(/Suporte/)).toBeVisible();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 seção"));
  });
});
