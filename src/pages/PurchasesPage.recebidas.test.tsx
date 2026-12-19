import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { fakeApi, installFake, newFake, renderPurchases } from "@/features/purchases/test-utils";

import { PurchasesPage } from "./PurchasesPage";

/**
 * F4-I4 (refeito na F5-F1) — atalho em Compras para as notas fiscais recebidas (a nota do fornecedor vira manifestação e conta a
 * pagar). Sem item novo de menu (DEC-63): é só um link na tela que o ramo de comércio e indústria já tem; quem não vê as
 * notas recebidas não vê o atalho.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);

const renderPage = (access: FakeAccessOptions = {}) => {
  mocks.access.options = access;
  return renderPurchases(<PurchasesPage />, "/dashboard/compras");
};

describe("Compras — atalho para as notas fiscais recebidas (F4-I4)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, newFake());
  });

  it("quem vê as notas recebidas tem o atalho, que abre a aba Recebidas", async () => {
    renderPage();
    expect(await screen.findByRole("link", { name: "Notas fiscais recebidas" })).toHaveAttribute("href", "/dashboard/fiscal?aba=recebidas");
  });

  it("quem não vê as notas recebidas não vê o atalho", async () => {
    renderPage({ deny: ["fiscal_received"] });
    expect(await screen.findByRole("heading", { name: "Compras" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Notas fiscais recebidas" })).toBeNull();
  });
});
