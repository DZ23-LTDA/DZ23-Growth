import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { ACCOUNTS, BALANCES } from "@/features/banking/test-fixtures";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, ok, routeApi } from "@/test/parties";
import { expectNoAxeViolations } from "@/test/axe";

import BankAccountsPageDefault, { BankAccountsPage } from "./BankAccountsPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  routeApi(mocked, {
    get: (path) => {
      if (path === "/api/finance/bank-accounts") return ok({ items: ACCOUNTS });
      if (path === "/api/finance/balances") return ok(BALANCES);
      if (path === "/api/finance/bank-connections") return ok({ items: [] });
      throw new Error(`GET inesperado ${path}`);
    },
  });
});

describe("BankAccountsPage (F3-I2)", () => {
  it("a página padrão é a mesma exportada pelo nome (registro de módulos usa o default)", () => {
    expect(BankAccountsPageDefault).toBe(BankAccountsPage);
  });

  it("monta a tela de contas e põe o título da aba", async () => {
    renderWithClient(<BankAccountsPage />, "/dashboard/bancos");
    expect(await screen.findByRole("region", { name: "Itaú Empresa" })).toBeInTheDocument();
    expect(document.title).toBe("Contas bancárias — DZ23");
  });

  it("sem bank_accounts.view: tela de sem permissão e nenhuma leitura", async () => {
    accessState.options = { deny: ["bank_accounts"] };
    renderWithClient(<BankAccountsPage />, "/dashboard/bancos");
    expect(await screen.findByText(/não inclui esta tela/u)).toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("acesso ainda carregando: esqueleto, sem leitura", () => {
    accessState.options = { status: "loading" };
    renderWithClient(<BankAccountsPage />, "/dashboard/bancos");
    expect(screen.getByText("Conferindo o seu acesso…")).toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderWithClient(<BankAccountsPage />, "/dashboard/bancos");
    await screen.findByRole("region", { name: "Itaú Empresa" });
    await expectNoAxeViolations(container);
  });
});
