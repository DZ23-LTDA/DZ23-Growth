import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";

import { TasksPage } from "./TasksPage";

const base = { owner: "Ana", priority: "alta", type: "contrato_aviso" };
const pergunta = { ...base, id: "t4", title: "Contrato 4", status: "open", description: "É a cobrança deste mês?", contractId: "c-4", competence: "2027-03", question: { kind: "venda", id: "v-4", number: 77, amountCents: 150_000, date: "2027-03-08" } };
const { answer, tarefas, acesso } = vi.hoisted(() => ({ answer: vi.fn(async () => undefined), tarefas: { lista: [] as unknown[] }, acesso: { deny: [] as Array<readonly ["contracts", "edit"]> } }));

vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ denyActions: acesso.deny }) };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/components/forms/TaskFormDialog", () => ({ TaskFormDialog: () => null }));
vi.mock("@/services/hooks", () => ({
  useTasks: () => ({ isLoading: false, data: tarefas.lista }),
  useAnswerHandCharge: () => ({ mutateAsync: answer, isPending: false }),
  useUpdateTask: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
  useDeleteTask: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
  useTaskBulkActions: () => ({ mutateAsync: vi.fn() }),
}));

beforeEach(() => {
  answer.mockClear();
  acesso.deny = [];
});
const abrir = (...lista: unknown[]) => { tarefas.lista = lista; render(<MemoryRouter><TasksPage /></MemoryRouter>); };

it("a tarefa da cobrança resolvida aparece concluída e leva à venda ou à conta a receber", () => {
  abrir(
    { ...base, id: "t1", title: "Contrato 1", status: "completed", charge: { kind: "venda", id: "v-1" } },
    { ...base, id: "t2", title: "Contrato 2", status: "completed", charge: { kind: "titulo", id: "r-2" } },
    { ...base, id: "t3", title: "Contrato 3", status: "open" },
  );
  expect(screen.getAllByText("Concluída")).toHaveLength(2);
  expect(screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["Abrir a venda", "/dashboard/vendas?documento=v-1"],
    ["Abrir a conta a receber", "/dashboard/financeiro?aba=receber&registro=r-2"],
  ]);
});

it.each([["É a cobrança deste mês", true], ["É outra coisa, cobrar", false]] as const)("a pergunta mostra a venda e manda a resposta: %s", async (botao, thisMonth) => {
  abrir(pergunta);
  expect(screen.getByRole("link", { name: "Ver a venda nº 77" })).toHaveAttribute("href", "/dashboard/vendas?documento=v-4");
  await userEvent.click(screen.getByRole("button", { name: botao }));
  await waitFor(() => expect(answer).toHaveBeenCalledWith({ contractId: "c-4", competence: "2027-03", charge: { kind: "venda", id: "v-4" }, thisMonth }));
});

it("quem não edita contrato vê a venda e não vê os botões", () => {
  acesso.deny = [["contracts", "edit"]];
  abrir(pergunta);
  expect(screen.getByRole("link", { name: "Ver a venda nº 77" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /cobrança deste mês|outra coisa/u })).not.toBeInTheDocument();
});
