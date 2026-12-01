import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DiscardChangesDialog } from "@/components/ds/DiscardChangesDialog";
import { expectNoAxeViolations } from "@/test/axe";

describe("DiscardChangesDialog", () => {
  it("fechado não mostra nada", () => {
    render(<DiscardChangesDialog open={false} onKeepEditing={vi.fn()} onDiscard={vi.fn()} />);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("pergunta em pt-BR, com foco inicial em 'Continuar editando'", async () => {
    const { baseElement } = render(<DiscardChangesDialog open onKeepEditing={vi.fn()} onDiscard={vi.fn()} />);
    const dialogo = screen.getByRole("alertdialog", { name: "Descartar edições?" });
    expect(dialogo).toHaveTextContent("O que você preencheu e ainda não salvou será perdido.");
    expect(screen.getByRole("button", { name: "Continuar editando" })).toHaveFocus();
    await expectNoAxeViolations(baseElement);
  });

  it("cada botão chama a sua ação; Esc continua editando", () => {
    const onKeepEditing = vi.fn();
    const onDiscard = vi.fn();
    const { rerender } = render(<DiscardChangesDialog open onKeepEditing={onKeepEditing} onDiscard={onDiscard} />);
    fireEvent.click(screen.getByRole("button", { name: "Descartar" }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(onKeepEditing).not.toHaveBeenCalled();

    rerender(<DiscardChangesDialog open onKeepEditing={onKeepEditing} onDiscard={onDiscard} />);
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    expect(onKeepEditing).toHaveBeenCalledTimes(1);
  });
});
