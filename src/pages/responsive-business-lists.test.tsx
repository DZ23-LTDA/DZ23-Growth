import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";

import { formatFinanceDueDate } from "@/lib/date-fields";
import { ReportRowsMobile } from "./ReportsPage";
import { StoredDocumentMobileList } from "./DocumentsPage";
import { InventoryMovementMobileList, InventoryProductMobileList } from "./InventoryPage";
import { SettingsSectionNavigation, TeamMemberMobileList } from "./SettingsPage";

describe("mobile business lists", () => {
  // F2-G1: a lista móvel de clientes (ContactMobileList) saiu com a troca para o domínio de pessoas.
  // A mesma garantia (cartão legível em 390 px que abre a ficha com Editar/Excluir conforme o perfil)
  // está em src/features/parties/PartiesList.test.tsx e src/pages/ContactsPage.permissoes.test.tsx.

  it("keeps finance calendar dates stable across UTC offsets", () => {
    expect(formatFinanceDueDate("2026-08-13T00:00:00.000Z")).toBe("13/08/2026");
  });

  // F2-G2: o cartão de produto em telefone agora é a DataTable do catálogo novo; a mesma checagem
  // (390 px, cartão legível com as ações) está em src/features/catalog/CatalogList.test.tsx.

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

  it("locks the accountant role for whoever is not the owner, but still allows blocking or removing the person; giving access back is up to the owner", () => {
    const member = { id: "member-3", name: "Bia Contábil", email: "bia@example.com", role: "Contador" } as const;
    const list = (canChangeAccountant: boolean, status: "Ativo" | "Bloqueado" = "Ativo") => (
      <TeamMemberMobileList members={[{ ...member, status }]} roles={["Atendente", "Contador"]} canChangeAccountant={canChangeAccountant} savingId={null} onRoleChange={vi.fn()} onStatusChange={vi.fn()} onDelete={vi.fn()} />
    );
    const { rerender } = render(list(false));
    const [role, status] = screen.getAllByRole("combobox");
    expect(role).toBeDisabled();
    expect(role).toHaveTextContent("Contador");
    expect(status).toBeEnabled();
    expect(screen.getByRole("button", { name: /remover da equipe/i })).toBeEnabled();
    rerender(list(false, "Bloqueado"));
    expect(screen.getAllByRole("combobox")[1]).toBeDisabled();
    rerender(list(true, "Bloqueado"));
    for (const field of screen.getAllByRole("combobox")) expect(field).toBeEnabled();
  });

  // F5-L1: as listas móveis do caminho antigo do caixa (reais) saíram com ele. A tela do caixa (D7) mostra as vendas do turno
  // pela ShiftSalesList (centavos do servidor, cancelar com motivo e prévia; src/features/pos/ShiftSalesList.test.tsx) e
  // sangria/suprimento como eventos do turno (src/features/pos/ShiftHistory.test.tsx); 390 px no aceite da D7 e da J1.
});
