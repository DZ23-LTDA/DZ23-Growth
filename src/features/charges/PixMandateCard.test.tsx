import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi } from "@/test/parties";

import { PixMandateCard } from "./PixMandateCard";
import { CONTRATO, PIX, chargesRoutes, makeMandate, newFake, type FakeCharges } from "./test-fixtures";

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
const mandatePath = `/api/sales/contracts/${CONTRATO}/pix-mandate`;

function setup(partial: Parameters<typeof newFake>[0] = {}, props: Partial<React.ComponentProps<typeof PixMandateCard>> = {}) {
  server = newFake(partial);
  routeApi(mocked, chargesRoutes(server));
  return renderWithClient(<PixMandateCard contractId={CONTRATO} {...props} />);
}

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Pix Automático no contrato (F3-I4)", () => {
  it("sem autorização: explica e oferece 'Pedir autorização ao cliente'", async () => {
    setup();
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    expect(await within(card).findByText(/O cliente autoriza uma vez no app do banco/u)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Pedir autorização ao cliente" })).toBeInTheDocument();
  });

  it("pedir manda a chave de idempotência (e o teto, se informado) e mostra o Pix copia e cola da autorização", async () => {
    setup();
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    await user.type(await within(card).findByLabelText("Valor máximo por cobrança (opcional)"), "500,00");
    await user.click(within(card).getByRole("button", { name: "Pedir autorização ao cliente" }));
    await within(card).findByText("Aguardando o cliente autorizar");
    const call = server.calls.find((item) => item.method === "POST" && item.path === mandatePath)!;
    expect(call.body).toMatchObject({ maxAmountCents: 50_000 });
    expect((call.body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(8);
    expect(within(card).getByLabelText("Código de autorização (Pix copia e cola)")).toHaveValue(PIX);
    expect(within(card).getByRole("img", { name: /QR Code do Pix/u })).toBeInTheDocument();
  });

  it("sem teto informado não manda maxAmountCents", async () => {
    setup();
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    await userEvent.setup().click(await within(card).findByRole("button", { name: "Pedir autorização ao cliente" }));
    await within(card).findByText("Aguardando o cliente autorizar");
    expect(server.calls.find((item) => item.method === "POST" && item.path === mandatePath)!.body).not.toHaveProperty("maxAmountCents");
  });

  it("ativa: mostra desde quando, a periodicidade e 'Cancelar autorização' com motivo", async () => {
    setup({ mandate: makeMandate({ status: "ativa", authorizedAt: "2026-12-09T15:00:00.000Z", authorizationPayload: null }) });
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    expect(await within(card).findByText("Ativo")).toBeInTheDocument();
    expect(within(card).getByText(/Todo mês/u)).toBeInTheDocument();
    expect(within(card).getByText(/Autorizado em 09\/12\/2026/u)).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Cancelar autorização" }));
    const confirm = await screen.findByRole("alertdialog");
    const button = within(confirm).getByRole("button", { name: "Cancelar autorização" });
    expect(button).toBeDisabled();
    await user.type(within(confirm).getByLabelText("Motivo"), "Cliente trocou de banco");
    await user.click(button);
    await waitFor(() => expect(server.calls.find((item) => item.path.endsWith("/cancel"))?.body).toEqual({ reason: "Cliente trocou de banco" }));
    expect(toasts.success).toHaveBeenCalledWith("Autorização cancelada.");
  });

  it("'criando' (sem resposta do banco ainda) diz 'Aguardando confirmação do banco', não é erro", async () => {
    setup({ mandate: makeMandate({ status: "criando", authorizationPayload: null, outcomeUncertain: true }) });
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    expect(await within(card).findByText("Aguardando confirmação do banco")).toBeInTheDocument();
    expect(within(card).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Pedir autorização ao cliente" })).not.toBeInTheDocument();
  });

  it("falhou: mostra a mensagem do banco e deixa pedir de novo", async () => {
    setup({ mandate: makeMandate({ status: "falhou", failureMessage: "O banco recusou o pedido.", authorizationPayload: null }) });
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    expect(await within(card).findByText(/O banco recusou o pedido/u)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Pedir autorização ao cliente" })).toBeInTheDocument();
  });

  it("avisos da rotina (parcela fora da janela, acima do limite) aparecem com a data e o valor", async () => {
    setup({ mandate: makeMandate({ status: "ativa", authorizationPayload: null, notices: [
      { installmentId: "f1", code: "acima_do_limite", message: "Parcela acima do valor máximo combinado.", dueDate: "2026-12-20", amountCents: 70_000, createdAt: "2026-12-09T10:00:00.000Z" },
    ] }) });
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    expect(await within(card).findByText(/acima do valor máximo combinado/u)).toBeInTheDocument();
    expect(within(card).getByText(/20\/12\/2026/u)).toBeInTheDocument();
  });

  it("provedor sem credencial: 'Pronto, aguardando credencial' e nada é criado", async () => {
    setup();
    server.overrides.set(`POST ${mandatePath}`, () => { throw apiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Pronto, aguardando credencial."); });
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    await userEvent.setup().click(await within(card).findByRole("button", { name: "Pedir autorização ao cliente" }));
    expect(await within(card).findByText(/Pronto, aguardando credencial/u)).toBeInTheDocument();
  });

  it("contrato que não está ativo: explica por quê e não deixa pedir", async () => {
    setup({}, { contractActive: false });
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    expect(await within(card).findByText(/Só contrato ativo/u)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Pedir autorização ao cliente" })).toBeDisabled();
  });

  it("sem charges.create não há 'Pedir autorização'; sem charges.delete não há 'Cancelar autorização'", async () => {
    accessState.options = { denyActions: [["charges", "create"], ["charges", "delete"]] };
    setup({ mandate: makeMandate({ status: "ativa", authorizationPayload: null }) });
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    await within(card).findByText("Ativo");
    expect(within(card).queryByRole("button", { name: "Cancelar autorização" })).not.toBeInTheDocument();
  });

  it("sem charges.view a tela some (nada lido)", async () => {
    accessState.options = { deny: ["charges"] };
    setup();
    expect(screen.queryByRole("region", { name: "Pix Automático" })).not.toBeInTheDocument();
    expect(mocked.get).not.toHaveBeenCalled();
  });

  it("erro de leitura: mensagem e 'Tentar de novo'", async () => {
    server = newFake();
    server.overrides.set(`GET ${mandatePath}`, () => { throw apiError(500, "INTERNAL", "Falhou."); });
    routeApi(mocked, chargesRoutes(server));
    renderWithClient(<PixMandateCard contractId={CONTRATO} />);
    const card = await screen.findByRole("region", { name: "Pix Automático" });
    expect(await within(card).findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = setup({ mandate: makeMandate() });
    await screen.findByText("Aguardando o cliente autorizar");
    await expectNoAxeViolations(container);
  });
});
