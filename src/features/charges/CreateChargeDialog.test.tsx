import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { CreateChargeDialog } from "./CreateChargeDialog";
import { LINHA, PARC_A, PIX, PUBLIC_URL, chargesRoutes, newFake, type FakeCharges } from "./test-fixtures";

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

function renderDialog(props: Partial<React.ComponentProps<typeof CreateChargeDialog>> = {}, partial: Parameters<typeof newFake>[0] = {}) {
  server = newFake(partial);
  routeApi(mocked, chargesRoutes(server));
  const onOpenChange = vi.fn();
  const view = renderWithClient(<CreateChargeDialog open onOpenChange={onOpenChange} installmentId={PARC_A} {...props} />);
  return { ...view, onOpenChange };
}

const posts = () => server.calls.filter((call) => call.method === "POST" && call.path.endsWith("/charges"));

beforeEach(() => {
  accessState.options = {};
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Cobrar — escolher e gerar (F3-I4)", () => {
  it("oferece Boleto com Pix, Pix e Link de cartão (até 12x)", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    expect(within(dialog).getByRole("radio", { name: /Boleto com Pix/u })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: /^Pix/u })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: /Link de cartão/u })).toBeInTheDocument();
    expect(within(dialog).getByText(/até 12x/u)).toBeInTheDocument();
  });

  it("sem parcela escolhida, deixa buscar a parcela em aberto e só então gera", async () => {
    renderDialog({ installmentId: undefined });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    const user = userEvent.setup();
    expect(within(dialog).getByRole("button", { name: "Gerar cobrança" })).toBeDisabled();
    await user.click(await within(dialog).findByRole("radio", { name: /Padaria Sol Ltda.*Aluguel do espaço/u }));
    expect(within(dialog).getByRole("button", { name: "Gerar cobrança" })).toBeEnabled();
    expect(server.calls.find((call) => call.path === "/api/finance/titles")?.query).toMatchObject({ direction: "receber" });
  });

  it("boleto com Pix: mostra linha digitável, Pix copia e cola, QR e o link da página pública", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    expect(await within(dialog).findByText("Cobrança gerada")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Linha digitável")).toHaveValue(LINHA);
    expect(within(dialog).getByLabelText("Pix copia e cola")).toHaveValue(PIX);
    expect(within(dialog).getByLabelText("Link da página de pagamento")).toHaveValue(PUBLIC_URL);
    expect(within(dialog).getByRole("img", { name: /QR Code do Pix/u })).toBeInTheDocument();
    const body = posts()[0]!.body as { kind: string; idempotencyKey: string };
    expect(body.kind).toBe("boleto_pix");
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(8);
  });

  it("copiar a linha digitável usa a área de transferência e avisa", async () => {
    renderDialog();
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    await user.click(within(dialog).getByRole("button", { name: "Copiar linha digitável" }));
    expect(write).toHaveBeenCalledWith(LINHA);
    expect(toasts.success).toHaveBeenCalledWith("Linha digitável copiada.");
    await user.click(within(dialog).getByRole("button", { name: "Copiar Pix copia e cola" }));
    expect(write).toHaveBeenCalledWith(PIX);
    expect(toasts.success).toHaveBeenCalledWith("Pix copia e cola copiado.");
  });

  it("se a área de transferência falha, avisa e deixa o texto selecionável", async () => {
    renderDialog();
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("negado"));
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    await user.click(within(dialog).getByRole("button", { name: "Copiar linha digitável" }));
    expect(toasts.error).toHaveBeenCalledWith(expect.stringMatching(/Não foi possível copiar/u));
  });

  it("'Abrir no WhatsApp' usa wa.me com o texto do modelo (primeiro nome, valor, vencimento e link), sem dado pessoal", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    const link = within(dialog).getByRole("link", { name: "Abrir no WhatsApp" });
    const href = link.getAttribute("href")!;
    expect(href.startsWith("https://wa.me/?text=")).toBe(true);
    const text = decodeURIComponent(href.slice("https://wa.me/?text=".length));
    expect(text).toContain("Padaria");
    expect(text).toContain("R$");
    expect(text).toContain("15/12/2026");
    expect(text).toContain(PUBLIC_URL);
    expect(text).not.toMatch(/CNPJ|CPF/u);
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("'Enviar por e-mail' abre o programa de e-mail com assunto e texto (nada é enviado pelo DZ23)", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    const link = within(dialog).getByRole("link", { name: "Enviar por e-mail" });
    expect(link.getAttribute("href")).toMatch(/^mailto:\?subject=.+&body=.+/u);
    expect(decodeURIComponent(link.getAttribute("href")!)).toContain(PUBLIC_URL);
  });

  it("link de cartão: escolhe de 1 a 12 parcelas e manda maxInstallments; mostra o botão do checkout", async () => {
    renderDialog();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await user.click(within(dialog).getByRole("radio", { name: /Link de cartão/u }));
    await user.selectOptions(within(dialog).getByLabelText("Parcelar em até"), "12");
    await user.click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    expect(posts()[0]!.body).toMatchObject({ kind: "cartao_link", maxInstallments: 12 });
    expect(within(dialog).getByRole("link", { name: /Abrir o pagamento no cartão/u })).toHaveAttribute("href", "https://pagar.exemplo.test/checkout/abc");
    expect(within(dialog).queryByLabelText("Linha digitável")).not.toBeInTheDocument();
  });

  it("clique duplo em 'Gerar cobrança' manda uma requisição só", async () => {
    renderDialog();
    let release: () => void = () => undefined;
    server.overrides.set(`POST /api/finance/installments/${PARC_A}/charges`, () => new Promise((resolve) => { release = () => resolve(ok({ charge: server.charges[0] })); }));
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().dblClick(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    expect(posts()).toHaveLength(1);
    release();
    await within(dialog).findByText("Cobrança gerada");
    expect(posts()).toHaveLength(1);
  });

  it("repetir depois de falha de rede usa a MESMA chave de idempotência", async () => {
    renderDialog();
    let first = true;
    server.overrides.set(`POST /api/finance/installments/${PARC_A}/charges`, () => {
      if (first) { first = false; throw new Error("rede caiu"); }
      return ok({ charge: server.charges[0] });
    });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    const user = userEvent.setup();
    await user.click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Sem conexão/u);
    await user.click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    const keys = posts().map((call) => (call.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("provedor sem credencial: o servidor devolve 503, a opção fica desabilitada com 'Pronto, aguardando credencial' e nada é gerado", async () => {
    renderDialog();
    server.overrides.set(`POST /api/finance/installments/${PARC_A}/charges`, () => {
      throw apiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Pronto, aguardando credencial.");
    });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Boleto com Pix/u })).toBeDisabled());
    expect(within(dialog).getAllByText("Pronto, aguardando credencial").length).toBeGreaterThan(0);
    expect(within(dialog).queryByText("Cobrança gerada")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Gerar cobrança" })).toBeDisabled();
  });

  it("com acesso às integrações, o provedor sem credencial já aparece desabilitado ao abrir (sem tentar)", async () => {
    renderDialog({}, { availability: { boleto_pix: false, pix: true, cartao_link: false } });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Boleto com Pix/u })).toBeDisabled());
    expect(within(dialog).getByRole("radio", { name: /Link de cartão/u })).toBeDisabled();
    expect(within(dialog).getByRole("radio", { name: /^Pix/u })).toBeEnabled();
    expect(posts()).toHaveLength(0);
  });

  it("a primeira opção disponível já vem marcada quando a padrão está sem provedor", async () => {
    renderDialog({}, { availability: { boleto_pix: false, pix: true, cartao_link: true } });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: /^Pix/u })).toBeChecked());
  });

  it("FIX-TELAS3: a disponibilidade vem de /api/finance/charges/availability (charges.view) e nunca das integrações", async () => {
    accessState.options = { denyActions: [["settings", "view"]] };
    renderDialog({}, { availability: { boleto_pix: false, pix: true, cartao_link: true } });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Boleto com Pix/u })).toBeDisabled());
    expect(within(dialog).getAllByText("Pronto, aguardando credencial").length).toBeGreaterThan(0);
    expect(server.calls.some((call) => call.path === "/api/finance/charges/availability")).toBe(true);
    expect(server.calls.some((call) => call.path === "/api/integrations/providers")).toBe(false);
  });

  it("FIX-TELAS3: sem charges.view a disponibilidade nem é pedida e nada fica desabilitado de antemão", async () => {
    accessState.options = { denyActions: [["charges", "view"]] };
    renderDialog({}, { availability: { boleto_pix: false, pix: true, cartao_link: true } });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    expect(within(dialog).getByRole("radio", { name: /Boleto com Pix/u })).toBeEnabled();
    expect(server.calls.some((call) => call.path === "/api/finance/charges/availability")).toBe(false);
  });

  it("FIX-TELAS3: cartão sem credencial fica desabilitado e as outras opções seguem liberadas", async () => {
    renderDialog({}, { availability: { boleto_pix: true, pix: true, cartao_link: false } });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Link de cartão/u })).toBeDisabled());
    expect(within(dialog).getByRole("radio", { name: /Boleto com Pix/u })).toBeEnabled();
  });

  it("409 'já tem cobrança ativa' mostra a mensagem do servidor", async () => {
    renderDialog();
    server.overrides.set(`POST /api/finance/installments/${PARC_A}/charges`, () => {
      throw apiError(409, "CHARGE_ALREADY_ACTIVE", "Esta parcela já tem uma cobrança ativa. Use a cobrança existente ou cancele-a antes de gerar outra.");
    });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/já tem uma cobrança ativa/u);
  });

  it("faltam dados do pagador: lista o que falta", async () => {
    renderDialog();
    server.overrides.set(`POST /api/finance/installments/${PARC_A}/charges`, () => {
      throw apiError(422, "CHARGE_PAYER_DATA_REQUIRED", "Faltam dados do pagador para esta cobrança.", { missing: ["document", "email"] });
    });
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(/Faltam dados do pagador/u);
    expect(alert).toHaveTextContent(/CPF ou CNPJ/u);
    expect(alert).toHaveTextContent(/e-mail/u);
  });

  it("'Pronto' fecha e, depois de gerar, avisa quem chamou (invalidação do Financeiro)", async () => {
    const { client } = renderDialog();
    const spy = vi.spyOn(client, "invalidateQueries");
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["finance", "empresa-a"] }));
  });

  it("sem violação de acessibilidade (axe), antes e depois de gerar", async () => {
    const { container } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Cobrar" });
    await expectNoAxeViolations(container);
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Gerar cobrança" }));
    await within(dialog).findByText("Cobrança gerada");
    await expectNoAxeViolations(container);
  });
});
