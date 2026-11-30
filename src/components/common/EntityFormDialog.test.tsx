import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { EntityFormDialog } from "./EntityFormDialog";

describe("EntityFormDialog", () => {
  it("loads the current entity when a controlled dialog is opened", () => {
    const props = {
      onOpenChange: vi.fn(),
      title: "Editar aparelho",
      fields: [{ name: "model", label: "Modelo", type: "text" as const }],
      onSubmit: vi.fn(),
    };
    const { rerender } = render(
      <EntityFormDialog {...props} open={false} initial={{ model: "Anterior" }} />,
    );

    rerender(
      <EntityFormDialog {...props} open initial={{ model: "Galaxy E2E" }} />,
    );

    expect(screen.getByRole("textbox", { name: /modelo/i })).toHaveValue("Galaxy E2E");
  });

  it("persists native date input events before submitting", async () => {
    const onSubmit = vi.fn();
    render(
      <EntityFormDialog
        open
        onOpenChange={vi.fn()}
        title="Garantia"
        fields={[{ name: "startsAt", label: "Início", type: "date", required: true }]}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.input(screen.getByLabelText("Início *"), { target: { value: "2026-08-13" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ startsAt: "2026-08-13" }));
  });

  it("does not submit persisted metadata outside the declared form contract", async () => {
    const onSubmit = vi.fn();
    render(
      <EntityFormDialog
        open
        onOpenChange={vi.fn()}
        title="Editar garantia"
        fields={[{ name: "coverage", label: "Cobertura", type: "textarea", required: true }]}
        initial={{ id: "warranty-id", coverage: "Peças", createdAt: "2026-08-13T10:00:00Z" }}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText("Cobertura *"), { target: { value: "Peças e mão de obra" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ coverage: "Peças e mão de obra" }));
  });
});
