import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LINHA, PIX, TOKEN } from "@/features/charges/test-fixtures";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import ChargePublicPageDefault, { ChargePublicPage } from "./ChargePublicPage";

const VIEW = {
  companyName: "Padaria Sol Ltda",
  payerFirstName: "Maria",
  description: "Aluguel do espaço",
  amountCents: 40_000,
  dueDate: "2026-12-15",
  status: "ativa",
  pixCopiaECola: PIX,
  linhaDigitavel: LINHA,
  checkoutUrl: "https://pagar.exemplo.test/checkout/abc",
};

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }));
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setViewport(1280);
  fetchMock = vi.fn(() => respond(200, { success: true, data: VIEW }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Página pública de pagamento (F3-I4)", () => {
  it("a página padrão é a mesma exportada pelo nome", () => {
    expect(ChargePublicPageDefault).toBe(ChargePublicPage);
  });

  it("mostra empresa, primeiro nome, descrição, valor, vencimento, QR, Pix copia e cola e linha digitável", async () => {
    render(<ChargePublicPage token={TOKEN} />);
    expect(await screen.findByRole("heading", { name: /Olá, Maria/u })).toBeInTheDocument();
    expect(screen.getByText("Padaria Sol Ltda")).toBeInTheDocument();
    expect(screen.getByText("Aluguel do espaço")).toBeInTheDocument();
    expect(screen.getByText(/R\$\s*400,00/u)).toBeInTheDocument();
    expect(screen.getByText(/15\/12\/2026/u)).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /QR Code do Pix/u })).toBeInTheDocument();
    expect(screen.getByLabelText("Pix copia e cola")).toHaveValue(PIX);
    expect(screen.getByLabelText("Linha digitável")).toHaveValue(LINHA);
    expect(screen.getByRole("link", { name: /Pagar com cartão/u })).toHaveAttribute("href", "https://pagar.exemplo.test/checkout/abc");
    expect(screen.getByRole("link", { name: /Pagar com cartão/u })).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("não mostra CPF, CNPJ, e-mail, telefone nem endereço, mesmo que venham no payload (FIX-TELAS2 item 7)", async () => {
    // Fixture com dado pessoal em campos extras: prova que a tela só mostra o que o contrato público prevê.
    const comDadosPessoais = {
      ...VIEW,
      payerDocument: "123.456.789-09",
      payerCpf: "12345678909",
      payerEmail: "maria.pessoal@exemplo.test",
      payerPhone: "(11) 98888-7777",
      payerAddress: "Rua das Flores, 123 - Bairro Secreto",
      payerLastName: "Sobrenome-Reservado",
    };
    fetchMock.mockImplementation(() => respond(200, { success: true, data: comDadosPessoais }));
    render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    const text = document.body.textContent ?? "";
    for (const segredo of ["123.456.789-09", "12345678909", "maria.pessoal@exemplo.test", "98888-7777", "Rua das Flores", "Bairro Secreto", "Sobrenome-Reservado"]) {
      expect(text, segredo).not.toContain(segredo);
    }
    expect(text).not.toMatch(/CPF|CNPJ/u);
    expect(text).not.toMatch(/@/u);
    expect(document.body.innerHTML).not.toContain("maria.pessoal");
  });

  describe("FIX-TELAS2 item 8: o link do cartão só vale com https (http só em localhost)", () => {
    const withCheckout = async (checkoutUrl: string) => {
      fetchMock.mockImplementation(() => respond(200, { success: true, data: { ...VIEW, checkoutUrl } }));
      render(<ChargePublicPage token={TOKEN} />);
      await screen.findByRole("heading", { name: /Olá, Maria/u });
    };

    it.each(["javascript:alert(1)", "data:text/html,<b>x</b>", "http://pagar.exemplo.test/checkout", "//pagar.exemplo.test/x", "ftp://pagar.exemplo.test/x", "não é url"])("%s: esconde o botão do cartão", async (url) => {
      await withCheckout(url);
      expect(screen.queryByRole("link", { name: /Pagar com cartão/u })).toBeNull();
      expect(screen.queryByText("Pagar no cartão")).toBeNull();
      expect(screen.getByLabelText("Pix copia e cola")).toBeInTheDocument();
    });

    it.each(["https://pagar.exemplo.test/checkout/abc", "http://localhost:5173/checkout/abc", "http://127.0.0.1/checkout"])("%s: mostra o botão", async (url) => {
      await withCheckout(url);
      expect(screen.getByRole("link", { name: /Pagar com cartão/u })).toHaveAttribute("href", url);
    });
  });

  it("busca só a rota pública, sem cookie, sem referência e sem cache (não usa o cliente do app)", async () => {
    render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`/api/public/charges/${TOKEN}`);
    expect(url).not.toContain("/api/auth");
    expect(init).toMatchObject({ method: "GET", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
  });

  it("copiar o Pix e a linha usa a área de transferência e avisa", async () => {
    render(<ChargePublicPage token={TOKEN} />);
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    await user.click(screen.getByRole("button", { name: "Copiar Pix copia e cola" }));
    expect(write).toHaveBeenCalledWith(PIX);
    await user.click(screen.getByRole("button", { name: "Copiar linha digitável" }));
    expect(write).toHaveBeenCalledWith(LINHA);
    expect(await screen.findByText("Linha digitável copiada.")).toBeInTheDocument();
  });

  it("cobrança paga: 'Pagamento recebido. Obrigado!' e some todo meio de pagar", async () => {
    fetchMock.mockImplementation(() => respond(200, { success: true, data: { ...VIEW, status: "paga", pixCopiaECola: null, linhaDigitavel: null, checkoutUrl: null } }));
    render(<ChargePublicPage token={TOKEN} />);
    expect(await screen.findByText("Pagamento recebido. Obrigado!")).toBeInTheDocument();
    expect(screen.queryByLabelText("Pix copia e cola")).not.toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /QR Code/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /cartão/u })).not.toBeInTheDocument();
  });

  it("cobrança vencida/expirada e cancelada dizem o que fazer, sem meios de pagar", async () => {
    fetchMock.mockImplementation(() => respond(200, { success: true, data: { ...VIEW, status: "expirada", pixCopiaECola: null, linhaDigitavel: null, checkoutUrl: null } }));
    const { unmount } = render(<ChargePublicPage token={TOKEN} />);
    expect(await screen.findByText(/Esta cobrança venceu/u)).toBeInTheDocument();
    unmount();
    fetchMock.mockImplementation(() => respond(200, { success: true, data: { ...VIEW, status: "cancelada", pixCopiaECola: null, linhaDigitavel: null, checkoutUrl: null } }));
    render(<ChargePublicPage token={TOKEN} />);
    expect(await screen.findByText(/Esta cobrança foi cancelada/u)).toBeInTheDocument();
  });

  it("link inexistente (404) ou token com formato errado: a mesma mensagem, sem ir à rede no segundo caso", async () => {
    fetchMock.mockImplementation(() => respond(404, { success: false, error: { code: "CHARGE_NOT_FOUND", message: "Cobrança não encontrada." } }));
    const { unmount } = render(<ChargePublicPage token={TOKEN} />);
    expect(await screen.findByRole("heading", { name: "Este link não está disponível" })).toBeInTheDocument();
    unmount();
    fetchMock.mockClear();
    render(<ChargePublicPage token="curto" />);
    expect(await screen.findByRole("heading", { name: "Este link não está disponível" })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("muitas tentativas (429): pede para aguardar e deixa tentar de novo", async () => {
    fetchMock.mockImplementationOnce(() => respond(429, { success: false, error: { code: "CHARGE_LINK_RATE_LIMITED", message: "Muitas tentativas. Aguarde um minuto e abra o link de novo." } }, { "retry-after": "60" }));
    render(<ChargePublicPage token={TOKEN} />);
    expect(await screen.findByText(/Muitas tentativas/u)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("heading", { name: /Olá, Maria/u })).toBeInTheDocument();
  });

  it("sem conexão: mensagem e 'Tentar de novo'", async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError("Failed to fetch")));
    render(<ChargePublicPage token={TOKEN} />);
    expect(await screen.findByText(/Sem conexão com o servidor/u)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("heading", { name: /Olá, Maria/u })).toBeInTheDocument();
  });

  it("'Já paguei' confere de novo e vira 'Pagamento recebido' quando o banco confirmou", async () => {
    render(<ChargePublicPage token={TOKEN} />);
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    fetchMock.mockImplementation(() => respond(200, { success: true, data: { ...VIEW, status: "paga", pixCopiaECola: null, linhaDigitavel: null, checkoutUrl: null } }));
    await user.click(screen.getByRole("button", { name: "Já paguei: conferir" }));
    expect(await screen.findByText("Pagamento recebido. Obrigado!")).toBeInTheDocument();
  });

  it("enquanto aguarda pagamento, confere sozinha a cada 30 segundos e para quando paga", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    fetchMock.mockImplementation(() => respond(200, { success: true, data: { ...VIEW, status: "paga", pixCopiaECola: null, linhaDigitavel: null, checkoutUrl: null } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    await waitFor(() => expect(screen.getByText("Pagamento recebido. Obrigado!")).toBeInTheDocument());
    const calls = fetchMock.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it("FIX-TELAS2 item 9: falha de rede no 'Já paguei' mantém a tela pronta (QR e meios) e só avisa que não deu para conferir", async () => {
    render(<ChargePublicPage token={TOKEN} />);
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    fetchMock.mockImplementation(() => Promise.reject(new TypeError("offline")));
    await user.click(screen.getByRole("button", { name: "Já paguei: conferir" }));
    expect(await screen.findByText("Não deu para conferir agora. Tente de novo em instantes.")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /QR Code do Pix/u })).toBeInTheDocument();
    expect(screen.getByLabelText("Pix copia e cola")).toHaveValue(PIX);
    expect(screen.getByRole("button", { name: "Já paguei: conferir" })).toBeEnabled();
  });

  it("FIX-TELAS2 item 9: a conferência automática que falha não derruba a tela; quando volta, o aviso some", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    fetchMock.mockImplementation(() => respond(503, { error: { code: "X", message: "Indisponível" } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(await screen.findByText("Não deu para conferir agora. Tente de novo em instantes.")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /QR Code do Pix/u })).toBeInTheDocument();
    fetchMock.mockImplementation(() => respond(200, { success: true, data: VIEW }));
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    await waitFor(() => expect(screen.queryByText("Não deu para conferir agora. Tente de novo em instantes.")).toBeNull());
  });

  it("FIX-TELAS2 item 9: se o link deixou de existir (404), a tela muda para 'não está disponível'", async () => {
    render(<ChargePublicPage token={TOKEN} />);
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    fetchMock.mockImplementation(() => respond(404, { error: { code: "CHARGE_NOT_FOUND" } }));
    await user.click(screen.getByRole("button", { name: "Já paguei: conferir" }));
    expect(await screen.findByText("Este link não está disponível")).toBeInTheDocument();
  });

  it("sem login: não há menu do app, nem link para dentro do sistema; avisa que o link é só do cliente", async () => {
    render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.getByText(/Este link é só seu/u)).toBeInTheDocument();
    await waitFor(() => expect(document.title).toBe("Pagamento — Padaria Sol Ltda"));
  });

  it("sem violação de acessibilidade (axe) em desktop, em 390 px e quando paga", async () => {
    const { container, unmount } = render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    await expectNoAxeViolations(container);
    unmount();
    setViewport(390);
    const mobile = render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    await expectNoAxeViolations(mobile.container);
    mobile.unmount();
    fetchMock.mockImplementation(() => respond(200, { success: true, data: { ...VIEW, status: "paga", pixCopiaECola: null, linhaDigitavel: null, checkoutUrl: null } }));
    const paid = render(<ChargePublicPage token={TOKEN} />);
    await screen.findByText("Pagamento recebido. Obrigado!");
    await expectNoAxeViolations(paid.container);
  });

  it("390 px: o conteúdo cabe em uma coluna (campos e QR sem largura fixa maior que a tela)", async () => {
    setViewport(390);
    render(<ChargePublicPage token={TOKEN} />);
    await screen.findByRole("heading", { name: /Olá, Maria/u });
    const qr = screen.getByRole("img", { name: /QR Code do Pix/u });
    expect(qr.getAttribute("width") ?? "").not.toMatch(/^\d{4,}$/u);
    expect(qr.getAttribute("class")).toContain("max-w-full");
  });
});
