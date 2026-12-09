/**
 * F3-I4 — cliente da rota PÚBLICA da cobrança (F3-E1):
 *
 *   GET /api/public/charges/:token   → o que o cliente vê (empresa, primeiro nome, valor, vencimento, meios de pagar)
 *
 * De propósito NÃO usa o cliente HTTP do app (`@/lib/api`): aquele leva sessão, renova token, chama
 * `/api/auth/me` no 401 e liga o tratador global de erros. Aqui é `fetch` puro, sem cookie
 * (`credentials: "omit"`), sem cabeçalho de referência (o token está na URL) e sem cache. Token inválido,
 * errado, de cobrança que falhou ou de outra empresa: a API responde sempre o MESMO 404; token com formato
 * errado nem sai daqui (mesma resposta, sem ir à rede).
 */
import { API_URL } from "@/config/runtime";

/** Espelho de `PublicChargeView` (backend/api/src/payments/charges/public-charge.ts): sem documento, e-mail, telefone nem endereço. */
export interface PublicChargeView {
  companyName: string;
  payerFirstName: string;
  description: string;
  amountCents: number;
  dueDate: string | null;
  status: "ativa" | "paga" | "cancelada" | "expirada";
  pixCopiaECola: string | null;
  linhaDigitavel: string | null;
  checkoutUrl: string | null;
}

/** Mesmo formato que a E1 gera: 32 bytes em base64url, sem preenchimento. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export const isChargeToken = (token: string): boolean => TOKEN_PATTERN.test(token);

export class PublicChargeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "PublicChargeError";
    this.status = status;
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

const NOT_FOUND_MESSAGE = "Este link de pagamento não está disponível. Peça um link novo para quem enviou a cobrança.";
const NETWORK_MESSAGE = "Sem conexão com o servidor. Confira a internet e tente de novo.";
const UNEXPECTED_MESSAGE = "O servidor não respondeu como esperado. Tente de novo em instantes.";

export async function fetchPublicCharge(token: string): Promise<PublicChargeView> {
  if (!isChargeToken(token)) throw new PublicChargeError(404, "CHARGE_NOT_FOUND", NOT_FOUND_MESSAGE);
  let response: Response;
  try {
    response = await fetch(`${API_URL}/api/public/charges/${encodeURIComponent(token)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      mode: "cors",
    });
  } catch {
    throw new PublicChargeError(0, "NETWORK_ERROR", NETWORK_MESSAGE);
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = payload && typeof payload === "object" && "error" in payload ? (payload as { error?: { code?: unknown; message?: unknown } }).error : undefined;
    const code = typeof error?.code === "string" ? error.code : response.status === 404 ? "CHARGE_NOT_FOUND" : "UNEXPECTED_ERROR";
    const message = response.status === 404 ? NOT_FOUND_MESSAGE : typeof error?.message === "string" && error.message.trim() ? error.message : UNEXPECTED_MESSAGE;
    const retry = Number(response.headers.get("retry-after"));
    throw new PublicChargeError(response.status, code, message, response.status === 429 && Number.isFinite(retry) && retry > 0 ? retry : undefined);
  }
  const data = payload && typeof payload === "object" && "data" in payload ? (payload as { data: unknown }).data : payload;
  if (!data || typeof data !== "object" || typeof (data as PublicChargeView).amountCents !== "number") throw new PublicChargeError(response.status, "UNEXPECTED_ERROR", UNEXPECTED_MESSAGE);
  return data as PublicChargeView;
}
