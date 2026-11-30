import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ActionableError } from "./ActionableError";
import { DependencyNotice } from "./DependencyNotice";
import { ConfirmDialog } from "./ConfirmDialog";

describe("fundação de experiência", () => {
  it("sempre associa o problema a uma próxima ação", () => {
    const retry = vi.fn();
    render(<ActionableError title="Não conseguimos abrir as conversas" guidance="Confira sua internet e tente novamente." onRetry={retry} />);
    fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByText("Confira sua internet e tente novamente.")).toBeInTheDocument();
  });

  it("antecipa uma dependência e oferece o caminho para resolvê-la", () => {
    render(<MemoryRouter><DependencyNotice title="Conecte o WhatsApp primeiro" description="A Sofia precisa de um número conectado para responder." actionLabel="Conectar WhatsApp" actionTo="/whatsapp" /></MemoryRouter>);
    expect(screen.getByRole("link", { name: /Conectar WhatsApp/ })).toHaveAttribute("href", "/whatsapp");
  });

  it("explica a perda e a possibilidade de recuperação antes de excluir", () => {
    render(<ConfirmDialog open onOpenChange={() => undefined} title="Excluir conversa?" description="A conversa sairá da sua lista." impact="mensagens e anexos desta conversa" reversible={false} destructive onConfirm={() => undefined} />);
    expect(screen.getByText(/mensagens e anexos desta conversa/)).toBeInTheDocument();
    expect(screen.getByText("Esta ação não poderá ser desfeita.")).toBeInTheDocument();
  });
});
