import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { QuotationForm } from "./QuotationForm";
import { FORNECEDOR_A, FORNECEDOR_B, PRODUTO_ACUCAR, PRODUTO_FARINHA, fakeApi, installFake, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

describe("QuotationForm — nova cotação (F5-F1)", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("G-22: com fornecedor marcado e sem prazo, recusa pelo prazo e não chama o servidor", async () => {
    renderPurchases(<QuotationForm open onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Nova cotação" });
    await within(panel).findByRole("option", { name: "Farinha de trigo" });
    await userEvent.selectOptions(within(panel).getByLabelText("Produto"), PRODUTO_FARINHA);
    await userEvent.type(within(panel).getByLabelText("Quantidade"), "10");
    await userEvent.click(await within(panel).findByRole("checkbox", { name: "Moinho Sul" }));
    await userEvent.click(within(panel).getByRole("button", { name: "Criar cotação" }));
    expect(await within(panel).findByText("Informe até quando os fornecedores podem responder.")).toBeInTheDocument();
    expect(server.count("POST", /\/api\/purchases\/quotations$/u)).toBe(0);
  });

  it("G-23: 390 px — o formulário não usa tabela e cabe sem rolagem lateral", async () => {
    setViewport(390);
    renderPurchases(<QuotationForm open onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Nova cotação" });
    await within(panel).findByRole("checkbox", { name: "Moinho Sul" });
    expect(within(panel).queryByRole("table")).toBeNull();
    await expectNoAxeViolations(document.body);
  });

  it("recusa a cotação sem fornecedor convidado e sem prazo", async () => {
    renderPurchases(<QuotationForm open onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Nova cotação" });
    await within(panel).findByRole("option", { name: "Farinha de trigo" });
    await userEvent.selectOptions(within(panel).getByLabelText("Produto"), PRODUTO_FARINHA);
    await userEvent.type(within(panel).getByLabelText("Quantidade"), "10");
    await userEvent.click(within(panel).getByRole("button", { name: "Criar cotação" }));
    expect(await within(panel).findByText("Convide ao menos um fornecedor.")).toBeInTheDocument();
    expect(server.count("POST", /\/api\/purchases\/quotations$/u)).toBe(0);
  });

  it("cria a cotação com quantidade em milésimos e os fornecedores convidados", async () => {
    const onSaved = vi.fn();
    renderPurchases(<QuotationForm open onOpenChange={vi.fn()} onSaved={onSaved} />);
    const panel = await screen.findByRole("dialog", { name: "Nova cotação" });
    await within(panel).findByRole("option", { name: "Farinha de trigo" });
    await userEvent.selectOptions(within(panel).getByLabelText("Produto"), PRODUTO_FARINHA);
    await userEvent.type(within(panel).getByLabelText("Quantidade"), "10,5");
    await userEvent.click(within(panel).getByRole("button", { name: "Adicionar item" }));
    const products = within(panel).getAllByLabelText("Produto");
    await userEvent.selectOptions(products[1]!, PRODUTO_ACUCAR);
    await userEvent.type(within(panel).getAllByLabelText("Quantidade")[1]!, "4");
    await userEvent.click(await within(panel).findByRole("checkbox", { name: "Moinho Sul" }));
    await userEvent.click(within(panel).getByRole("checkbox", { name: "Granja Leste" }));
    await userEvent.type(within(panel).getByLabelText("Responder até"), "2026-12-28");
    await userEvent.click(within(panel).getByRole("button", { name: "Criar cotação" }));
    await waitFor(() => expect(server.count("POST", /\/api\/purchases\/quotations$/u)).toBe(1));
    const body = server.last("POST", /\/api\/purchases\/quotations$/u)?.arg as { items: unknown[]; supplierPartyIds: string[]; dueOn: string; idempotencyKey: string };
    expect(body.items).toEqual([{ productId: PRODUTO_FARINHA, qtyMilli: 10500 }, { productId: PRODUTO_ACUCAR, qtyMilli: 4000 }]);
    expect([...body.supplierPartyIds].sort()).toEqual([FORNECEDOR_A, FORNECEDOR_B].sort());
    expect(body.dueOn).toBe("2026-12-28");
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it("não tem violações de acessibilidade", async () => {
    renderPurchases(<QuotationForm open onOpenChange={vi.fn()} />);
    const panel = await screen.findByRole("dialog", { name: "Nova cotação" });
    await within(panel).findByRole("checkbox", { name: "Moinho Sul" });
    await expectNoAxeViolations(document.body);
  });
});
