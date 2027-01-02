/**
 * F2-G9 — cliente das rotas PÚBLICAS do orçamento por link (F2-C9):
 *
 *   GET  /api/public/quotes/:token            → o que o cliente vê
 *   POST /api/public/quotes/:token/decision   { decision: aprovado|recusado, name, comment? }
 *
 * De propósito NÃO usa o cliente HTTP do app (`@/lib/api`): aquele cliente leva sessão, renova
 * token, chama `/api/auth/me` no 401 e liga o tratador global de erros. Aqui é `fetch` puro, sem
 * cookie (`credentials: "omit"`), sem cabeçalho de referência (o token está na URL da página) e sem
 * cache. Token inválido, revogado ou vencido: a API responde sempre `404 QUOTE_LINK_NOT_FOUND`;
 * token com formato errado nem sai daqui (mesma resposta, sem ir à rede).
 */
import { API_URL } from "@/config/runtime";

import type { SalesDocumentStatus } from "../../../backend/shared/src/sales";

export type QuoteDecision = "aprovado" | "recusado";

/** Espelho de `PublicQuoteView` (backend/api/src/sales/quote-share.service.ts). */
export interface PublicQuoteView {
  seller: { name: string; document?: string; email?: string; phone?: string; city?: string; state?: string };
  /** Fuso da empresa que vende (nome IANA). */
  timeZone?: string;
  customer: { name: string };
  quote: {
    number: number;
    /** FIX-REV-E: a versão que o cliente está lendo; volta na resposta. */
    version?: string;
    status: SalesDocumentStatus;
    issueDate: string;
    validUntil?: string;
    expiresAt: string;
    items: Array<{ description: string; quantity: string; unitPriceCents: number; discountCents: number; totalCents: number }>;
    totals: { itemsCents: number; discountCents: number; freightCents: number; otherCostsCents: number; taxesOnTopCents?: number; totalCents: number };
    installments: Array<{ number: number; dueDate: string; amountCents: number; method: string }>;
    notes?: string;
    terms?: string;
  };
  decision: { decision: QuoteDecision; name: string; decidedAt: string } | null;
}

/** Espelho de `PublicDecisionResult`. */
export interface PublicDecisionResult {
  number: number;
  decision: QuoteDecision;
  decidedBy: string;
  decidedAt: string;
  status: SalesDocumentStatus;
}

export interface PublicDecisionInput {
  decision: QuoteDecision;
  name: string;
  comment?: string;
  /** `quote.version` da página: se a empresa mudou o orçamento, o servidor responde 409 QUOTE_CHANGED e não registra. */
  version?: string;
}

/** Mesmo formato que a C9 aceita: 32 bytes em base64url, sem preenchimento. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export function isQuoteToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}

export class PublicQuoteError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "PublicQuoteError";
    this.status = status;
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

const NOT_FOUND_MESSAGE = "Este link de orçamento não está disponível. Peça um link novo para quem enviou o orçamento.";
const NETWORK_MESSAGE = "Sem conexão com o servidor. Confira a internet e tente de novo.";
const UNEXPECTED_MESSAGE = "O servidor não respondeu como esperado. Tente de novo em instantes.";

function quoteUrl(token: string, suffix = ""): string {
  return `${API_URL}/api/public/quotes/${encodeURIComponent(token)}${suffix}`;
}

function retryAfter(response: Response): number | undefined {
  const value = Number(response.headers.get("retry-after"));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

async function request<T>(url: string, init: { method: "GET" | "POST"; body?: string }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.body ? { Accept: "application/json", "Content-Type": "application/json" } : { Accept: "application/json" },
      ...(init.body ? { body: init.body } : {}),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      mode: "cors",
    });
  } catch {
    throw new PublicQuoteError(0, "NETWORK_ERROR", NETWORK_MESSAGE);
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = payload && typeof payload === "object" && "error" in payload
      ? (payload as { error?: { code?: unknown; message?: unknown } }).error
      : undefined;
    const code = typeof error?.code === "string" ? error.code : response.status === 404 ? "QUOTE_LINK_NOT_FOUND" : "UNEXPECTED_ERROR";
    const message = typeof error?.message === "string" && error.message.trim()
      ? error.message
      : response.status === 404 ? NOT_FOUND_MESSAGE : UNEXPECTED_MESSAGE;
    throw new PublicQuoteError(response.status, code, message, response.status === 429 ? retryAfter(response) : undefined);
  }
  if (payload && typeof payload === "object" && "data" in payload) return (payload as { data: T }).data;
  if (payload === null) throw new PublicQuoteError(response.status, "UNEXPECTED_ERROR", UNEXPECTED_MESSAGE);
  return payload as T;
}

export async function fetchPublicQuote(token: string): Promise<PublicQuoteView> {
  if (!isQuoteToken(token)) throw new PublicQuoteError(404, "QUOTE_LINK_NOT_FOUND", NOT_FOUND_MESSAGE);
  return request<PublicQuoteView>(quoteUrl(token), { method: "GET" });
}

export async function sendPublicQuoteDecision(token: string, input: PublicDecisionInput): Promise<PublicDecisionResult> {
  if (!isQuoteToken(token)) throw new PublicQuoteError(404, "QUOTE_LINK_NOT_FOUND", NOT_FOUND_MESSAGE);
  const comment = input.comment?.trim();
  const body = { decision: input.decision, name: input.name.trim(), ...(comment ? { comment } : {}), ...(input.version ? { version: input.version } : {}) };
  return request<PublicDecisionResult>(quoteUrl(token, "/decision"), { method: "POST", body: JSON.stringify(body) });
}
