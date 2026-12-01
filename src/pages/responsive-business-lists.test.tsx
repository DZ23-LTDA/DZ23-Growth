import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import { ContactMobileList } from "./ContactsPage";
import { formatFinanceDueDate } from "@/lib/date-fields";
import { InvoiceMobileList } from "./FinancePage";
import { ProductMobileList } from "./ProductsPage";
import { ReportRowsMobile } from "./ReportsPage";
import { StoredDocumentMobileList } from "./DocumentsPage";
import { InventoryMovementMobileList, InventoryProductMobileList } from "./InventoryPage";
import { SettingsSectionNavigation, TeamMemberMobileList } from "./SettingsPage";
import { FiscalDocumentsMobileList, FiscalSalesMobileList } from "./FiscalPage";
import { PosCashMovementsMobileList, PosSalesMobileList } from "./PosPage";

describe("mobile business lists", () => {
  it("shows a contact as a readable card with all primary actions", () => {
    const onView = vi.fn();
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const client = { id: "client-1", name: "Maria Silva", phone: "11999999999", email: "maria@example.com", company: "Loja Maria", status: "Ativo" as const, tags: ["VIP"], createdAt: "2026-07-26T12:00:00.000Z" };
    render(<ContactMobileList clients={[client]} onView={onView} onEdit={onEdit} onDelete={onDelete} />);
    expect(screen.getByTestId("contacts-mobile-list")).toHaveClass("md:hidden");
    expect(screen.getByText("Maria Silva")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /ver/i }));
    fireEvent.click(screen.getByRole("button", { name: /editar/i }));
    fireEvent.click(screen.getByRole("button", { name: /excluir/i }));
    expect(onView).toHaveBeenCalledWith(client);
    expect(onEdit).toHaveBeenCalledWith(client);
    expect(onDelete).toHaveBeenCalledWith(client);
  });

  it("shows a financial entry without horizontal scrolling and keeps status actions", () => {
    const onStatus = vi.fn();
    const invoice = { id: "invoice-1", customer: "Cliente Real", description: "Mensalidade", amount: 250, status: "aberta" as const, dueAt: "2026-08-10T12:00:00.000Z", createdAt: "2026-07-26T12:00:00.000Z" };
    render(<InvoiceMobileList items={[invoice]} onEdit={vi.fn()} onDelete={vi.fn()} onDetail={vi.fn()} onStatus={onStatus} />);
    expect(screen.getByTestId("finance-mobile-list")).toHaveClass("md:hidden");
    expect(screen.getByText((_, node) => node?.textContent === "R$ 250,00")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /paga/i }));
    expect(onStatus).toHaveBeenCalledWith("invoice-1", "paga", "Marcada como paga");
  });

  it("keeps finance calendar dates stable across UTC offsets", () => {
    expect(formatFinanceDueDate("2026-08-13T00:00:00.000Z")).toBe("13/08/2026");
  });

  it("shows products and primary actions without a horizontal table", () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const product = { id: "product-1", name: "Café Premium", sku: "CAF-1", category: "Bebidas", price: 39.9, cost: 20, stock: 12, active: true, createdAt: "2026-07-26T12:00:00.000Z" };
    render(<ProductMobileList products={[product]} onEdit={onEdit} onDelete={onDelete} />);
    expect(screen.getByTestId("products-mobile-list")).toHaveClass("md:hidden");
    expect(screen.getByText("Café Premium")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /editar/i }));
    fireEvent.click(screen.getByRole("button", { name: /excluir/i }));
    expect(onEdit).toHaveBeenCalledWith(product);
    expect(onDelete).toHaveBeenCalledWith(product);
  });

  it("shows report rows as labeled mobile records", () => {
    render(<ReportRowsMobile rows={[{ Cliente: "Empresa Exemplo", Total: "R$ 900,00", Status: "Pago" }]} />);
    expect(screen.getByTestId("report-mobile-rows")).toHaveClass("md:hidden");
    expect(screen.getByText("Cliente")).toBeInTheDocument();
    expect(screen.getByText("Empresa Exemplo")).toBeInTheDocument();
  });

  it("opens a stored document from its mobile card", () => {
    const onOpen = vi.fn();
    render(<StoredDocumentMobileList documents={[{
      id: "document-1", filename: "contrato.pdf", mimeType: "application/pdf", sizeBytes: 2048, sha256: "abc", status: "ready", createdAt: "2026-07-26T12:00:00.000Z",
    }]} onOpen={onOpen} />);
    expect(screen.getByTestId("documents-mobile-list")).toHaveClass("md:hidden");
    fireEvent.click(screen.getByRole("button", { name: /abrir documento/i }));
    expect(onOpen).toHaveBeenCalledWith("document-1");
  });

  it("keeps inventory movement actions available on product cards", () => {
    const onMove = vi.fn();
    const product = { id: "product-2", name: "Arroz", sku: "ARR-1", category: "Alimentos", price: 20, cost: 10, stock: 4, active: true, createdAt: "2026-07-26T12:00:00.000Z" };
    render(<InventoryProductMobileList products={[product]} meta={{}} lowStockIds={new Set(["product-2"])} metaBlocked={false} onMove={onMove} onHistory={vi.fn()} onSettings={vi.fn()} />);
    expect(screen.getByTestId("inventory-products-mobile-list")).toHaveClass("md:hidden");
    fireEvent.click(screen.getByRole("button", { name: /entrada/i }));
    expect(onMove).toHaveBeenCalledWith("product-2", "entrada");
  });

  it("shows inventory movement history without a horizontal table", () => {
    render(<InventoryMovementMobileList movements={[{
      id: "move-1", productId: "product-2", type: "saida", quantity: 2, reason: "Venda", createdAt: "2026-07-26T12:00:00.000Z",
    }]} productName={() => "Arroz"} />);
    expect(screen.getByTestId("inventory-movements-mobile-list")).toHaveClass("md:hidden");
    expect(screen.getByText("Arroz")).toBeInTheDocument();
    expect(screen.getByText("Venda")).toBeInTheDocument();
  });

  it("uses a single compact configuration selector on mobile", () => {
    const onChange = vi.fn();
    render(<MemoryRouter><SettingsSectionNavigation active="perfil" onChange={onChange} /></MemoryRouter>);
    expect(screen.getByRole("combobox", { name: /escolher seção de configurações/i })).toBeInTheDocument();
    // F1-FIX4 item 3: sem acesso carregado, só as seções pessoais aparecem (cobrança é da empresa).
    fireEvent.click(screen.getByRole("button", { name: /^segurança$/i }));
    expect(onChange).toHaveBeenCalledWith("seguranca");
  });

  it("keeps team management usable in mobile cards", () => {
    const onDelete = vi.fn();
    render(<TeamMemberMobileList members={[{ id: "member-2", name: "Marina Alves", email: "marina@example.com", role: "Atendente", status: "Ativo" }]} roles={["Administrador", "Atendente"]} savingId={null} onRoleChange={vi.fn()} onStatusChange={vi.fn()} onDelete={onDelete} />);
    expect(screen.getByTestId("settings-team-mobile-list")).toHaveClass("md:hidden");
    fireEvent.click(screen.getByRole("button", { name: /remover da equipe/i }));
    expect(onDelete).toHaveBeenCalledWith("member-2");
  });

  it("issues fiscal documents from a sale card on mobile", () => {
    const onIssue = vi.fn();
    const sale = { id: "sale-123456789", registerId: "register-1", items: [], discount: 0, subtotal: 150, total: 150, payments: [], createdAt: "2026-07-26T12:00:00.000Z", status: "concluida" as const, synced: true };
    render(<FiscalSalesMobileList sales={[sale]} customerName={() => "Consumidor"} docType="nfce" disabled={false} pending={false} onIssue={onIssue} />);
    expect(screen.getByTestId("fiscal-sales-mobile-list")).toHaveClass("md:hidden");
    fireEvent.click(screen.getByRole("button", { name: /emitir nfc-e|emitir nfce/i }));
    expect(onIssue).toHaveBeenCalledWith(sale);
  });

  it("keeps fiscal refresh and cancellation actions on mobile", () => {
    const onRefresh = vi.fn();
    const onCancel = vi.fn();
    const document = { id: "fiscal-1", providerId: "focus_nfe" as const, type: "nfe" as const, reference: "VENDA-1", status: "autorizada", providerHttpStatus: 200, providerResponse: {}, createdAt: "2026-07-26T12:00:00.000Z", updatedAt: "2026-07-26T12:00:00.000Z" };
    render(<FiscalDocumentsMobileList documents={[document]} onRefresh={onRefresh} onCancel={onCancel} />);
    expect(screen.getByTestId("fiscal-documents-mobile-list")).toHaveClass("md:hidden");
    fireEvent.click(screen.getByRole("button", { name: /atualizar/i }));
    fireEvent.click(screen.getByRole("button", { name: /cancelar/i }));
    expect(onRefresh).toHaveBeenCalledWith(document);
    expect(onCancel).toHaveBeenCalledWith(document);
  });

  it("keeps POS receipt and cancellation actions on mobile", () => {
    const onView = vi.fn();
    const onCancel = vi.fn();
    const sale = { id: "sale-2", registerId: "register-1", items: [{ productId: "p1", name: "Produto", unitPrice: 50, quantity: 2 }], discount: 0, subtotal: 100, total: 100, payments: [{ method: "pix" as const, amount: 100 }], createdAt: "2026-07-26T12:00:00.000Z", status: "concluida" as const, synced: true };
    render(<PosSalesMobileList sales={[sale]} customerName={() => "Cliente Balcão"} onView={onView} onCancel={onCancel} />);
    expect(screen.getByTestId("pos-sales-mobile-list")).toHaveClass("md:hidden");
    fireEvent.click(screen.getByRole("button", { name: /ver comprovante/i }));
    fireEvent.click(screen.getByRole("button", { name: /cancelar venda/i }));
    expect(onView).toHaveBeenCalledWith(sale);
    expect(onCancel).toHaveBeenCalledWith(sale);
  });

  it("shows cash movements using business language on mobile", () => {
    render(<PosCashMovementsMobileList movements={[{ id: "cash-1", registerId: "register-1", type: "sangria", amount: 40, reason: "Pagamento fornecedor", operator: "Ana", createdAt: "2026-07-26T12:00:00.000Z" }]} />);
    expect(screen.getByTestId("pos-cash-movements-mobile-list")).toHaveClass("md:hidden");
    expect(screen.getByText("Retirada")).toBeInTheDocument();
    expect(screen.getByText("Pagamento fornecedor")).toBeInTheDocument();
  });
});
