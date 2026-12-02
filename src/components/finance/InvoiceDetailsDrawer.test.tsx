import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { InvoiceDetailsDrawer } from "./InvoiceDetailsDrawer";

// F1-FIX9: as listas de vínculo (clientes, contratos, oportunidades) só são pedidas por quem as vê.
const access = vi.hoisted(() => ({ deny: [] as string[], calls: { contacts: [] as boolean[], contracts: [] as boolean[], deals: [] as boolean[] } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ deny: access.deny as never }) };
});
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({ contracts: true }) }));
vi.mock("@/services/hooks/useFinance", () => ({ useUpdateFinanceItem: () => ({ mutate: vi.fn() }) }));
vi.mock("@/services/finance.service", () => ({ useFinanceMeta: () => ({ categories: [], costCenters: [] }) }));
// F2-I4: clientes, contratos e oportunidades vêm dos domínios novos (pessoas, vendas, funil).
vi.mock("@/features/parties/lookups", () => ({
  usePartyClients: (_role: string, o: { enabled?: boolean } = {}) => (access.calls.contacts.push(o.enabled !== false), {
    data: [{ id: "p-1", name: "Padaria do João", status: "Ativo", tags: [], createdAt: "" }],
  }),
}));
vi.mock("@/features/sales/hooks", () => ({
  useContracts: (_params: unknown, o: { enabled?: boolean } = {}) => (access.calls.contracts.push(o.enabled !== false), {
    data: [{ id: "k-1", number: 7, partyId: "p-1", status: "ativo" }],
  }),
}));
vi.mock("@/features/crm/lookups", () => ({
  useOpportunityOptions: (o: { enabled?: boolean } = {}) => (access.calls.deals.push(o.enabled !== false), {
    data: [{ id: "o-1", title: "Plano anual", valueCents: 150000, stageName: "Proposta", status: "aberta" }],
  }),
}));
vi.mock("@/services/hooks", () => ({
  useCreateTask: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/components/ds/RecordHistory", () => ({
  RecordHistory: ({ resource, recordId }: { resource: string; recordId: string }) => (
    <p>{`histórico de ${resource}/${recordId}`}</p>
  ),
}));

const invoice = {
  id: "l-1",
  customer: "Padaria do João",
  description: "Mensalidade de dezembro",
  amount: 120,
  status: "aberta" as const,
  direction: "receber" as const,
  dueAt: "2026-12-10T12:00:00.000Z",
  createdAt: "2026-12-01T12:00:00.000Z",
};

describe("InvoiceDetailsDrawer — painel do lançamento (F1-B7, pendência da D4)", () => {
  it("é um painel lateral com a aba Histórico ligada à trilha de auditoria do lançamento", async () => {
    render(<InvoiceDetailsDrawer invoice={invoice} onClose={vi.fn()} />);
    const painel = screen.getByRole("dialog", { name: "Mensalidade de dezembro" });
    expect(painel).toHaveTextContent("Padaria do João");
    await userEvent.click(within(painel).getByRole("tab", { name: /Histórico/u }));
    expect(await screen.findByText("histórico de finance/l-1")).toBeInTheDocument();
  });

  it("fechar pelo botão Fechar chama onClose", async () => {
    const onClose = vi.fn();
    render(<InvoiceDetailsDrawer invoice={invoice} onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Fechar" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("F1-FIX9: perfil sem contratos e sem vendas (Financeiro, Contador) não pede essas listas", () => {
    // Um 403 delas abria o aviso global "Acesso restrito" por cima do Financeiro.
    access.deny = ["contracts", "sales"];
    access.calls = { contacts: [], contracts: [], deals: [] };
    render(<InvoiceDetailsDrawer invoice={invoice} onClose={vi.fn()} />);
    expect(access.calls.contracts.some(Boolean)).toBe(false);
    expect(access.calls.deals.some(Boolean)).toBe(false);
    expect(access.calls.contacts.some(Boolean)).toBe(true);
    access.deny = [];
  });

  it("F2-I4: título que nasceu da venda mostra o link “Venda nº N” para o detalhe da venda", async () => {
    render(
      <MemoryRouter>
        <InvoiceDetailsDrawer invoice={{ ...invoice, origin: "venda", saleId: "venda-123", saleNumber: 123 } as never} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const painel = screen.getByRole("dialog", { name: "Mensalidade de dezembro" });
    expect(within(painel).getByRole("link", { name: "Venda nº 123" })).toHaveAttribute("href", "/dashboard/vendas?documento=venda-123");
    await userEvent.click(within(painel).getByRole("tab", { name: /Vínculos/u }));
    expect(within(painel).getAllByRole("link", { name: "Venda nº 123" }).length).toBeGreaterThan(0);
  });

  it("F2-I4: título manual não mostra link de venda", () => {
    render(<MemoryRouter><InvoiceDetailsDrawer invoice={invoice} onClose={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByRole("link", { name: /Venda nº/u })).toBeNull();
  });

  it("F2-I4: contrato e oportunidade do vínculo vêm dos domínios novos (número do contrato, etapa do funil)", async () => {
    render(
      <MemoryRouter>
        <InvoiceDetailsDrawer invoice={{ ...invoice, clientId: "p-1", contractId: "k-1", dealId: "o-1" } as never} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    const painel = screen.getByRole("dialog", { name: "Mensalidade de dezembro" });
    await userEvent.click(within(painel).getByRole("tab", { name: /Vínculos/u }));
    expect(painel).toHaveTextContent("Contrato nº 7");
    expect(painel).toHaveTextContent("Plano anual");
    expect(painel).toHaveTextContent("Proposta");
  });
});
