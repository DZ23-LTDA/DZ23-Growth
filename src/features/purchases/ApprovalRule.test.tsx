import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { ApprovalRuleDialog } from "./ApprovalRuleDialog";
import { apiError, fakeApi, installFake, newFake, renderPurchases, type FakePurchases } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = fakeApi(api);
let server: FakePurchases;

function renderDialog(onOpenChange = vi.fn()) {
  return renderPurchases(<ApprovalRuleDialog open onOpenChange={onOpenChange} />);
}

describe("P-d: ApprovalRuleDialog — configurar a alçada de aprovação de compras", () => {
  beforeEach(() => {
    server = newFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("P-d: sem alçada, cria a primeira com a versão 0 e os valores em centavos", async () => {
    const onOpenChange = vi.fn();
    renderDialog(onOpenChange);
    const dialog = await screen.findByRole("dialog", { name: "Alçada de aprovação" });
    expect(await within(dialog).findByText(/Sem alçada configurada/u)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("A partir de (valor do pedido)"), "5.000,00");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Quem criou o pedido não aprova/u }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar alçada" }));
    await waitFor(() => expect(server.count("PUT", /\/api\/purchases\/approval-rule$/u)).toBe(1));
    expect(server.last("PUT", /\/api\/purchases\/approval-rule$/u)?.arg).toEqual({ minTotalCents: 500000, requireDifferentApprover: true, active: true, expectedVersion: 0 });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("P-d: com alçada salva, abre com os valores e manda a versão que a pessoa viu", async () => {
    server.rule = { id: "r1", minTotalCents: 250000, requireDifferentApprover: true, active: true, version: 3 };
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Alçada de aprovação" });
    const value = await within(dialog).findByLabelText("A partir de (valor do pedido)");
    await waitFor(() => expect(value).toHaveValue("2500,00"));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Alçada ligada/u }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar alçada" }));
    await waitFor(() => expect(server.count("PUT", /\/api\/purchases\/approval-rule$/u)).toBe(1));
    expect(server.last("PUT", /\/api\/purchases\/approval-rule$/u)?.arg).toEqual({ minTotalCents: 250000, requireDifferentApprover: true, active: false, expectedVersion: 3 });
  });

  it("P-d: valor inválido é recusado com o motivo e nada vai ao servidor", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Alçada de aprovação" });
    await within(dialog).findByText(/Sem alçada configurada/u);
    await userEvent.type(within(dialog).getByLabelText("A partir de (valor do pedido)"), "abc");
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar alçada" }));
    expect(await within(dialog).findByText("Use o formato 1.234,50.")).toBeInTheDocument();
    expect(server.count("PUT", /approval-rule$/u)).toBe(0);
  });

  it("P-d: outra pessoa mudou a alçada (409): explica e deixa carregar de novo", async () => {
    server.failNext("PUT", /approval-rule$/u, apiError(409, "PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE", "A alçada mudou: recarregue e tente de novo."));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Alçada de aprovação" });
    await within(dialog).findByText(/Sem alçada configurada/u);
    await userEvent.type(within(dialog).getByLabelText("A partir de (valor do pedido)"), "100,00");
    await userEvent.click(within(dialog).getByRole("button", { name: "Salvar alçada" }));
    expect(await within(dialog).findByText("A alçada mudou: recarregue e tente de novo.")).toBeInTheDocument();
    const before = server.count("GET", /approval-rule$/u);
    await userEvent.click(within(dialog).getByRole("button", { name: "Carregar a alçada de novo" }));
    await waitFor(() => expect(server.count("GET", /approval-rule$/u)).toBeGreaterThan(before));
  });

  it("P-d: perfil \"só os seus\" (403 ACCESS_OWN_ONLY) vê o motivo em vez do formulário", async () => {
    server.failAlways("GET", /approval-rule$/u, apiError(403, "ACCESS_OWN_ONLY", "A alçada é da empresa inteira."));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Alçada de aprovação" });
    expect(await within(dialog).findByText(/A alçada vale para a empresa inteira/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Salvar alçada" })).toBeNull();
  });

  it("P-d: 390 px e axe", async () => {
    setViewport(390);
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Alçada de aprovação" });
    await within(dialog).findByText(/Sem alçada configurada/u);
    expect(within(dialog).queryByRole("table")).toBeNull();
    await expectNoAxeViolations(document.body);
  });
});
