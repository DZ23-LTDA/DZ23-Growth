/**
 * F4-E4 — cliente das rotas da devolução e da nota complementar (`/api/fiscal/v2/documents/:id/returns*` e
 * `/complementary*`). Só HTTP: o saldo por item, os impostos, a regra de operação e se o emissor faz a devolução vêm do
 * servidor; a tela só mostra e devolve o `previewHash`. Dinheiro em centavos inteiros; quantidade em texto decimal.
 */
import { api } from "@/lib/api";

import { unwrap, type FiscalDocument, type FiscalStatus } from "../api";

export interface ReturnLine {
  itemId: string;
  /** Texto decimal com ponto e até 4 casas ("2" ou "1.5"). */
  quantity: string;
}

export interface ReturnBalanceLine {
  itemId: string;
  description: string;
  invoiced: string;
  returned: string;
  available: string;
}

export interface RelatedReturn {
  requestId: string;
  kind: "devolucao" | "complementar";
  factDate: string;
  createdAt: string;
  createdBy: string;
  lines: ReturnLine[];
  complement: { kind: string; itemId: string; amountCents: number; reason: string } | null;
  document: { id: string; status: FiscalStatus; number: string | null; series: string | null; accessKey: string | null;
    totals: { documentCents: number }; authorizedAt: string | null } | null;
}

export interface RelatedReturns {
  items: RelatedReturn[];
  balance: ReturnBalanceLine[] | null;
  balanceUnavailable: string | null;
}

/** O que a tela mostra da prévia do motor (C5): só leitura. */
export interface ReturnPreviewTotals {
  purpose: string;
  result: { totals: { productsCents: number; documentCents: number } };
  items: Array<{ itemId: string; cfop: string | null; taxes: Array<{ taxKind: string; amountCents: number; informative: boolean }> }>;
  warnings: string[];
}

interface PreviewBase {
  previewHash: string;
  /** A trava da Reforma vai recusar esta nota (o motivo está nos avisos): a tela não oferece a confirmação. Ausente = não trava. */
  blocked?: true;
  factDate: string;
  original: { source: "emitida" | "recebida"; documentId: string | null; accessKey: string; model: string };
  operationRule: { id: string; name: string; version: number };
  preview: ReturnPreviewTotals;
  capability: { available: boolean; reason: string | null };
  consequences: string[];
}

export interface ReturnPreview extends PreviewBase {
  items: Array<{ itemId: string; description: string; invoicedQuantity: string; alreadyReturned: string; available: string; quantity: string;
    unitCents: number; grossCents: number }>;
  /** A nota volta inteira, mas as devoluções não somam o que o cliente pagou. `rounding`: só centavos de arredondamento. */
  closing?: { paidCents: number; returnedCents: number; rounding: boolean };
}

export interface ComplementaryPreview extends PreviewBase {
  item: { itemId: string; description: string; amountCents: number };
}

export interface ReturnIssueResult {
  request: { id: string; kind: "devolucao" | "complementar" };
  document: FiscalDocument;
  replayed: boolean;
}

export interface ComplementaryInput {
  kind: "valor";
  itemId: string;
  amountCents: number;
  reason: string;
}

const base = (id: string) => `/api/fiscal/v2/documents/${encodeURIComponent(id)}`;

export async function getRelatedReturns(id: string): Promise<RelatedReturns> {
  const data = unwrap<Partial<RelatedReturns>>(await api.get(`${base(id)}/returns`, { skipGlobalErrorHandler: true }));
  return { items: Array.isArray(data?.items) ? data.items : [], balance: Array.isArray(data?.balance) ? data.balance : null, balanceUnavailable: data?.balanceUnavailable ?? null };
}

export async function previewReturn(id: string, lines: ReturnLine[]): Promise<ReturnPreview> {
  return unwrap<{ preview: ReturnPreview }>(await api.post(`${base(id)}/returns/preview`, { lines }, { skipGlobalErrorHandler: true })).preview;
}

export async function issueReturn(id: string, input: { lines: ReturnLine[]; previewHash: string; idempotencyKey: string }): Promise<ReturnIssueResult> {
  return unwrap<ReturnIssueResult>(await api.post(`${base(id)}/returns`, input, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }));
}

export async function previewComplementary(id: string, input: ComplementaryInput): Promise<ComplementaryPreview> {
  return unwrap<{ preview: ComplementaryPreview }>(await api.post(`${base(id)}/complementary/preview`, input, { skipGlobalErrorHandler: true })).preview;
}

export async function issueComplementary(id: string, input: ComplementaryInput & { previewHash: string; idempotencyKey: string }): Promise<ReturnIssueResult> {
  return unwrap<ReturnIssueResult>(await api.post(`${base(id)}/complementary`, input, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }));
}
