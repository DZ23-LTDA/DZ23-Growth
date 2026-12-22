import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * FIX-O13B (T-O12-03, TRIAGEM-O12): no relatório "Movimentações de estoque", a linha do produto em contagem cega (a rota antiga
 * entrega sem `quantity`, com `blindCount: true`, para quem não aprova inventário) mostra "Oculto (contagem cega)" na coluna
 * Qtd — na tabela, nos cartões do celular e no CSV — e não "—"/célula vazia, que pareceria "sem dado" ou zero. A linha normal
 * segue com o número. Dados SINTETICOS.
 */
const now = new Date().toISOString();
const movements = [
  { id: "m1", productId: "p1", type: "entrada", reason: "Contagem SINTETICO", createdAt: now, blindCount: true },
  { id: "m2", productId: "p1", type: "saida", quantity: 2, resultingStock: 3, reason: "Venda SINTETICO", createdAt: now },
];
const product = { id: "p1", type: "produto", format: "simples", name: "Farinha SINTETICO", sku: "F1", unit: "UN", salePriceCents: 1_000, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u1", isDemo: false, createdAt: "", updatedAt: "" };

vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-1" } } }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({ contacts: false, products: true, tasks: false, crm: false, finance: false, inventory: true, pos: false, whatsapp: false }) }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ allow: ["inventory", "products", "reports"] }) };
});
vi.mock("@/stores/inboxStore", () => ({ useInboxStore: (selector: (state: { threads: unknown[] }) => unknown) => selector({ threads: [] }) }));
vi.mock("@/features/parties/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/parties/api")>()), listParties: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 1 })) }));
vi.mock("@/features/catalog/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/catalog/api")>()), listCatalogItems: vi.fn(async () => ({ items: [product], total: 1, page: 1, pageSize: 100 })) }));
vi.mock("@/services/tasks.service", () => ({ tasksService: { list: vi.fn(async () => []) } }));
vi.mock("@/features/finance/invoice-view", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/features/finance/invoice-view")>()), listInvoices: vi.fn(async () => ({ items: [], truncated: false })) }));
vi.mock("@/services/inventory.service", () => ({ inventoryService: { getMovements: vi.fn(async () => movements), getMeta: vi.fn(async () => ({})) } }));
vi.mock("@/services/pos.service", () => ({ posService: { getSales: vi.fn(async () => []) } }));
vi.mock("@/features/crm/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/crm/api")>()), listPipelines: vi.fn(async () => []), listOpportunities: vi.fn(async () => ({ items: [], total: 0 })),
}));

import { ReportsPage } from "./ReportsPage";

const HIDDEN = "Oculto (contagem cega)";

afterEach(() => vi.restoreAllMocks());

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><ReportsPage /></MemoryRouter></QueryClientProvider>);
}

/** O cartão do relatório: o primeiro ancestral do título que já contém a tabela. */
async function movementsCard(): Promise<HTMLElement> {
  let node: HTMLElement | null = await screen.findByText("Movimentações de estoque");
  while (node && !node.querySelector("[data-testid='report-desktop-table']")) node = node.parentElement;
  if (!node) throw new Error("cartão de movimentações sem tabela");
  return node;
}

describe("FIX-O13B (T-O12-03): relatório de movimentações com contagem cega", () => {
  it("tabela e cartões: a linha oculta mostra 'Oculto (contagem cega)' na Qtd; a outra mostra o número", async () => {
    renderPage();
    const card = await movementsCard();
    const table = within(card).getByTestId("report-desktop-table");
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBe(3));
    const [blind, open] = within(table).getAllByRole("row").slice(1);
    expect(within(blind!).getByText(HIDDEN)).toBeInTheDocument();
    expect(within(blind!).queryByText("—")).toBeNull();
    expect(within(open!).getByText("2")).toBeInTheDocument();
    expect(within(within(card).getByTestId("report-mobile-rows")).getAllByText(HIDDEN)).toHaveLength(1);
  });

  it("CSV: a coluna Qtd da linha oculta sai 'Oculto (contagem cega)', não vazia", async () => {
    const blobs: Blob[] = [];
    Object.assign(URL, { createObjectURL: vi.fn((blob: Blob) => { blobs.push(blob); return "blob:relatorio"; }), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    renderPage();
    const card = await movementsCard();
    await waitFor(() => expect(within(within(card).getByTestId("report-desktop-table")).getAllByRole("row").length).toBe(3));
    await userEvent.setup().click(within(card).getByRole("button", { name: /CSV/u }));
    await waitFor(() => expect(blobs).toHaveLength(1));
    const text = await new Promise<string>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(blobs[0]!); });
    const lines = text.split("\n");
    expect(lines[0]).toBe("Produto,Tipo,Qtd,Motivo,Data");
    expect(lines[1]).toContain(`"entrada","${HIDDEN}"`);
    expect(lines[2]).toContain('"saida",2');
  });
});
