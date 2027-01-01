import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";

import { TaskFormDialog } from "./TaskFormDialog";
import { expectNoAxeViolations } from "@/test/axe";

vi.mock("@/features/parties/lookups", () => ({ usePartyClients: () => ({ data: [] }) }));
vi.mock("@/features/crm/lookups", () => ({ useOpportunityOptions: () => ({ data: [] }) }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/services/hooks", () => ({ useCreateTask: () => ({ mutate: vi.fn() }), useUpdateTask: () => ({ mutate: vi.fn() }) }));

function Page() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Nova tarefa</button>
      <TaskFormDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

beforeEach(() => localStorage.clear());

it("todo campo da tarefa tem nome para leitor de tela", async () => {
  const user = userEvent.setup();
  render(<Page />);
  await user.click(screen.getByRole("button", { name: "Nova tarefa" }));
  const dialog = await screen.findByRole("dialog", { name: "Nova tarefa" });
  for (const name of ["Título *", "Responsável", "Descrição"]) expect(screen.getByRole("textbox", { name })).toBeVisible();
  for (const name of ["Cliente", "Oportunidade", "Prioridade", "Status"]) expect(screen.getByRole("combobox", { name })).toBeVisible();
  expect(screen.getByLabelText("Data e hora")).toHaveAttribute("type", "datetime-local");
  await expectNoAxeViolations(dialog);
});

it("fechar devolve o foco ao botão, com ou sem o aviso de descartar", async () => {
  const user = userEvent.setup();
  render(<Page />);
  const button = screen.getByRole("button", { name: "Nova tarefa" });
  await user.click(button);
  await screen.findByRole("dialog");
  await user.click(screen.getByRole("button", { name: "Cancelar" }));
  await waitFor(() => expect(button).toHaveFocus());

  await user.click(button);
  const title = await screen.findByRole("textbox", { name: "Título *" });
  await user.click(title);
  fireEvent.change(title, { target: { value: "Ligar" } });
  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: "Continuar editando" }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Título *" })).toHaveFocus());
  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: "Descartar" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(button).toHaveFocus());
});
