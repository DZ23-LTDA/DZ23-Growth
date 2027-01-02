import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TasksPage } from "./TasksPage";

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/components/forms/TaskFormDialog", () => ({
  TaskFormDialog: (props: { open: boolean; task: { title: string } | null }) =>
    props.open ? <div role="dialog" aria-label={props.task ? `Editar ${props.task.title}` : "Nova tarefa"} /> : null,
}));
vi.mock("@/services/hooks", () => ({
  useTasks: () => ({ data: [{ id: "t1", title: "Ligar para o fornecedor", owner: "Ana", priority: "Média", status: "Pendente" }], isLoading: false }),
  useUpdateTask: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
  useDeleteTask: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
  useAnswerHandCharge: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useTaskBulkActions: () => ({ mutateAsync: vi.fn() }),
}));

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><TasksPage /></MemoryRouter>);

describe("Tarefas abre o que a paleta e o menu Novo pedem (F1-G3)", () => {
  it("?novo=1 abre o formulário de nova tarefa", () => {
    renderAt("/dashboard/tarefas?novo=1");
    expect(screen.getByRole("dialog", { name: "Nova tarefa" })).toBeInTheDocument();
  });

  it("?registro=<id> abre a tarefa achada na busca", () => {
    renderAt("/dashboard/tarefas?registro=t1");
    expect(screen.getByRole("dialog", { name: "Editar Ligar para o fornecedor" })).toBeInTheDocument();
  });
});
