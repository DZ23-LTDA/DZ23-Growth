import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";
import { api } from "@/lib/api";

import type { XmlEntryPreview } from "./api";
import { useXmlEntryPreview } from "./hooks";
import { fakeApi } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = fakeApi(api);

function tenantOf(id: string): TenantContextValue {
  const tenant = { company: { id } } as Partial<Tenant> as Tenant;
  return { tenant, tenants: [], switchTenant: async () => undefined };
}

function previewOf(receiptId: string): XmlEntryPreview {
  return {
    document: { id: "nota", accessKey: "k", emitterCnpj: "12345678000195", emitterName: "Moinho Sul SINTETICO", environment: "producao" },
    supplier: { partyId: "fornecedor", name: "Moinho Sul" },
    purchaseOrderId: null,
    locationId: "deposito",
    receiptId,
    lines: [],
    unmatchedItems: [],
    divergences: [],
    pendingDivergenceIds: [],
    canAcceptDivergences: true,
    payable: { existingDocumentId: null, willCreate: true },
    costVisible: true,
    readyToConfirm: true,
    previewHash: "a".repeat(64),
  };
}

const INPUT = { receivedDocumentId: "nota", locationId: "deposito" };

describe("G-01: Compras — a prévia da entrada pelo XML nunca mostra a empresa anterior", () => {
  it("G-01: ao trocar de empresa, enquanto a prévia nova carrega, nada da empresa A aparece", async () => {
    let currentCompany = "empresa-a";
    let release: () => void = () => undefined;
    mocked.post.mockImplementation(async () => (
      currentCompany === "empresa-a"
        ? { success: true, data: { preview: previewOf("recebimento-da-empresa-a") } }
        : new Promise((resolve) => { release = () => resolve({ success: true, data: { preview: previewOf("recebimento-da-empresa-b") } }); })
    ));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={tenantOf(currentCompany)}>{children}</TenantContext.Provider>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useXmlEntryPreview(INPUT, 0), { wrapper });
    await waitFor(() => expect(result.current.data?.receiptId).toBe("recebimento-da-empresa-a"));

    currentCompany = "empresa-b";
    rerender();
    expect(result.current.data).toBeUndefined();
    release();
    await waitFor(() => expect(result.current.data?.receiptId).toBe("recebimento-da-empresa-b"));
  });

  it("G-01: na MESMA empresa, pedir a prévia de novo mantém a anterior até a nova chegar (sem piscar)", async () => {
    let release: () => void = () => undefined;
    let calls = 0;
    mocked.post.mockImplementation(async () => {
      calls += 1;
      return calls === 1
        ? { success: true, data: { preview: previewOf("primeira") } }
        : new Promise((resolve) => { release = () => resolve({ success: true, data: { preview: previewOf("segunda") } }); });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TenantContext.Provider value={tenantOf("empresa-a")}>{children}</TenantContext.Provider>
      </QueryClientProvider>
    );
    let nonce = 0;
    const { result, rerender } = renderHook(() => useXmlEntryPreview(INPUT, nonce), { wrapper });
    await waitFor(() => expect(result.current.data?.receiptId).toBe("primeira"));
    nonce = 1;
    rerender();
    expect(result.current.data?.receiptId).toBe("primeira");
    expect(result.current.isPlaceholderData).toBe(true);
    release();
    await waitFor(() => expect(result.current.data?.receiptId).toBe("segunda"));
  });
});
