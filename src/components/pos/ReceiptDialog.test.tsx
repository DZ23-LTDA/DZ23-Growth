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
