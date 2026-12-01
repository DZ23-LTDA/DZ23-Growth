import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: (o: { enabled?: boolean } = {}) => (access.calls.contacts.push(o.enabled !== false), { data: [] }),
}));
vi.mock("@/services/hooks", () => ({
  useContracts: (o: { enabled?: boolean } = {}) => (access.calls.contracts.push(o.enabled !== false), { data: [] }),
  useDeals: (o: { enabled?: boolean } = {}) => (access.calls.deals.push(o.enabled !== false), { data: [] }),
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
});
