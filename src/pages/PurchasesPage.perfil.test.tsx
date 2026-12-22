import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeApi, installFake, makeOrder, newFake, renderPurchases, type FakePurchases } from "@/features/purchases/test-utils";

import { PurchasesPage } from "./PurchasesPage";

/**
 * F1-FIX9 (refeito na F5-F1) — Compras para quem não vê produtos (Contador, Financeiro): a lista de produtos (usada só no
 * formulário) não é pedida. Um 403 dela abria o aviso global "Acesso restrito" por cima da tela.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ deny: ["products"] }) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

describe("Compras respeita o perfil (F1-FIX9)", () => {
  beforeEach(() => {
    server = newFake({ orders: [makeOrder({ status: "rascunho" })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
  });

  it("sem ver produtos: não pede a lista de produtos e mostra os pedidos", async () => {
    renderPurchases(<PurchasesPage />);
    expect(await screen.findByRole("table", { name: "Pedidos de compra" })).toBeInTheDocument();
    expect(server.count("GET", /\/api\/catalog\/items$/u)).toBe(0);
    // O fornecedor vem do cadastro de fornecedores (`/api/parties?role=supplier`, F2-I4).
    expect(server.last("GET", /\/api\/parties$/u)?.arg).toMatchObject({ query: { role: "supplier" } });
    expect((await screen.findAllByText("Moinho Sul")).length).toBeGreaterThan(0);
  });
});
