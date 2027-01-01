import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { SidePanel } from "@/components/ds/SidePanel";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { CrmDialog } from "@/features/crm/CrmDialog";

type WindowProps = { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode };
type Window = (props: WindowProps) => ReactNode;

const WINDOWS: Array<[string, Window]> = [
  ["painel lateral", ({ children, ...props }) => <SidePanel {...props} title="Pedido">{children}</SidePanel>],
  ["janela", ({ children, ...props }) => (
    <Dialog {...props}><DialogContent><DialogTitle>Pedido</DialogTitle><DialogDescription>Detalhes</DialogDescription>{children}</DialogContent></Dialog>
  )],
  ["gaveta", ({ children, ...props }) => (
    <Sheet {...props}><SheetContent><SheetTitle>Pedido</SheetTitle><SheetDescription>Detalhes</SheetDescription>{children}</SheetContent></Sheet>
  )],
  ["janela do funil", ({ children, ...props }) => <CrmDialog {...props} title="Pedido" footer={null}>{children}</CrmDialog>],
];

/** Como nas telas: a página controla as duas janelas e nenhuma tem `Trigger`. */
function Page({ Under, afterConfirm }: { Under: Window; afterConfirm?: "removido" | "desligado" }) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Abrir pedido</button>
      <Under open={open} onOpenChange={setOpen}>
        <label>Observação<input onKeyDown={(event) => { if (event.key === "F2") setConfirming(true); }} /></label>
        {done && afterConfirm === "removido" ? null : (
          <button type="button" disabled={done && afterConfirm === "desligado"} onClick={() => setConfirming(true)}>Excluir item</button>
        )}
      </Under>
      <ConfirmDialog open={confirming} onOpenChange={setConfirming} title="Excluir o item" onConfirm={() => setDone(true)} />
    </>
  );
}

const open = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "Abrir pedido" }));
  return screen.findByRole("dialog", { name: "Pedido" });
};

describe.each(WINDOWS)("devolução do foco: %s", (_name, Under) => {
  it("fechada com Esc, devolve o foco ao botão da página que a abriu", async () => {
    const user = userEvent.setup();
    render(<Page Under={Under} />);
    await open(user);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Abrir pedido" })).toHaveFocus());
  });

  it.each(["Cancelar", "Confirmar", "Esc"])("aviso por cima fechado com %s: o foco volta ao botão de onde a pessoa saiu", async (how) => {
    const user = userEvent.setup();
    render(<Page Under={Under} />);
    await open(user);
    await user.click(screen.getByRole("button", { name: "Excluir item" }));
    await screen.findByRole("alertdialog");
    if (how === "Esc") await user.keyboard("{Escape}");
    else await user.click(screen.getByRole("button", { name: how }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Excluir item" })).toHaveFocus());
  });

  it("aviso aberto a partir de um campo: o foco volta ao campo", async () => {
    const user = userEvent.setup();
    render(<Page Under={Under} />);
    await open(user);
    await user.click(screen.getByLabelText("Observação"));
    await user.keyboard("{F2}");
    await user.click(await screen.findByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.getByLabelText("Observação")).toHaveFocus());
  });

  it.each(["removido", "desligado"] as const)("o botão de origem foi %s pela ação: o foco fica na janela aberta, não no fundo da página", async (afterConfirm) => {
    const user = userEvent.setup();
    render(<Page Under={Under} afterConfirm={afterConfirm} />);
    const under = await open(user);
    await user.click(screen.getByRole("button", { name: "Excluir item" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(under).toHaveFocus());
  });
});

describe("devolução do foco: casos da página", () => {
  it("aviso aberto por um item de menu: o foco volta ao botão do menu", async () => {
    const user = userEvent.setup();
    function MenuPage() {
      const [confirming, setConfirming] = useState(false);
      return (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger>Mais ações</DropdownMenuTrigger>
            <DropdownMenuContent><DropdownMenuItem onSelect={() => setConfirming(true)}>Excluir</DropdownMenuItem></DropdownMenuContent>
          </DropdownMenu>
          <ConfirmDialog open={confirming} onOpenChange={setConfirming} onConfirm={() => undefined} />
        </>
      );
    }
    render(<MenuPage />);
    await user.click(screen.getByRole("button", { name: "Mais ações" }));
    await user.click(await screen.findByRole("menuitem", { name: "Excluir" }));
    await user.click(await screen.findByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Mais ações" })).toHaveFocus());
  });

  it("a ação apagou o botão de origem e fechou tudo: o foco vai para o conteúdo da página", async () => {
    const user = userEvent.setup();
    function ListPage() {
      const [rows, setRows] = useState(["Ana"]);
      const [asking, setAsking] = useState(false);
      return (
        <main tabIndex={-1}>
          {rows.map((row) => <button key={row} type="button" onClick={() => setAsking(true)}>Excluir {row}</button>)}
          <ConfirmDialog open={asking} onOpenChange={setAsking} onConfirm={() => setRows([])} />
        </main>
      );
    }
    render(<ListPage />);
    await user.click(screen.getByRole("button", { name: "Excluir Ana" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(screen.getByRole("main")).toHaveFocus());
  });

  it("a tela que já levou o foco a outro campo ao fechar não o perde", async () => {
    const user = userEvent.setup();
    function CounterPage() {
      const [shown, setShown] = useState(false);
      const sold = useRef(false);
      const code = useRef<HTMLInputElement>(null);
      useEffect(() => { if (sold.current && !shown) code.current?.focus(); }, [shown]);
      return (
        <>
          <button type="button" onClick={() => setShown(true)}>Desconto</button>
          <input ref={code} aria-label="Código do produto" />
          <ConfirmDialog open={shown} onOpenChange={setShown} onConfirm={() => { sold.current = true; }} />
        </>
      );
    }
    render(<CounterPage />);
    await user.click(screen.getByRole("button", { name: "Desconto" }));
    await user.click(await screen.findByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(screen.getByLabelText("Código do produto")).toHaveFocus());
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    expect(screen.getByLabelText("Código do produto")).toHaveFocus();
  });

  it("a tela que trata o próprio foco continua mandando", async () => {
    const user = userEvent.setup();
    function OwnFocus() {
      const [shown, setShown] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setShown(true)}>Pagar</button>
          <input aria-label="Código do produto" />
          <Dialog open={shown} onOpenChange={setShown}>
            <DialogContent onCloseAutoFocus={(event) => { event.preventDefault(); screen.getByLabelText("Código do produto").focus(); }}>
              <DialogTitle>Pagamento</DialogTitle><DialogDescription>Formas</DialogDescription>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<OwnFocus />);
    await user.click(screen.getByRole("button", { name: "Pagar" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByLabelText("Código do produto")).toHaveFocus());
  });

  it("a tela que segura a devolução (preventDefault) para focar depois não é atropelada", async () => {
    const user = userEvent.setup();
    const closed = vi.fn((event: Event) => event.preventDefault());
    function Later() {
      const [shown, setShown] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setShown(true)}>Pagar</button>
          <Dialog open={shown} onOpenChange={setShown}>
            <DialogContent onCloseAutoFocus={closed}>
              <DialogTitle>Pagamento</DialogTitle><DialogDescription>Formas</DialogDescription>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<Later />);
    await user.click(screen.getByRole("button", { name: "Pagar" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(closed).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Pagar" })).not.toHaveFocus();
  });
});
