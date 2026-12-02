import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { API_URL } from "@/config/runtime";

import { PublicQuoteError, fetchPublicQuote, isQuoteToken, sendPublicQuoteDecision } from "./public-api";

const TOKEN = "A".repeat(40) + "b_-";
const fetchMock = vi.fn<typeof fetch>();

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("API pública do orçamento (F2-G9)", () => {
  it("reconhece só o formato do token da C9 (43 caracteres base64url)", () => {
    expect(isQuoteToken(TOKEN)).toBe(true);
    expect(isQuoteToken("curto")).toBe(false);
    expect(isQuoteToken(`${"A".repeat(42)}=`)).toBe(false);
  });

  it("lê o orçamento sem cookie, sem referência e sem cache, e desembrulha o envelope", async () => {
    fetchMock.mockResolvedValue(json(200, { success: true, data: { quote: { number: 1 } }, error: null }));
    const view = await fetchPublicQuote(TOKEN);
    expect(view).toEqual({ quote: { number: 1 } });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${API_URL}/api/public/quotes/${TOKEN}`);
    expect(init).toMatchObject({ method: "GET", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
  });

  it("token mal formado nem chega à rede: é o mesmo 'link não encontrado'", async () => {
    await expect(fetchPublicQuote("nao-e-token")).rejects.toMatchObject({ status: 404, code: "QUOTE_LINK_NOT_FOUND" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("404 vira QUOTE_LINK_NOT_FOUND com a mensagem do servidor", async () => {
    fetchMock.mockResolvedValue(json(404, { success: false, data: null, error: { code: "QUOTE_LINK_NOT_FOUND", message: "Este link de orçamento não está disponível." } }));
    const error = await fetchPublicQuote(TOKEN).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PublicQuoteError);
    expect(error).toMatchObject({ status: 404, code: "QUOTE_LINK_NOT_FOUND", message: "Este link de orçamento não está disponível." });
  });

  it("envia a decisão com nome e comentário aparados e devolve o resultado", async () => {
    fetchMock.mockResolvedValue(json(200, { success: true, data: { number: 1, decision: "aprovado", decidedBy: "Ana", decidedAt: "2026-12-02T12:00:00.000Z", status: "aprovado" } }));
    const result = await sendPublicQuoteDecision(TOKEN, { decision: "aprovado", name: "  Ana  ", comment: "   " });
    expect(result.decision).toBe("aprovado");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${API_URL}/api/public/quotes/${TOKEN}/decision`);
    expect(init).toMatchObject({ method: "POST", credentials: "omit", referrerPolicy: "no-referrer" });
    expect(JSON.parse(String(init?.body))).toEqual({ decision: "aprovado", name: "Ana" });
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
  });

  it("409 de decisão repetida e 429 com Retry-After chegam com código e espera", async () => {
    fetchMock.mockResolvedValueOnce(json(409, { error: { code: "QUOTE_ALREADY_DECIDED", message: "Este orçamento já recebeu uma resposta." } }));
    await expect(sendPublicQuoteDecision(TOKEN, { decision: "recusado", name: "Ana", comment: "caro" }))
      .rejects.toMatchObject({ status: 409, code: "QUOTE_ALREADY_DECIDED" });
    fetchMock.mockResolvedValueOnce(json(429, { error: { code: "QUOTE_LINK_RATE_LIMITED", message: "Muitas tentativas seguidas." } }, { "retry-after": "42" }));
    await expect(fetchPublicQuote(TOKEN)).rejects.toMatchObject({ status: 429, code: "QUOTE_LINK_RATE_LIMITED", retryAfterSeconds: 42 });
  });

  it("queda de rede e resposta sem JSON viram erro com próxima ação", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(fetchPublicQuote(TOKEN)).rejects.toMatchObject({ status: 0, code: "NETWORK_ERROR" });
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 502 }));
    await expect(fetchPublicQuote(TOKEN)).rejects.toMatchObject({ status: 502, code: "UNEXPECTED_ERROR" });
  });
});
