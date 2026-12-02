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

  it("F2-J1: Esc fecha o aviso mesmo quando outra camada (o painel por baixo) já tratou a tecla", () => {
    const onKeepEditing = vi.fn();
    // Simula o painel lateral registrado como camada de cima: ele trata o Esc primeiro e marca o evento.
    const outraCamada = (event: KeyboardEvent) => { if (event.key === "Escape") event.preventDefault(); };
    document.addEventListener("keydown", outraCamada, true);
    try {
      render(<DiscardChangesDialog open onKeepEditing={onKeepEditing} onDiscard={vi.fn()} />);
      fireEvent.keyDown(screen.getByRole("button", { name: "Continuar editando" }), { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", outraCamada, true);
    }
    expect(onKeepEditing).toHaveBeenCalledTimes(1);
  });

  it("F2-J1: Esc tratado pelo próprio aviso não chama Continuar editando duas vezes", () => {
    const onKeepEditing = vi.fn();
    render(<DiscardChangesDialog open onKeepEditing={onKeepEditing} onDiscard={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Continuar editando" }), { key: "Escape" });
    expect(onKeepEditing).toHaveBeenCalledTimes(1);
  });
});
