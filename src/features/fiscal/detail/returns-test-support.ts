/**
 * F4-E4 — apoio dos testes da devolução e da complementar: saldo, prévias e notas SINTETICAS e um "servidor" falso por
 * caminho que embrulha o do detalhe (`detailRoutes`). Os valores da prévia são do servidor falso e propositalmente diferentes
 * de quantidade × preço: o teste confere que a tela mostra o que veio e devolve o `previewHash` das quantidades na tela.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import { detailRoutes, makeDetail, type DetailFake } from "./detail-test-support";

import type { ComplementaryInput, ComplementaryPreview, HeldReturn, RelatedReturns, ReturnLine, ReturnPreview } from "./returns-api";

export const RETURN_RULE_NAME = "Devolução de venda SINTETICO";
export const RETURN_DOCUMENT_ID = "nota-devolucao-1";

/** Hash da prévia que muda com as quantidades (o teste vê se a tela manda o hash do que está na tela). */
export const returnHashFor = (lines: readonly ReturnLine[]): string =>
  `${"a".repeat(40)}${lines.map((line) => `${line.itemId}=${line.quantity}`).join(";").length.toString().padStart(4, "0")}${lines.map((line) => line.quantity.replace(".", "")).join("").padStart(20, "0").slice(-20)}`;
export const complementaryHashFor = (input: ComplementaryInput): string => `${"b".repeat(48)}${String(input.amountCents).padStart(16, "0")}`;

export function makeRelated(overrides: Partial<RelatedReturns> = {}): RelatedReturns {
  return {
    items: [],
    balance: [
      { itemId: "linha-1", description: "Mesa SINTETICA", invoiced: "5", returned: "1", available: "4" },
      { itemId: "linha-2", description: "Cadeira SINTETICA", invoiced: "2", returned: "0", available: "2" },
    ],
    balanceUnavailable: null,
    ...overrides,
  };
}

/** R27: devolução guardada, à espera da nota. Os textos são do servidor. */
export function makeHeld(overrides: Partial<HeldReturn> = {}): HeldReturn {
  return {
    requestId: "pedido-guardado-1", taskId: "tarefa-SINTETICA", heldAt: "2027-01-15T12:00:00.000Z", amountCents: 30_000, settledByHandCents: 0, waiting: true, undone: null,
    done: ["Pedido guardado, no valor de R$ 300,00.", "R$ 300,00 já entraram no financeiro."], missing: ["Conferir a mercadoria em Estoque.", "Emitir a nota de devolução."],
    ...overrides,
  };
}

export interface ReturnsFake {
  related: RelatedReturns;
  /** Valor da nota de devolução que o servidor falso devolve na prévia. */
  previewDocumentCents: number;
  /** A última devolução não soma o que o cliente pagou. */
  closing?: ReturnPreview["closing"];
  handDiscountCents?: number;
  capability: { available: boolean; reason: string | null };
}

export function newReturnsFake(partial: Partial<ReturnsFake> = {}): ReturnsFake {
  return { related: partial.related ?? makeRelated(), previewDocumentCents: partial.previewDocumentCents ?? 12_345, capability: partial.capability ?? { available: true, reason: null } };
}

function base(fake: ReturnsFake, hash: string) {
  return {
    previewHash: hash, factDate: "2026-12-20",
    original: { source: "emitida" as const, documentId: "doc", accessKey: "35261211222333000181550010000001231000001230", model: "nfe" },
    operationRule: { id: "regra-devolucao", name: RETURN_RULE_NAME, version: 1 },
    capability: fake.capability,
    consequences: ["Sai uma NF-e de devolução referenciando a chave da nota original.", "O financeiro abate o título aberto ou registra o crédito do cliente."],
  };
}

export function returnRoutes(detail: DetailFake, fake: ReturnsFake): ApiRoutes {
  const inner = detailRoutes(detail);
  const mine = (path: string) => path.startsWith(`/api/fiscal/v2/documents/${detail.detail.id}/`);
  return {
    get: (path, arg) => {
      if (mine(path) && path.endsWith("/returns")) return ok(fake.related);
      return inner.get!(path, arg);
    },
    post: (path, arg) => {
      if (!mine(path) || !/\/(returns|complementary)(\/preview)?$/u.test(path)) return inner.post!(path, arg);
      detail.bodies.push({ method: "POST", path, body: arg });
      const forced = detail.forced.get(`POST ${path}`);
      if (forced) return forced();
      if (path.endsWith("/returns/preview")) {
        const { lines } = arg as { lines: ReturnLine[] };
        for (const line of lines) {
          const saldo = fake.related.balance?.find((item) => item.itemId === line.itemId);
          if (!saldo || Number(line.quantity) > Number(saldo.available)) {
            throw apiError(409, "FISCAL_RETURN_EXCEEDS_ORIGINAL", "A quantidade devolvida passa do que foi faturado (somando as devoluções anteriores). Reduza a quantidade.");
          }
        }
        const preview: ReturnPreview = {
          ...base(fake, returnHashFor(lines)),
          ...(fake.handDiscountCents ? { handDiscountCents: fake.handDiscountCents } : {}),
          ...(fake.closing ? { closing: fake.closing } : {}),
          preview: { purpose: "devolucao", result: { totals: { productsCents: fake.previewDocumentCents, documentCents: fake.previewDocumentCents } },
            items: lines.map((line) => ({ itemId: line.itemId, cfop: "1202", taxes: [] })), warnings: [] },
          items: lines.map((line) => {
            const saldo = fake.related.balance!.find((item) => item.itemId === line.itemId)!;
            return { itemId: line.itemId, description: saldo.description, invoicedQuantity: saldo.invoiced, alreadyReturned: saldo.returned, available: saldo.available,
              quantity: line.quantity, unitCents: 100_000, grossCents: 7_777 };
          }),
        };
        return ok({ preview });
      }
      if (path.endsWith("/returns")) {
        const body = arg as { lines: ReturnLine[]; previewHash: string };
        if (body.previewHash !== returnHashFor(body.lines)) throw apiError(409, "FISCAL_PREVIEW_STALE", "A operação mudou depois da prévia dos impostos. Abra a prévia de novo, confira os valores e confirme.");
        return ok({ request: { id: "pedido-1", kind: "devolucao" }, document: makeDetail({ id: RETURN_DOCUMENT_ID, purpose: "devolucao", status: "autorizada" }), replayed: false });
      }
      if (path.endsWith("/complementary/preview")) {
        const input = arg as ComplementaryInput;
        const preview: ComplementaryPreview = {
          ...base(fake, complementaryHashFor(input)), operationRule: { id: "regra-complementar", name: "Complemento de preço SINTETICO", version: 1 },
          preview: { purpose: "complementar", result: { totals: { productsCents: input.amountCents, documentCents: fake.previewDocumentCents } },
            items: [{ itemId: input.itemId, cfop: "5102", taxes: [] }], warnings: [] },
          item: { itemId: input.itemId, description: "Mesa SINTETICA", amountCents: input.amountCents },
        };
        return ok({ preview });
      }
      const body = arg as ComplementaryInput & { previewHash: string };
      if (body.previewHash !== complementaryHashFor(body)) throw apiError(409, "FISCAL_PREVIEW_STALE", "A operação mudou depois da prévia dos impostos.");
      return ok({ request: { id: "pedido-2", kind: "complementar" }, document: makeDetail({ id: "nota-complementar-1", purpose: "complementar", status: "autorizada" }), replayed: false });
    },
  };
}
