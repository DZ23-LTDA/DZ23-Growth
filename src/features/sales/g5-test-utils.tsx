/**
 * F2-G5 — apoio dos testes da página Vendas: documentos sintéticos e montagem com React Query,
 * empresa A, roteador de memória e um "espelho" do endereço atual (para conferir navegação).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";

import type { SalesDocument } from "../../../backend/shared/src/sales";
import type { ContractDetail, ContractSummary, SalesDocumentDetail } from "./api";
import { G5LocationProbe } from "./G5LocationProbe";

export const CLIENTE_ID = "11111111-1111-4111-8111-111111111111";

export function makeDoc(overrides: Partial<SalesDocumentDetail> = {}): SalesDocumentDetail {
  return {
    id: "doc-orc-1",
    kind: "orcamento",
    number: 12,
    status: "enviado",
    partyId: CLIENTE_ID,
    salespersonId: "vend-1",
    issueDate: "2026-12-02",
    validUntil: "2026-12-17",
    items: [{ id: "l1", itemId: "item-arroz", description: "Arroz 5 kg", quantity: "3", unitPriceCents: 1000, lineTotalCents: 3000, allocatedDiscountCents: 0 }],
    discount: { type: "valor", value: 0 },
    freightCents: 0,
    otherCostsCents: 0,
    totals: { itemsCents: 3000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 3000 },
    installments: [{ number: 1, dueDate: "2026-12-02", amountCents: 3000, method: "pix" }],
    origin: "manual",
    ownerId: "u1",
    isDemo: false,
    createdAt: "2026-12-02T12:00:00.000Z",
    updatedAt: "2026-12-02T12:00:00.000Z",
    version: "v1",
    receivables: [],
    ...overrides,
  };
}

export function makeSale(overrides: Partial<SalesDocumentDetail> = {}): SalesDocumentDetail {
  return makeDoc({
    id: "doc-venda-1",
    kind: "venda",
    number: 40,
    status: "confirmada",
    validUntil: undefined,
    totals: { itemsCents: 9000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 9000 },
    installments: [
      { number: 1, dueDate: "2026-12-02", amountCents: 3000, method: "boleto" },
      { number: 2, dueDate: "2027-01-01", amountCents: 3000, method: "boleto" },
      { number: 3, dueDate: "2027-01-31", amountCents: 3000, method: "boleto" },
    ],
    receivables: [
      { installment: 1, receivableId: "rec-1", status: "paga", amountCents: 3000, paidCents: 3000, dueDate: "2026-12-02" },
      { installment: 2, receivableId: "rec-2", status: "aberta", amountCents: 3000, paidCents: 0, dueDate: "2027-01-01" },
      { installment: 3, receivableId: "rec-3", status: "aberta", amountCents: 3000, paidCents: 0, dueDate: "2027-01-31" },
    ],
    ...overrides,
  });
}

/** Documento como vem na lista (sem `receivables`). */
export function listed(doc: SalesDocumentDetail): SalesDocument {
  const { receivables: _receivables, ...rest } = doc;
  return rest;
}

export function makeContract(overrides: Partial<ContractDetail> = {}): ContractDetail {
  const summary: ContractSummary = {
    id: "contrato-1",
    number: 5,
    partyId: CLIENTE_ID,
    status: "ativo",
    billing: { frequency: "mensal", dayOfMonth: 10, startDate: "2026-01-10", end: { mode: "sem_fim" }, paymentMethod: "boleto" },
    billingsGenerated: 11,
    nextBillingDate: "2027-01-10",
    ownerId: "u1",
    createdAt: "2026-01-01T12:00:00.000Z",
    updatedAt: "2026-01-01T12:00:00.000Z",
    version: "2026-01-01T12:00:00.000000Z",
  };
  return {
    ...summary,
    amountCents: 25000,
    items: [{ id: "c1", description: "Mensalidade do sistema", quantity: "1", unitPriceCents: 25000, discountCents: 0 }],
    billings: [],
    next: { dueDate: "2027-01-10", competence: "2027-01", amountCents: 25000, projected: false },
    ...overrides,
  };
}

const TEST_TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;

const tenantValue: TenantContextValue = { tenant: TEST_TENANT, tenants: [TEST_TENANT], switchTenant: async () => undefined };

/** Monta com React Query (sem nova tentativa), empresa A e o endereço visível em `data-testid="endereco"`. */
export function renderSalesPage(ui: ReactElement, url = "/dashboard/vendas") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="*" element={<>{ui}<G5LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

/** O endereço atual (caminho + busca) que o `LocationProbe` mostra. */
export function currentUrl(container: HTMLElement = document.body): string {
  return container.querySelector('[data-testid="endereco"]')?.textContent ?? "";
}
