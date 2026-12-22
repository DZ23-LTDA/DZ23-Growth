import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeApi, installFake, makeOrder, newFake, renderPurchases, type FakePurchases } from "@/features/purchases/test-utils";

import { PurchasesPage } from "./PurchasesPage";

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total. (Refeito na F5-F1 sobre o domínio novo.)
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});

const mockedApi = fakeApi(api);
const PEDIDO = makeOrder({ status: "rascunho" });
let server: FakePurchases;

const renderAt = (url: string) => renderPurchases(<PurchasesPage />, url);

describe("Compras abre o que a paleta e o menu Novo pedem (F1-G3)", () => {
  beforeEach(() => {
    server = newFake({ orders: [PEDIDO] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
  });

  it("?novo=1 abre o formulário de novo pedido", async () => {
    renderAt("/dashboard/compras?novo=1");
    expect(await screen.findByRole("dialog", { name: "Novo pedido" })).toBeInTheDocument();
  });

  it("?registro=<id> abre o pedido achado na busca", async () => {
    renderAt(`/dashboard/compras?registro=${PEDIDO.id}`);
    expect(await screen.findByRole("dialog", { name: `Pedido ${PEDIDO.number}` })).toBeInTheDocument();
  });
});
