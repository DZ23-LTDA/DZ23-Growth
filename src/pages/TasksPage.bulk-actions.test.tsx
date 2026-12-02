import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TasksPage } from "./TasksPage";

const updateMutateAsync = vi.fn();
const deleteMutateAsync = vi.fn();
const bulkMutateAsync = vi.fn();

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
// F2-FIX5: excluir em lote exige tasks.delete; este teste é de quem pode.
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => ({ can: () => true, access: null, status: "ready" }) }));
vi.mock("@/components/forms/TaskFormDialog", () => ({ TaskFormDialog: () => null }));
vi.mock("@/services/hooks", () => ({
  useTasks: () => ({ data: [
    { id: "task-1", title: "Primeira tarefa", owner: "Ana", priority: "Média", status: "Pendente" },
    { id: "task-2", title: "Segunda tarefa", owner: "Ana", priority: "Alta", status: "Em andamento" },
  ], isLoading: false }),
  useUpdateTask: () => ({ mutate: vi.fn(), mutateAsync: updateMutateAsync }),
  useDeleteTask: () => ({ mutate: vi.fn(), mutateAsync: deleteMutateAsync }),
  useTaskBulkActions: () => ({ mutateAsync: bulkMutateAsync }),
}));

describe("TasksPage bulk actions", () => {
  beforeEach(() => {
    updateMutateAsync.mockReset().mockResolvedValue(undefined);
    deleteMutateAsync.mockReset().mockResolvedValue(undefined);
    bulkMutateAsync.mockReset().mockImplementation(async ({ operation, ids }: { operation: string; ids: string[] }) => ({ operation, requested: ids.length, affected: ids.length }));
  });

  it("selects every filtered task and marks all as completed", async () => {
    render(<MemoryRouter><TasksPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar todas as tarefas filtradas" }));
    expect(screen.getByText("2 selecionada(s)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Marcar como concluídas/i }));
    await waitFor(() => expect(bulkMutateAsync).toHaveBeenCalledTimes(1));
    expect(bulkMutateAsync).toHaveBeenCalledWith({ operation: "complete", ids: ["task-1", "task-2"] });
    expect(updateMutateAsync).not.toHaveBeenCalled();
  });

  it("requires confirmation before deleting every selected task", async () => {
    render(<MemoryRouter><TasksPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar todas as tarefas filtradas" }));
    fireEvent.click(screen.getByRole("button", { name: /Excluir selecionadas/i }));
    expect(screen.getByText("Excluir 2 tarefas?")).toBeInTheDocument();
    expect(deleteMutateAsync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Excluir" }));
    await waitFor(() => expect(bulkMutateAsync).toHaveBeenCalledTimes(1));
    expect(bulkMutateAsync).toHaveBeenCalledWith({ operation: "delete", ids: ["task-1", "task-2"] });
    expect(deleteMutateAsync).not.toHaveBeenCalled();
  });
});
