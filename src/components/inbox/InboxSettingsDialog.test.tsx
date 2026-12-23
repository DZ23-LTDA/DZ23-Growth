import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InboxSettingsDialog } from "./InboxSettingsDialog";
import { InboxApiClient } from "@/services/inbox-api-client";

const FULL = ["settings:edit", "inbox:view", "inbox:create", "inbox:edit", "inbox:delete"];
const accessState = vi.hoisted(() => ({ allowed: new Set<string>() }));

// PONTOS-W2: os nomes vêm da lista de pessoas da empresa no servidor (GET /api/users).
vi.mock("@/features/audit/useAuditActorNames", () => ({
  useAuditActorNames: () => ({ members: [{ id: "8a1f0000-0000-4000-8000-000000000002", name: "Carla Dias" }] }),
}));

vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => ({
    can: (resource: string, action = "view") => accessState.allowed.has(`${resource}:${action}`),
    access: null,
    status: "ready",
  }),
}));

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
    accessState.allowed = new Set(FULL);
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

  // F1-FIX15 item 4: fila, equipe, membro, horário e feriado são configuração da empresa
  // (settings.edit no servidor). Sem ela, a tela não oferece nada disso.
  it("without settings.edit offers only labels and macros, never queue/team/hours/holiday", async () => {
    accessState.allowed = new Set(["inbox:view", "inbox:create", "inbox:edit"]);
    vi.mocked(InboxApiClient.listMembers).mockClear();
    vi.mocked(InboxApiClient.listHolidays).mockClear();
    vi.mocked(InboxApiClient.listQueues).mockResolvedValue([
      { id: "queue-1", name: "Suporte", routingMode: "manual", maxConcurrentPerAgent: 10, timezone: "UTC", active: true },
    ]);
    vi.mocked(InboxApiClient.listLabels).mockResolvedValue([{ id: "label-1", name: "VIP", color: "#112233", active: true }] as never);
    render(<InboxSettingsDialog />);
    expect(screen.queryByRole("button", { name: "Configurar atendimento" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Etiquetas e respostas rápidas" }));
    expect(await screen.findByRole("heading", { name: "Etiquetas" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Respostas rápidas" })).toBeVisible();
    for (const name of ["Fila", "Equipe", "Membro", "Feriado", "Horário 09–18", "Editar capacidade", "Remover fila"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    for (const heading of ["Filas", "Equipes", "Membros / disponibilidade", "Feriados"]) {
      expect(screen.queryByRole("heading", { name: heading })).not.toBeInTheDocument();
    }
    expect(screen.queryByText(/Suporte/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Capacidade")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Etiqueta" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Resposta rápida" })).toBeVisible();
    // Sem inbox.delete, nada de remover etiqueta.
    expect(screen.queryByRole("button", { name: "Remover VIP" })).not.toBeInTheDocument();
    expect(InboxApiClient.listMembers).not.toHaveBeenCalled();
    expect(InboxApiClient.listHolidays).not.toHaveBeenCalled();
  });

  it("PONTOS-W2: pessoa, disponibilidade e alteração aparecem em palavras, nunca o código", async () => {
    vi.mocked(InboxApiClient.listQueues).mockResolvedValue([
      { id: "queue-1", name: "Suporte", routingMode: "manual", maxConcurrentPerAgent: 10, timezone: "UTC", active: true },
    ]);
    vi.mocked(InboxApiClient.listMembers).mockResolvedValue([{ id: "m-1", queueId: "queue-1", teamId: "t-1", actorId: "8a1f0000-0000-4000-8000-000000000001", capacity: 3, availability: "busy" }]);
    vi.mocked(InboxApiClient.listAudit).mockResolvedValue([
      { id: "a-1", actorId: "8a1f0000-0000-4000-8000-000000000001", action: "queue.updated", createdAt: "2026-07-26T10:00:00.000Z" },
      { id: "a-3", actorId: "8a1f0000-0000-4000-8000-000000000002", action: "team.created", createdAt: "2026-07-26T10:00:00.000Z" },
      { id: "a-2", actorId: "system", action: "acao.nova", createdAt: "2026-07-26T10:00:00.000Z" },
    ]);
    render(<InboxSettingsDialog />);
    fireEvent.click(screen.getByRole("button", { name: "Configurar atendimento" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("Pessoa da equipe · ocupado · capacidade 3"));
    expect(dialog).toHaveTextContent("Pessoa da equipe · Fila alterada");
    expect(dialog).toHaveTextContent("Sistema · Outra alteração");
    expect(dialog).toHaveTextContent("Carla Dias · Equipe criada");
    expect(dialog).not.toHaveTextContent(/8a1f0000|queue\.updated|acao\.nova|busy/u);
  });

  it("with settings.edit offers the company structure (queues, teams, hours, holidays)", async () => {
    accessState.allowed = new Set(["settings:edit", "inbox:view"]);
    vi.mocked(InboxApiClient.listQueues).mockResolvedValue([
      { id: "queue-1", name: "Suporte", routingMode: "manual", maxConcurrentPerAgent: 10, timezone: "UTC", active: true },
    ]);
    render(<InboxSettingsDialog />);
    fireEvent.click(screen.getByRole("button", { name: "Configurar atendimento" }));
    expect(await screen.findByRole("heading", { name: "Filas" })).toBeVisible();
    for (const name of ["Fila", "Equipe", "Feriado", "Horário 09–18", "Remover fila"]) {
      expect(screen.getByRole("button", { name })).toBeVisible();
    }
    // Sem inbox.create, não cria etiqueta nem macro.
    expect(screen.queryByRole("button", { name: "Etiqueta" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resposta rápida" })).not.toBeInTheDocument();
  });
});
