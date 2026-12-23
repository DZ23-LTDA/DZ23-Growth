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
    listAttendants: vi.fn(),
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
    vi.mocked(InboxApiClient.listAttendants).mockResolvedValue([]);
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

  // FIX-F7-W2C (item 1): pessoa da fila é escolhida entre as pessoas da empresa, nunca digitada.
  describe("pessoas da fila", () => {
    const ANA = { id: "8a1f0000-0000-4000-8000-0000000000a1", name: "Ana Souza" };
    const BIA = { id: "8a1f0000-0000-4000-8000-0000000000b1", name: "Bia Lima" };
    const member = (id: string, actorId: string) => ({ id, queueId: "queue-1", teamId: "team-1", actorId, capacity: 3, availability: "online" as const });
    const openDialog = async () => {
      vi.mocked(InboxApiClient.saveMember).mockReset();
      vi.mocked(InboxApiClient.listQueues).mockResolvedValue([{ id: "queue-1", name: "Suporte", routingMode: "manual", maxConcurrentPerAgent: 10, timezone: "UTC", active: true }]);
      vi.mocked(InboxApiClient.listTeams).mockResolvedValue([{ id: "team-1", queueId: "queue-1", name: "Equipe A", active: true }]);
      render(<InboxSettingsDialog />);
      fireEvent.click(screen.getByRole("button", { name: "Configurar atendimento" }));
      await screen.findByRole("heading", { name: "Filas" });
      return screen.getByRole("dialog");
    };

    it("oferece quem pode atender e grava o id da pessoa escolhida, não o texto digitado", async () => {
      vi.mocked(InboxApiClient.listAttendants).mockResolvedValue([ANA, BIA]);
      await openDialog();
      fireEvent.change(screen.getByLabelText("Nome ou título"), { target: { value: "Maria Digitada" } });
      expect(screen.getByRole("button", { name: "Membro" })).toBeDisabled();
      const people = screen.getByLabelText("Pessoa da equipe");
      expect([...people.querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Escolha uma pessoa", "Ana Souza", "Bia Lima"]);
      fireEvent.change(people, { target: { value: BIA.id } });
      fireEvent.click(screen.getByRole("button", { name: "Membro" }));
      await waitFor(() => expect(InboxApiClient.saveMember).toHaveBeenCalledWith({ queueId: "queue-1", teamId: "team-1", actorId: BIA.id, capacity: 5, availability: "online" }));
      await waitFor(() => expect(people).toHaveValue(""));
    });

    it("quem já está na equipe não é oferecido de novo; cadastro antigo com nome digitado aparece e pode ser removido", async () => {
      vi.mocked(InboxApiClient.listAttendants).mockResolvedValue([ANA, BIA]);
      vi.mocked(InboxApiClient.listMembers).mockResolvedValue([member("m-1", ANA.id), member("m-2", "Maria Digitada")]);
      const dialog = await openDialog();
      expect([...screen.getByLabelText("Pessoa da equipe").querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Escolha uma pessoa", "Bia Lima"]);
      expect(dialog).toHaveTextContent("Ana Souza · disponível · capacidade 3");
      expect(dialog).not.toHaveTextContent("Ana Souza · disponível · capacidade 3 · não recebe conversas");
      expect(dialog).toHaveTextContent("Maria Digitada · disponível · capacidade 3 · não recebe conversas");
      fireEvent.click(screen.getByRole("button", { name: /^Remover Maria Digitada/u }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirmar" }));
      await waitFor(() => expect(InboxApiClient.remove).toHaveBeenCalledWith("members", "m-2"));
    });

    it("sem ninguém para escolher, diz o que fazer; se a lista não veio, não afirma que ninguém atende", async () => {
      await openDialog();
      expect(screen.getByText(/^Nenhuma outra pessoa da empresa pode atender\./u)).toBeVisible();
      expect(screen.getByLabelText("Pessoa da equipe")).toBeDisabled();
    });

    it("lista de pessoas indisponível: avisa, e o cadastro existente não é dado como inválido", async () => {
      vi.mocked(InboxApiClient.listAttendants).mockRejectedValue(new Error("offline"));
      vi.mocked(InboxApiClient.listMembers).mockResolvedValue([member("m-2", "Maria Digitada")]);
      const dialog = await openDialog();
      expect(screen.getByRole("status")).toHaveTextContent("1 seção");
      expect(screen.getByText("Não foi possível carregar as pessoas. Feche e abra de novo.")).toBeVisible();
      expect(dialog).not.toHaveTextContent("não recebe conversas");
    });

    it("sem Configurar, as pessoas nem são pedidas", async () => {
      accessState.allowed = new Set(["inbox:view", "inbox:create"]);
      vi.mocked(InboxApiClient.listAttendants).mockClear();
      render(<InboxSettingsDialog />);
      fireEvent.click(screen.getByRole("button", { name: "Etiquetas e respostas rápidas" }));
      await screen.findByRole("heading", { name: "Etiquetas" });
      expect(InboxApiClient.listAttendants).not.toHaveBeenCalled();
      expect(screen.queryByLabelText("Pessoa da equipe")).not.toBeInTheDocument();
    });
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
