import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiMock, ok } from "@/test/parties";

import { applySuggestionRequest, errorMessage } from "./api";
import type { Suggestion } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);
const LINE = { id: "aaaaaaaa-0000-4000-8000-000000000001" };

function suggestion(over: Record<string, unknown>): Suggestion {
  return { kind: "baixa_existente", confidence: 0.9, reasons: [], ...over } as unknown as Suggestion;
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  mocked.post.mockResolvedValue(ok({}));
});

describe("FIX-TELAS1 item 18: sugestão sem o que enviar falha na tela, sem chamar o servidor", () => {
  it("baixa existente sem baixa para ligar", async () => {
    await expect(applySuggestionRequest(LINE, suggestion({ kind: "baixa_existente", settlementIds: [] }), "k1")).rejects.toThrow(/Atualize a tela/u);
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("baixa nova e múltipla sem parcelas", async () => {
    await expect(applySuggestionRequest(LINE, suggestion({ kind: "baixa_nova" }), "k1")).rejects.toThrow(/Atualize a tela/u);
    await expect(applySuggestionRequest(LINE, suggestion({ kind: "baixa_multipla", installments: [] }), "k1")).rejects.toThrow(/Atualize a tela/u);
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("transferência sem a outra ponta", async () => {
    await expect(applySuggestionRequest(LINE, suggestion({ kind: "transferencia" }), "k1")).rejects.toThrow(/Atualize a tela/u);
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("sugestão completa continua indo ao servidor com a chave", async () => {
    await applySuggestionRequest(LINE, suggestion({ kind: "baixa_existente", settlementIds: ["s1"] }), "k1");
    expect(mocked.post).toHaveBeenCalledWith("/api/finance/reconciliation/confirm", expect.objectContaining({ settlementIds: ["s1"], idempotencyKey: "k1" }), expect.anything());
  });
});


describe("FIX-TELAS1 item 18: a mensagem chega à pessoa", () => {
  it("errorMessage mostra a mensagem da tela, não a de 'confira a internet'", async () => {
    const error = await applySuggestionRequest(LINE, suggestion({ kind: "transferencia" }), "k1").catch((caught: unknown) => caught);
    expect(errorMessage(error)).toMatch(/Atualize a tela/u);
  });
});
