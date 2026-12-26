import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { describe, expect, it } from "vitest";

import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { SidePanel } from "@/components/ds/SidePanel";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

type Window = (props: { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) => ReactNode;

const WINDOWS: Array<[string, Window]> = [
  ["painel lateral", ({ open, onOpenChange, children }) => <SidePanel open={open} onOpenChange={onOpenChange} title="Pedido">{children}</SidePanel>],
  ["janela", ({ open, onOpenChange, children }) => (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent><DialogTitle>Pedido</DialogTitle><DialogDescription>Detalhes</DialogDescription>{children}</DialogContent>
    </Dialog>
  )],
  ["gaveta", ({ open, onOpenChange, children }) => (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent><SheetTitle>Pedido</SheetTitle><SheetDescription>Detalhes</SheetDescription>{children}</SheetContent>
    </Sheet>
  )],
];

/**
 * O aviso é IRMÃO da janela (fora da árvore dela), como nas telas que abrem os dois a partir da página. `flushSync`: no navegador o
 * React aplica o fechamento do aviso antes de o clique chegar ao `document`, onde a janela de baixo decide se clicaram fora dela.
 */
function Page({ Under }: { Under: Window }) {
  const [open, setOpen] = useState(true);
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <Under open={open} onOpenChange={setOpen}>
        <button type="button" onClick={() => setConfirming(true)}>Concluir</button>
      </Under>
      <ConfirmDialog open={confirming} onOpenChange={(next) => flushSync(() => setConfirming(next))} title="Concluir o pedido" onConfirm={() => undefined} />
    </>
  );
}

describe.each(WINDOWS)("aviso aberto por cima: %s", (_name, Under) => {
  it.each(["Cancelar", "Confirmar"])("%s fecha só o aviso; a de baixo continua aberta", async (button) => {
    const user = userEvent.setup();
    render(<Page Under={Under} />);
    await user.click(await screen.findByRole("button", { name: "Concluir" }));
    await user.click(await screen.findByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Pedido" })).toBeInTheDocument();
  });

  it("clicar fora, sem nada por cima, continua fechando", async () => {
    render(<Page Under={Under} />);
    await screen.findByRole("dialog", { name: "Pedido" });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    fireEvent.pointerDown(document.body, { button: 0 });
    fireEvent.click(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
