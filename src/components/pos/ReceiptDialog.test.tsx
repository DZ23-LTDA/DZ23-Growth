import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReceiptDialog } from "./ReceiptDialog";
import type { Sale } from "@/services/pos.service";

const sale: Sale = {
  id: "sale-1",
  registerId: "register-1",
  createdAt: "2026-07-30T12:00:00.000Z",
  status: "concluida",
  vendor: "Vendedor",
  items: [
    {
      productId: "product-1",
      name: '</pre><img src=x onerror="window.opener.location=`https://evil.example`">',
      quantity: 1,
      unitPrice: 10,
    },
  ],
  payments: [{ method: "pix", amount: 10 }],
  subtotal: 10,
  discount: 0,
  total: 10,
  synced: true,
};

describe("ReceiptDialog", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints receipt fields as text without interpreting stored markup", () => {
    const pre = document.createElement("pre");
    const printDocument = {
      createElement: vi.fn(() => pre),
      body: { replaceChildren: vi.fn() },
    };
    const popup = {
      document: printDocument,
      print: vi.fn(),
      close: vi.fn(),
    };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);

    render(<ReceiptDialog open onOpenChange={vi.fn()} sale={sale} customer={'<script>alert("xss")</script>'} company="Empresa Teste" />);
    fireEvent.click(screen.getByRole("button", { name: "Reimprimir" }));

    expect(printDocument.body.replaceChildren).toHaveBeenCalledWith(pre);
    expect(pre.textContent).toContain('<script>alert("xss")</script>');
    expect(pre.textContent).toContain("<img src=x onerror=");
    expect(pre.textContent).toContain("CUPOM NÃO FISCAL");
    expect(pre.textContent).toContain("Este comprovante não é documento fiscal.");
    expect(popup.print).toHaveBeenCalledOnce();
    expect(popup.close).toHaveBeenCalledOnce();
  });
});

describe("ReceiptDialog — ação fiscal (F4-I3)", () => {
  it("mostra a ação de emitir NFC-e só quando a venda está concluída", () => {
    const action = <button type="button">Emitir NFC-e</button>;
    const { rerender } = render(<ReceiptDialog open onOpenChange={vi.fn()} sale={sale} customer="Cliente" company="Empresa" fiscalAction={action} />);
    expect(screen.getByRole("button", { name: "Emitir NFC-e" })).toBeInTheDocument();
    rerender(<ReceiptDialog open onOpenChange={vi.fn()} sale={{ ...sale, status: "cancelada" }} customer="Cliente" company="Empresa" fiscalAction={action} />);
    expect(screen.queryByRole("button", { name: "Emitir NFC-e" })).not.toBeInTheDocument();
  });

  it("sem a ação fiscal o comprovante continua sem botão de nota", () => {
    render(<ReceiptDialog open onOpenChange={vi.fn()} sale={sale} customer="Cliente" company="Empresa" />);
    expect(screen.queryByRole("button", { name: /nota fiscal|NFC-e/u })).not.toBeInTheDocument();
  });
});
