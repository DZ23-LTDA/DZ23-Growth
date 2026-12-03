/**
 * F3-D3: o `state` da conexão de Open Finance e o token do caminho do aviso.
 *
 * `state` = base64url(JSON { v: 1, t: inquilino, c: empresa, u: usuário, n: nonce, e: prazo em ms })
 *           + "." + base64url(HMAC-SHA256(chave, corpo)).
 * A chave sai do HKDF de um segredo do servidor (o JWT_SECRET) com um rótulo só desta finalidade: quem
 * tem a chave do JWT não ganha a do state e vice-versa. O state amarra a EMPRESA e o USUÁRIO que
 * começaram a conexão e um nonce de uso único (o servidor guarda só o sha256 dele na conexão
 * pendente); vale 10 minutos. Adulterado, vencido ou estranho → 403 CONNECT_STATE_INVALID, sem dizer
 * qual (risco 5 do plano: "callback de uma empresa ligando conta na outra").
 *
 * Token do caminho do aviso (`POST /api/webhooks/open-finance/:token`): HMAC-SHA256 do segredo do aviso
 * (OPEN_FINANCE_WEBHOOK_SECRET) com rótulo fixo. A Polp não assina o aviso (Ruling D2/K1); o token no
 * caminho é a única prova de origem, e mesmo assim o aviso só dispara consulta AUTENTICADA ao provedor.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

export const CONNECT_STATE_TTL_MS = 10 * 60 * 1000;
const STATE_KEY_INFO = 'dz23:f3:open-finance:connect-state:v1';
const WEBHOOK_PATH_INFO = 'dz23:f3:open-finance:webhook-path:v1';
const MAX_STATE_LENGTH = 1024;
const SIGNATURE_LENGTH = 43; // 32 bytes em base64url sem preenchimento
const NONCE = /^[A-Za-z0-9_-]{16,64}$/u;

export type ConnectStateInput = { tenantId: string; companyId: string; userId: string; nonce: string; expiresAt: number };
export type ConnectStateClaims = ConnectStateInput;

export class ConnectStateError extends Error {
  readonly code = 'CONNECT_STATE_INVALID';
  readonly statusCode = 403;
  readonly expose = true;

  constructor() {
    super('O retorno do banco não vale para esta empresa ou esta sessão (link vencido, alterado ou de outra pessoa). Comece a conexão de novo em Bancos.');
    this.name = 'ConnectStateError';
  }
}

/** Chave do state (32 bytes) derivada do segredo do servidor. */
export function connectStateKey(serverSecret: string): Buffer {
  if (typeof serverSecret !== 'string' || serverSecret.length < 32) throw new Error('CONNECT_STATE_SECRET_TOO_SHORT');
  return Buffer.from(hkdfSync('sha256', serverSecret, Buffer.alloc(0), STATE_KEY_INFO, 32));
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 200 && ![...value].some((char) => char.charCodeAt(0) < 0x20);
}

function sign(key: Buffer, body: string): string {
  return createHmac('sha256', key).update(body).digest('base64url');
}

export function signConnectState(input: ConnectStateInput, key: Buffer): string {
  if (!validId(input.tenantId) || !validId(input.companyId) || !validId(input.userId) || !NONCE.test(input.nonce)
    || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0) {
    throw new Error('CONNECT_STATE_INPUT_INVALID');
  }
  const body = Buffer.from(JSON.stringify({ v: 1, t: input.tenantId, c: input.companyId, u: input.userId, n: input.nonce, e: input.expiresAt })).toString('base64url');
  const state = `${body}.${sign(key, body)}`;
  if (state.length > MAX_STATE_LENGTH) throw new Error('CONNECT_STATE_INPUT_INVALID');
  return state;
}

/** Confere assinatura (tempo constante), formato e prazo. Qualquer problema → ConnectStateError. */
export function verifyConnectState(state: string, key: Buffer, now: number): ConnectStateClaims {
  if (typeof state !== 'string' || state.length === 0 || state.length > MAX_STATE_LENGTH) throw new ConnectStateError();
  const parts = state.split('.');
  if (parts.length !== 2) throw new ConnectStateError();
  const [body, signature] = parts as [string, string];
  if (!/^[A-Za-z0-9_-]{1,900}$/u.test(body) || signature.length !== SIGNATURE_LENGTH || !/^[A-Za-z0-9_-]+$/u.test(signature)) throw new ConnectStateError();
  const expected = Buffer.from(sign(key, body));
  const received = Buffer.from(signature);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new ConnectStateError();
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new ConnectStateError();
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new ConnectStateError();
  const { v, t, c, u, n, e } = payload as Record<string, unknown>;
  if (v !== 1 || !validId(t) || !validId(c) || !validId(u) || typeof n !== 'string' || !NONCE.test(n)
    || typeof e !== 'number' || !Number.isSafeInteger(e)) {
    throw new ConnectStateError();
  }
  if (!Number.isFinite(now) || now > e) throw new ConnectStateError();
  return { tenantId: t, companyId: c, userId: u, nonce: n, expiresAt: e };
}

/** Token do caminho do aviso (43 caracteres base64url), derivado do segredo do aviso. */
export function openFinanceWebhookPathToken(webhookSecret: string): string {
  if (typeof webhookSecret !== 'string' || webhookSecret.length < 16) throw new Error('OPEN_FINANCE_WEBHOOK_SECRET_TOO_SHORT');
  return createHmac('sha256', webhookSecret).update(WEBHOOK_PATH_INFO).digest('base64url');
}

/** Compara o token recebido no caminho com o esperado em tempo constante. */
export function webhookPathTokenMatches(received: string, expected: string): boolean {
  if (typeof received !== 'string' || received.length === 0) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
