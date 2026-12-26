import { cleanup, act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import type { PublicQuoteView } from "@/features/quotes/public-api";

import { QuotePublicPage } from "./QuotePublicPage";

const TOKEN = "Q".repeat(40) + "w_-";
const fetchMock = vi.fn<typeof fetch>();

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function view(overrides: Partial<PublicQuoteView> = {}): PublicQuoteView {
  return {
    seller: { name: "Padaria Pão Quente", document: "11.222.333/0001-81", email: "contato@paoquente.test", phone: "(11) 4000-1234", city: "São Paulo", state: "SP" },
    customer: { name: "Maria Silva Comércio" },
    quote: {
      number: 123,
      status: "enviado",
      issueDate: "2026-12-02",
      validUntil: "2026-12-31",
      expiresAt: "2027-01-01T02:59:59.999Z",
      items: [
        { description: "Bolo de chocolate", quantity: "2", unitPriceCents: 45_000, discountCents: 0, totalCents: 90_000 },
        { description: "Salgados (cento)", quantity: "1.5", unitPriceCents: 22_904, discountCents: 1_000, totalCents: 33_356 },
      ],
      totals: { itemsCents: 123_356, discountCents: 0, freightCents: 100, otherCostsCents: 0, totalCents: 123_456 },
      installments: [{ number: 1, dueDate: "2026-12-10", amountCents: 123_456, method: "pix" }],
      notes: "Entrega na portaria.",
      terms: "Preços válidos para pagamento nas condições acima.",
    },
    decision: null,
    ...overrides,
  };
}

const ok = (data: unknown) => json(200, { success: true, data, error: null });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function renderLoaded(data: PublicQuoteView = view()) {
  fetchMock.mockResolvedValueOnce(ok(data));
  const utils = render(<QuotePublicPage token={TOKEN} />);
  await screen.findByRole("heading", { level: 1, name: /Orçamento nº 123/u });
  return utils;
}

function calledUrls(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url));
}

describe("Página pública do orçamento (F2-G9)", () => {
  it("mostra empresa, cliente, itens, totais em reais, validade, condições e rodapé, sem pedir login", async () => {
    const { container } = await renderLoaded();
    expect(screen.getByText("Padaria Pão Quente")).toBeInTheDocument();
    expect(screen.getByText("Maria Silva Comércio")).toBeInTheDocument();
    expect(screen.getByText("Bolo de chocolate")).toBeInTheDocument();
    expect(screen.getAllByText("1,5").length).toBeGreaterThan(0);
    expect(screen.getAllByText("R$ 1.234,56").length).toBeGreaterThan(0);
    expect(screen.getByText(/31\/12\/2026/u)).toBeInTheDocument();
    expect(screen.getByText("Pix")).toBeInTheDocument();
    expect(screen.getByText("Entrega na portaria.")).toBeInTheDocument();
    expect(screen.getByText("Preços válidos para pagamento nas condições acima.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aprovar orçamento" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recusar orçamento" })).toBeInTheDocument();
    expect(screen.queryByText(/entrar|login|senha/iu)).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("R27: o cliente vê os impostos por fora separados do preço", async () => {
    const base = view();
    await renderLoaded(view({ quote: { ...base.quote, totals: { ...base.quote.totals, taxesOnTopCents: 10_629, totalCents: 134_085 } } }));
    expect(screen.getByText("Impostos por fora").nextElementSibling).toHaveTextContent("R$ 106,29");
    expect(screen.getAllByText("R$ 1.340,85").length).toBeGreaterThan(0);
  });

  it("R-R27-B6-04: o cliente vê o ajuste de centavo com o nome certo", async () => {
    const base = view();
    await renderLoaded(view({ quote: { ...base.quote, totals: { ...base.quote.totals, taxesOnTopCents: -1, totalCents: 123_455 } } }));
    expect(screen.getByText("Ajuste de centavo da nota").nextElementSibling).toHaveTextContent(/-R\$\s0,01/u);
    expect(screen.queryByText("Impostos por fora")).toBeNull();
  });

  it("só fala com a rota pública do orçamento: nada de /api/auth/me nem outra rota", async () => {
    await renderLoaded();
    expect(calledUrls()).toHaveLength(1);
    expect(calledUrls()[0]).toMatch(new RegExp(`/api/public/quotes/${TOKEN}$`, "u"));
    expect(calledUrls().some((url) => url.includes("/api/auth"))).toBe(false);
  });

  it("link inválido, vencido ou revogado (404) mostra 'Este link não vale mais' e nenhum botão de decisão", async () => {
    fetchMock.mockResolvedValueOnce(json(404, { success: false, data: null, error: { code: "QUOTE_LINK_NOT_FOUND", message: "Este link de orçamento não está disponível." } }));
    const { container } = render(<QuotePublicPage token={TOKEN} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Este link não vale mais" })).toBeInTheDocument();
    expect(screen.getByText(/Peça um link novo/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Aprovar/u })).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("token mal formado mostra o mesmo estado sem chamar a API", async () => {
    render(<QuotePublicPage token="xyz" />);
    expect(await screen.findByRole("heading", { level: 1, name: "Este link não vale mais" })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aprovar exige nome, envia nome e decisão uma vez só e mostra o agradecimento", async () => {
    const user = userEvent.setup();
    const { container } = await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Aprovar orçamento" }));
    const form = screen.getByRole("form", { name: "Aprovar orçamento" });
    await user.click(within(form).getByRole("button", { name: "Confirmar aprovação" }));
    const name = within(form).getByLabelText(/Seu nome/u);
    expect(await within(form).findByText("Informe seu nome (pelo menos 2 letras).")).toBeInTheDocument();
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveFocus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expectNoAxeViolations(container);

    let resolve!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; }));
    await user.type(name, "Ana Souza");
    const confirm = within(form).getByRole("button", { name: "Confirmar aprovação" });
    await user.click(confirm);
    await user.click(confirm);
    expect(confirm).toBeDisabled();
    await act(async () => {
      resolve(ok({ number: 123, decision: "aprovado", decidedBy: "Ana Souza", decidedAt: "2026-12-02T15:00:00.000Z", status: "aprovado" }));
    });
    expect(await screen.findByText("Obrigado! O orçamento foi aprovado.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(String(url)).toMatch(/\/api\/public\/quotes\/.+\/decision$/u);
    expect(JSON.parse(String(init?.body))).toEqual({ decision: "aprovado", name: "Ana Souza" });
    expect(screen.queryByRole("button", { name: "Aprovar orçamento" })).not.toBeInTheDocument();
  });

  it("recusar leva o comentário e mostra a confirmação da recusa", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Recusar orçamento" }));
    const form = screen.getByRole("form", { name: "Recusar orçamento" });
    await user.type(within(form).getByLabelText(/Seu nome/u), "Ana Souza");
    await user.type(within(form).getByLabelText(/Comentário/u), "Ficou acima do previsto.");
    fetchMock.mockResolvedValueOnce(ok({ number: 123, decision: "recusado", decidedBy: "Ana Souza", decidedAt: "2026-12-02T15:00:00.000Z", status: "recusado" }));
    await user.click(within(form).getByRole("button", { name: "Confirmar recusa" }));
    expect(await screen.findByText("Pronto. O orçamento foi recusado.")).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({ decision: "recusado", name: "Ana Souza", comment: "Ficou acima do previsto." });
  });

  it("cancelar fecha o formulário e devolve o foco ao botão", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    const approve = screen.getByRole("button", { name: "Aprovar orçamento" });
    await user.click(approve);
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aprovar orçamento" })).toHaveFocus();
  });

  it("409 (já respondido) mostra o aviso do servidor e recarrega o orçamento com a resposta registrada", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Aprovar orçamento" }));
    const form = screen.getByRole("form", { name: "Aprovar orçamento" });
    await user.type(within(form).getByLabelText(/Seu nome/u), "Ana Souza");
    fetchMock.mockResolvedValueOnce(json(409, { error: { code: "QUOTE_ALREADY_DECIDED", message: "Este orçamento já recebeu uma resposta. Para mudar, fale com quem enviou o orçamento." } }));
    fetchMock.mockResolvedValueOnce(ok(view({ quote: { ...view().quote, status: "recusado" }, decision: { decision: "recusado", name: "Carlos", decidedAt: "2026-12-02T14:00:00.000Z" } })));
    await user.click(within(form).getByRole("button", { name: "Confirmar aprovação" }));
    expect(await screen.findByText(/já recebeu uma resposta/u)).toBeInTheDocument();
    expect(await screen.findByText(/Recusado por Carlos em 02\/12\/2026/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aprovar orçamento" })).not.toBeInTheDocument();
  });

  it("429 avisa para esperar e mantém o que a pessoa digitou", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Aprovar orçamento" }));
    const form = screen.getByRole("form", { name: "Aprovar orçamento" });
    await user.type(within(form).getByLabelText(/Seu nome/u), "Ana Souza");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "QUOTE_LINK_RATE_LIMITED", message: "Muitas tentativas seguidas. Espere um minuto e tente de novo." } }), { status: 429, headers: { "retry-after": "30" } }));
    await user.click(within(form).getByRole("button", { name: "Confirmar aprovação" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("Muitas tentativas seguidas");
    expect(within(form).getByLabelText(/Seu nome/u)).toHaveValue("Ana Souza");
  });

  it("F2-FIX14: orçamento aprovado pela empresa (sem resposta pelo link) não oferece aprovar nem recusar", async () => {
    await renderLoaded(view({ quote: { ...view().quote, status: "aprovado" } }));
    expect(screen.getByText("Este orçamento já foi aprovado. Para mudar alguma coisa, fale com Padaria Pão Quente.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aprovar orçamento" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Recusar orçamento" })).not.toBeInTheDocument();
  });

  it("F2-FIX14: 409 QUOTE_DECISION_CLOSED (a empresa mudou o orçamento enquanto a página estava aberta) mostra a mensagem e recarrega", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Recusar orçamento" }));
    const form = screen.getByRole("form", { name: "Recusar orçamento" });
    await user.type(within(form).getByLabelText(/Seu nome/u), "Ana Souza");
    fetchMock.mockResolvedValueOnce(json(409, { error: { code: "QUOTE_DECISION_CLOSED", message: "Este orçamento não está mais aguardando a sua resposta (a empresa já o atualizou). Para mudar alguma coisa, fale com quem enviou o orçamento." } }));
    fetchMock.mockResolvedValueOnce(ok(view({ quote: { ...view().quote, status: "aprovado" } })));
    await user.click(within(form).getByRole("button", { name: "Confirmar recusa" }));
    expect(await screen.findByText(/não está mais aguardando a sua resposta/u)).toBeInTheDocument();
    expect(await screen.findByText(/Este orçamento já foi aprovado/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Recusar orçamento" })).not.toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Recusar orçamento" })).not.toBeInTheDocument();
  });

  it("FIX-REV-E: o valor mudou com a página aberta: não aprova, mostra o valor de agora e guarda o nome; a nova resposta vai com a versão nova", async () => {
    const user = userEvent.setup();
    await renderLoaded(view({ quote: { ...view().quote, version: "v1" } }));
    await user.click(screen.getByRole("button", { name: "Aprovar orçamento" }));
    await user.type(screen.getByLabelText(/Seu nome/u), "Ana Souza");
    fetchMock.mockResolvedValueOnce(json(409, { error: { code: "QUOTE_CHANGED", message: "A empresa mudou este orçamento enquanto a página estava aberta. Confira os valores de agora antes de responder." } }));
    fetchMock.mockResolvedValueOnce(ok(view({ quote: { ...view().quote, version: "v2", totals: { ...view().quote.totals, totalCents: 200_000 } } })));
    await user.click(screen.getByRole("button", { name: "Confirmar aprovação" }));
    expect(await screen.findByText(/A empresa mudou este orçamento/u)).toBeInTheDocument();
    expect((await screen.findAllByText(/R\$\s2\.000,00/u)).length).toBeGreaterThan(0);
    await user.click(await screen.findByRole("button", { name: "Aprovar orçamento" }));
    expect(screen.getByLabelText(/Seu nome/u)).toHaveValue("Ana Souza");
    fetchMock.mockResolvedValueOnce(ok({ decision: "aprovado", decidedBy: "Ana Souza", decidedAt: "2026-12-02T14:00:00.000Z" }));
    await user.click(screen.getByRole("button", { name: "Confirmar aprovação" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2));
    const sent = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)) as { version?: string });
    expect(sent.map((body) => body.version)).toEqual(["v1", "v2"]);
  });

  it("orçamento já decidido pelo link mostra quem respondeu e não oferece os botões", async () => {
    await renderLoaded(view({ quote: { ...view().quote, status: "aprovado" }, decision: { decision: "aprovado", name: "Ana Souza", decidedAt: "2026-12-02T15:00:00.000Z" } }));
    expect(screen.getByText(/Aprovado por Ana Souza em 02\/12\/2026/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aprovar orçamento" })).not.toBeInTheDocument();
  });

  it("FUSO-3: o dia da resposta é o da empresa que vende (03:30 UTC de 03/12 ainda é 02/12 em Manaus e já é 03/12 em São Paulo)", async () => {
    const decided = { quote: { ...view().quote, status: "aprovado" as const }, decision: { decision: "aprovado" as const, name: "Ana Souza", decidedAt: "2026-12-03T03:30:00.000Z" } };
    await renderLoaded(view({ ...decided, timeZone: "America/Manaus" }));
    expect(screen.getByText("Aprovado por Ana Souza em 02/12/2026.")).toBeInTheDocument();
    cleanup();
    await renderLoaded(view({ ...decided, timeZone: "America/Sao_Paulo" }));
    expect(screen.getByText("Aprovado por Ana Souza em 03/12/2026.")).toBeInTheDocument();
  });

  it("erro de rede oferece tentar de novo", async () => {
    const user = userEvent.setup();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<QuotePublicPage token={TOKEN} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Não foi possível abrir o orçamento" })).toBeInTheDocument();
    fetchMock.mockResolvedValueOnce(ok(view()));
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("heading", { level: 1, name: /Orçamento nº 123/u })).toBeInTheDocument();
  });

  it("baixa o PDF gerado no navegador, sem nova chamada à API", async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn((_blob: Blob) => "blob:orcamento");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Baixar PDF" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    const blob = createObjectURL.mock.calls[0]![0];
    expect(blob.type).toBe("application/pdf");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });
});
