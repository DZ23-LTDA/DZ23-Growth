import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { SidePanel } from "@/components/ds/SidePanel";
import { expectNoAxeViolations } from "@/test/axe";

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Ver detalhes
      </button>
      <SidePanel
        open={open}
        onOpenChange={setOpen}
        title="Detalhes do cliente"
        footer={
          <button type="button" onClick={() => setOpen(false)}>
            Salvar
          </button>
        }
      >
        <p>Padaria Sol</p>
      </SidePanel>
    </>
  );
}

describe("SidePanel", () => {
  it("abre como diálogo com título, conteúdo, rodapé e botão Fechar", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Ver detalhes" }));
    const painel = await screen.findByRole("dialog", { name: "Detalhes do cliente" });
    expect(painel).toHaveTextContent("Padaria Sol");
    expect(screen.getByRole("button", { name: "Salvar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fechar" })).toBeInTheDocument();
    await expectNoAxeViolations(painel);
  });

  it("devolve o foco ao gatilho ao fechar pelo botão Fechar", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const gatilho = screen.getByRole("button", { name: "Ver detalhes" });
    await user.click(gatilho);
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "Fechar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(gatilho).toHaveFocus());
  });

  it("devolve o foco ao gatilho ao fechar com Esc", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const gatilho = screen.getByRole("button", { name: "Ver detalhes" });
    await user.click(gatilho);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(gatilho).toHaveFocus());
  });

  it("ocupa a tela toda em telas estreitas (largura cheia abaixo de 640 px)", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Ver detalhes" }));
    const painel = await screen.findByRole("dialog");
    expect(painel.className).toMatch(/\bw-full\b/);
    expect(painel.className).toMatch(/sm:max-w-md/);
  });
});
