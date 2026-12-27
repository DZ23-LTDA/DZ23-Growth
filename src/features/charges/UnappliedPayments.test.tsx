import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { financeKeys } from "@/features/finance/keys";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { UnappliedPayments } from "./UnappliedPayments";
import { CHARGE_ATIVA, PARC_A, UNAPPLIED_1, chargesRoutes, makeUnapplied, newFake, type FakeCharges } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let server: FakeCharges;

function setup(partial: Parameters<typeof newFake>[0] = { unapplied: [makeUnapplied()] }) {
  server = newFake(partial);
  routeApi(mocked, chargesRoutes(server));
  return renderWithClient(<UnappliedPayments />);
}

beforeEach(() => {
  accessState.options = {};
  setViewport(1280);
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Pagamentos que não acharam título (F3-I4)", () => {
  it("lista o pagamento com o valor, a data e o motivo em palavras simples", async () => {
    setup();
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    expect(within(item).getByText(/08\/12\/2026/u)).toBeInTheDocument();
    expect(within(item).getByText(/A parcela já estava paga/u)).toBeInTheDocument();
  });

  it("mostra as três resoluções: aplicar em outra parcela, devolver ao cliente, deixar como crédito", async () => {
    setup();
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    await userEvent.setup().click(within(item).getByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver pagamento" });
    expect(within(dialog).getByRole("radio", { name: /Aplicar em outra parcela/u })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: /Devolvido ao cliente/u })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: /Deixar como crédito do cliente/u })).toBeInTheDocument();
  });

  it("devolver ao cliente manda a resolução e a observação; some da lista de pendentes e revalida o Financeiro", async () => {
    const { client } = setup();
    client.setQueryData(financeKeys.titles("empresa-a"), { items: [] });
    const user = userEvent.setup();
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    await user.click(within(item).getByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver pagamento" });
    await user.click(within(dialog).getByRole("radio", { name: /Devolvido ao cliente/u }));
    await user.type(within(dialog).getByLabelText("Observação (opcional)"), "Pix devolvido hoje");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(server.calls.find((call) => call.path === `/api/finance/unapplied-payments/${UNAPPLIED_1}/resolve`)?.body).toEqual({ resolution: "devolvido_ao_cliente", note: "Pix devolvido hoje" }));
    expect(toasts.success).toHaveBeenCalledWith("Pagamento resolvido.");
    await waitFor(() => expect(screen.queryByRole("article", { name: /R\$\s*250,00/u })).not.toBeInTheDocument());
    expect(client.getQueryState(financeKeys.titles("empresa-a"))?.isInvalidated).toBe(true);
  });

  it("aplicar em outra parcela pede a parcela (busca nas contas a receber em aberto) e manda o installmentId", async () => {
    setup();
    const user = userEvent.setup();
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    await user.click(within(item).getByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver pagamento" });
    await user.click(within(dialog).getByRole("radio", { name: /Aplicar em outra parcela/u }));
    expect(within(dialog).getByRole("button", { name: "Confirmar" })).toBeDisabled();
    await user.click(await within(dialog).findByRole("radio", { name: /Padaria Sol Ltda.*Aluguel do espaço/u }));
    await user.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(server.calls.find((call) => call.path.endsWith("/resolve"))?.body).toEqual({ resolution: "aplicar_em_outra_parcela", installmentId: PARC_A }));
  });

  it("pagamento de uma segunda cobrança: diz de onde veio e sugere a parcela certa; só a confirmação da pessoa aplica", async () => {
    setup({ unapplied: [makeUnapplied({ chargeId: CHARGE_ATIVA.id, installmentId: PARC_A, reason: "cobranca_encerrada" })] });
    const user = userEvent.setup();
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    expect(await within(item).findByText("Veio da cobrança de Padaria Sol Ltda: Aluguel do espaço, parcela 1 de 3")).toBeInTheDocument();
    expect(within(item).getByText(/segunda cobrança da mesma parcela/u)).toBeInTheDocument();
    await user.click(within(item).getByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver pagamento" });
    await user.click(within(dialog).getByRole("radio", { name: /Aplicar em outra parcela/u }));
    expect(await within(dialog).findByRole("radio", { name: /Sugerida: é a parcela desta cobrança/u })).toBeChecked();
    expect(server.calls.some((call) => call.method === "POST")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(server.calls.find((call) => call.path.endsWith("/resolve"))?.body).toEqual({ resolution: "aplicar_em_outra_parcela", installmentId: PARC_A }));
  });

  it("quem não vê cobranças resolve o pagamento sem a origem, e nada é perguntado a mais", async () => {
    accessState.options = { denyActions: [["charges", "view"]] };
    setup({ unapplied: [makeUnapplied({ chargeId: CHARGE_ATIVA.id, installmentId: PARC_A })] });
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    expect(within(item).queryByText(/Veio da cobrança/u)).not.toBeInTheDocument();
    expect(server.calls.some((call) => call.path === "/api/finance/charges")).toBe(false);
  });

  it("422 da regra (valor acima do devido) mostra a mensagem do servidor e deixa tentar de novo", async () => {
    setup();
    server.overrides.set(`POST /api/finance/unapplied-payments/${UNAPPLIED_1}/resolve`, () => {
      throw apiError(422, "UNAPPLIED_AMOUNT_EXCEEDS_DUE", "O pagamento é maior do que o que falta nesta parcela.");
    });
    const user = userEvent.setup();
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    await user.click(within(item).getByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver pagamento" });
    await user.click(within(dialog).getByRole("radio", { name: /Deixar como crédito do cliente/u }));
    await user.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/maior do que o que falta/u);
    expect(within(dialog).getByRole("button", { name: "Confirmar" })).toBeEnabled();
  });

  it("clique duplo em Confirmar manda uma requisição só", async () => {
    setup();
    let release: () => void = () => undefined;
    server.overrides.set(`POST /api/finance/unapplied-payments/${UNAPPLIED_1}/resolve`, () => new Promise((resolve) => { release = () => resolve({ success: true, data: { unappliedPayment: server.unapplied[0] } }); }));
    const user = userEvent.setup();
    const item = await screen.findByRole("article", { name: /R\$\s*250,00/u });
    await user.click(within(item).getByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver pagamento" });
    await user.click(within(dialog).getByRole("radio", { name: /Devolvido ao cliente/u }));
    await user.dblClick(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(server.calls.filter((call) => call.path.endsWith("/resolve"))).toHaveLength(1);
    release();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Resolver pagamento" })).not.toBeInTheDocument());
    expect(server.calls.filter((call) => call.path.endsWith("/resolve"))).toHaveLength(1);
  });

  it("sem pendências: diz que está tudo em dia", async () => {
    setup({ unapplied: [] });
    expect(await screen.findByText("Nenhum pagamento sem título")).toBeInTheDocument();
  });

  it("sem finance_receivables.approve não há 'Resolver' e a tela explica a quem pedir", async () => {
    accessState.options = { denyActions: [["finance_receivables", "approve"]] };
    setup();
    expect(await screen.findByText(/Peça a quem aprova os recebimentos/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resolver" })).not.toBeInTheDocument();
  });

  it("390 px sem rolagem horizontal do conteúdo e sem violação de acessibilidade (axe)", async () => {
    setViewport(390);
    const { container } = setup();
    await screen.findByRole("article", { name: /R\$\s*250,00/u });
    await expectNoAxeViolations(container);
  });
});
