import { formatCents } from "../format";

import { latestSeen, readOfflineRules, type OfflineRules } from "./device";
import { scopeKeyOf, type PosDb } from "./idb";

/**
 * F5-D6 (ADR-0008 §2.6, §2.7): fila local da venda offline (store `fila` do `dz23-pdv`). Uma venda por registro, da empresa da
 * sessão (`tenantId:companyId`): `clientSaleId` (UUID do carrinho), `deviceId`, terminal e turno EM QUE FOI FEITA, operador,
 * `soldAt` (relógio do aparelho), itens e pagamentos em centavos e milésimos inteiros, troco e a impressão digital calculada no
 * aparelho (o servidor recalcula; a daqui só detecta adulteração local). Estados: na_fila → enviando → aceita |
 * pendencia_estoque | recusada. Limites: 500 vendas ou 24 h da mais antiga não enviada (aviso em 400 / 20 h). Offline só dinheiro e
 * Pix, sem desconto manual. SEG-13: também para quando a fila soma mais do que o servidor deixou, quando a assinatura vence ou quando o
 * relógio do aparelho volta; conectar e enviar a fila libera de novo. Nada é calculado aqui além do que o caixa já mostrou (o servidor confere tudo).
 */
export type QueueState = "na_fila" | "enviando" | "aceita" | "pendencia_estoque" | "recusada";
export type OfflinePaymentMethod = "dinheiro" | "pix" | "debito" | "credito" | "vale" | "voucher" | "fiado" | "crediario" | "link";

export interface QueuedSaleItem {
  productId: string;
  name: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
}

export interface QueuedSaleInput {
  clientSaleId: string;
  deviceId: string;
  terminalId: string;
  shiftId: string;
  operatorUserId: string;
  soldAt: string;
  items: QueuedSaleItem[];
  discountCents: number;
  payments: Array<{ method: OfflinePaymentMethod; amountCents: number }>;
  changeCents: number;
  clientId?: string;
  vendor?: string;
  observations?: string;
}

/** FIX-F6-FINAL: via do comprovante que saiu neste aparelho, sem internet; vai para a trilha quando a venda é aceita. */
export interface DevicePrint {
  printId: string;
  paper: "80mm" | "58mm" | "a4";
  at: string;
  sent: boolean;
}

export interface QueuedSale extends QueuedSaleInput {
  id: string;
  scopeKey: string;
  tenantId: string;
  companyId: string;
  fingerprint: string | null;
  state: QueueState;
  reason: string | null;
  offlineSaleId: string | null;
  saleId: string | null;
  updatedAt: string;
  receiptPrints?: DevicePrint[];
}

export const QUEUE_LIMITS = {
  maxSales: 500,
  warnSales: 400,
  maxAgeMs: 24 * 3_600_000,
  warnAgeMs: 20 * 3_600_000,
  /** `aceita` sai da fila em até 24 h (ou no "sair"). */
  acceptedRetentionMs: 24 * 3_600_000,
} as const;

const OFFLINE_METHODS = new Set<OfflinePaymentMethod>(["dinheiro", "pix"]);
const UNSENT: ReadonlySet<QueueState> = new Set<QueueState>(["na_fila", "enviando"]);
const PROBLEMS: ReadonlySet<QueueState> = new Set<QueueState>(["pendencia_estoque", "recusada"]);

/** FIX-O10B (B-03) / FIX-O13C (R2-B-01): recusada só neste aparelho (o servidor não guardou a linha: `offlineSaleId` vazio). */
export function isUnsyncedRejected(sale: Pick<QueuedSale, "state" | "offlineSaleId">): boolean {
  return sale.state === "recusada" && !sale.offlineSaleId;
}

export class OfflineBlockedError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OfflineBlockedError";
  }
}

export interface QueueLimits {
  level: "ok" | "aviso" | "bloqueado";
  message: string | null;
}

export interface OfflineQueue {
  enqueue(sale: QueuedSaleInput): Promise<QueuedSale>;
  /** Vendas desta empresa em ordem de `soldAt` (empate por `clientSaleId`). */
  list(): Promise<QueuedSale[]>;
  mark(clientSaleId: string, state: QueueState, reason?: string | null, extra?: { offlineSaleId?: string | null; saleId?: string | null }): Promise<void>;
  /** `pending` = ainda não enviadas (na_fila + enviando); `problems` = pendência de estoque ou recusada (visíveis até o servidor resolver). */
  count(): Promise<{ pending: number; oldestSoldAt: string | null; problems: number }>;
  /**
   * FIX-O10B (B-03): vendas recusadas AQUI sem linha no servidor (erro de negócio antes de o servidor guardar a recusa:
   * `offlineSaleId` vazio) e a venda mais antiga delas. Elas só existem neste aparelho: o heartbeat as leva como pendência para a
   * guarda do fechamento (o turno não fecha calado com dinheiro de venda que o servidor não conhece; forçar exige `pos.approve`).
   * FIX-O13C (R2-B-01): só as do turno informado (`shiftId` em que a venda foi feita). O dinheiro dela é daquele turno: depois
   * que ele fecha (forçado, com motivo e trilha no servidor), os turnos seguintes do aparelho não ficam presos. A venda continua
   * na fila, `recusada`, com o motivo (nunca some em silêncio).
   */
  unsyncedRejected(shiftId: string): Promise<{ count: number; oldestSoldAt: string | null }>;
  limits(): Promise<QueueLimits>;
  /** Ao reabrir: `enviando` volta a `na_fila` (o servidor responde `replayed`). */
  resetSending(): Promise<number>;
  /** Tira as aceitas há mais de 24 h. */
  purgeAccepted(): Promise<number>;
  /** Vendas de OUTRAS empresas neste aparelho (só contadas; nunca enviadas com esta sessão). */
  foreignCount(): Promise<number>;
}

const order = (left: QueuedSale, right: QueuedSale) => (left.soldAt === right.soldAt
  ? (left.clientSaleId < right.clientSaleId ? -1 : left.clientSaleId > right.clientSaleId ? 1 : 0)
  : left.soldAt < right.soldAt ? -1 : 1);

/** JSON canônico (chaves em ordem, sem espaços) — o mesmo do servidor (`sale-totals.ts`). */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

const lowerOrNull = (value: string | undefined) => (value ? value.toLowerCase() : null);
const textOrNull = (value: string | undefined) => (value && value.trim() !== "" ? value.trim() : null);

/** Impressão digital da venda (ADR-0008 §2.6), no aparelho. `null` se o navegador não tem SubtleCrypto. */
export async function saleFingerprint(sale: QueuedSaleInput): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const text = `pos-sale-v2:${canonicalJson({
    terminalId: lowerOrNull(sale.terminalId), shiftId: lowerOrNull(sale.shiftId), clientId: textOrNull(sale.clientId), vendor: textOrNull(sale.vendor),
    items: sale.items.map((item) => ({ productId: lowerOrNull(item.productId), qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, lotId: null })),
    discountCents: sale.discountCents,
    payments: sale.payments.map((payment) => ({ method: payment.method, amountCents: payment.amountCents, installments: null, tefTransactionId: null })),
    changeCents: sale.changeCents, observations: textOrNull(sale.observations),
  })}`;
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** O registro da fila (puro): usado pela gravação e para semear testes em lote. */
export function queuedRecord(scope: { tenantId: string; companyId: string }, sale: QueuedSaleInput, fingerprint: string | null, at: Date): QueuedSale {
  const scopeKey = scopeKeyOf(scope);
  return {
    ...sale, id: `${scopeKey}:${sale.clientSaleId}`, scopeKey, tenantId: scope.tenantId, companyId: scope.companyId, fingerprint,
    state: "na_fila", reason: null, offlineSaleId: null, saleId: null, updatedAt: at.toISOString(),
  };
}

/** Regras da venda offline (ADR-0008 §2.7): só dinheiro e Pix; desconto manual só online. */
export function assertOfflineAllowed(sale: Pick<QueuedSaleInput, "payments" | "discountCents" | "items">): void {
  if (sale.payments.some((payment) => payment.method === "debito" || payment.method === "credito")) {
    throw new OfflineBlockedError("POS_OFFLINE_CARD_NOT_ALLOWED", "Sem internet o cartão não funciona (a maquininha precisa de conexão). Use dinheiro ou Pix.");
  }
  if (sale.payments.some((payment) => !OFFLINE_METHODS.has(payment.method))) {
    throw new OfflineBlockedError("POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED", "Sem internet só vale dinheiro e Pix. Fiado, crediário, vale, voucher e link esperam a conexão.");
  }
  if (sale.discountCents > 0 || sale.items.some((item) => item.discountCents > 0)) {
    throw new OfflineBlockedError("POS_OFFLINE_DISCOUNT_NOT_ALLOWED", "Desconto manual só com internet. Tire o desconto ou espere a conexão voltar.");
  }
}

/** Folga para o acerto automático do relógio. */
const CLOCK_TOLERANCE_MS = 5 * 60_000;
/** O dinheiro que a venda deixou (pagamentos menos troco). */
const receivedCents = (sale: Pick<QueuedSaleInput, "payments" | "changeCents">) => sale.payments.reduce((sum, payment) => sum + payment.amountCents, 0) - sale.changeCents;
const blocked = (code: string, message: string) => ({ level: "bloqueado", code, message }) as const;

/**
 * SEG-13: o que o servidor disse no último sinal (assinatura, soma da fila) e o relógio do aparelho. `next` = a venda que quer entrar. A hora
 * que vale é a mais adiantada entre o relógio, a última que o aparelho mostrou (`seen`) e a venda mais nova da fila: o prazo que passou não
 * volta com o relógio.
 */
function rulesBlock(unsent: readonly QueuedSale[], rules: OfflineRules, now: Date, seen: number, next?: Pick<QueuedSaleInput, "payments" | "changeCents">) {
  const latest = unsent.reduce((max, sale) => Math.max(max, Date.parse(sale.soldAt)), Math.max(seen, now.getTime()));
  const sinceSignal = rules.deviceAt === undefined ? null : latest - Date.parse(rules.deviceAt);
  const reference = Math.max(latest, rules.deviceAt === undefined ? latest : Date.parse(rules.deviceAt));
  if (now.getTime() < reference - CLOCK_TOLERANCE_MS) {
    return blocked("POS_OFFLINE_CLOCK_CHANGED", "O relógio deste aparelho voltou no tempo. Acerte a data e a hora e conecte para vender sem internet de novo.");
  }
  const serverNow = rules.serverAt === undefined || sinceSignal === null ? latest : Date.parse(rules.serverAt) + sinceSignal;
  if (rules.sellUntil && serverNow >= Date.parse(rules.sellUntil)) {
    return blocked("POS_OFFLINE_ACCESS_ENDED", "A assinatura do DZ23 venceu: este aparelho não vende sem internet até ela ser regularizada e ele conectar de novo. As vendas da fila continuam guardadas.");
  }
  const total = unsent.reduce((sum, sale) => sum + receivedCents(sale), next ? receivedCents(next) : 0);
  if (rules.queueMaxCents !== undefined && (next ? total > rules.queueMaxCents : total >= rules.queueMaxCents)) {
    return blocked("POS_OFFLINE_QUEUE_FULL", `Limite da venda sem internet atingido (a fila deste aparelho soma até ${formatCents(rules.queueMaxCents)}). Conecte e envie as vendas da fila para vender de novo.`);
  }
  return null;
}

function limitsOf(unsent: readonly QueuedSale[], now: Date): QueueLimits {
  const oldest = unsent.reduce<string | null>((min, item) => (min === null || item.soldAt < min ? item.soldAt : min), null);
  const age = oldest === null ? 0 : now.getTime() - Date.parse(oldest);
  if (unsent.length >= QUEUE_LIMITS.maxSales || age > QUEUE_LIMITS.maxAgeMs) {
    return {
      level: "bloqueado",
      message: `Limite da venda sem internet atingido (${QUEUE_LIMITS.maxSales} vendas ou 24 h da mais antiga). Conecte e envie as vendas da fila para vender de novo.`,
    };
  }
  if (unsent.length >= QUEUE_LIMITS.warnSales || age > QUEUE_LIMITS.warnAgeMs) {
    return {
      level: "aviso",
      message: `Atenção: ${unsent.length} vendas na fila (aviso a partir de ${QUEUE_LIMITS.warnSales}; limite ${QUEUE_LIMITS.maxSales} ou 24 h). Conecte assim que puder.`,
    };
  }
  return { level: "ok", message: null };
}

export function createOfflineQueue(db: PosDb, scope: { tenantId: string; companyId: string }, now: () => Date = () => new Date()): OfflineQueue {
  const scopeKey = scopeKeyOf(scope);
  const mine = () => db.byScope<QueuedSale>("fila", scopeKey);

  return {
    async enqueue(sale) {
      assertOfflineAllowed(sale);
      const existing = await db.get<QueuedSale>("fila", `${scopeKey}:${sale.clientSaleId}`);
      if (existing) return existing;
      const unsent = (await mine()).filter((item) => UNSENT.has(item.state));
      const limits = limitsOf(unsent, now());
      if (limits.level === "bloqueado") throw new OfflineBlockedError("POS_OFFLINE_QUEUE_FULL", limits.message!);
      const stop = rulesBlock(unsent, await readOfflineRules(db, scope), now(), await latestSeen(db, scope, now()), sale);
      if (stop) throw new OfflineBlockedError(stop.code, stop.message);
      const record = queuedRecord(scope, sale, await saleFingerprint(sale), now());
      await db.put("fila", record);
      return record;
    },
    async list() {
      return (await mine()).sort(order);
    },
    async mark(clientSaleId, state, reason = null, extra = {}) {
      const current = await db.get<QueuedSale>("fila", `${scopeKey}:${clientSaleId}`);
      if (!current) return;
      await db.put("fila", {
        ...current, state, reason: reason ?? null, updatedAt: now().toISOString(),
        ...(extra.offlineSaleId !== undefined ? { offlineSaleId: extra.offlineSaleId } : {}),
        ...(extra.saleId !== undefined ? { saleId: extra.saleId } : {}),
      });
    },
    async unsyncedRejected(shiftId) {
      const local = (await mine()).filter((item) => isUnsyncedRejected(item) && item.shiftId.toLowerCase() === shiftId.toLowerCase());
      return { count: local.length, oldestSoldAt: local.reduce<string | null>((min, item) => (min === null || item.soldAt < min ? item.soldAt : min), null) };
    },
    async count() {
      const all = await mine();
      const unsent = all.filter((item) => UNSENT.has(item.state));
      const oldestSoldAt = unsent.reduce<string | null>((min, item) => (min === null || item.soldAt < min ? item.soldAt : min), null);
      return { pending: unsent.length, oldestSoldAt, problems: all.filter((item) => PROBLEMS.has(item.state)).length };
    },
    async limits() {
      const unsent = (await mine()).filter((item) => UNSENT.has(item.state));
      const stop = rulesBlock(unsent, await readOfflineRules(db, scope), now(), await latestSeen(db, scope, now()));
      return stop ? { level: stop.level, message: stop.message } : limitsOf(unsent, now());
    },
    async resetSending() {
      const sending = (await mine()).filter((item) => item.state === "enviando");
      await db.putMany("fila", sending.map((item) => ({ ...item, state: "na_fila" as const, updatedAt: now().toISOString() })));
      return sending.length;
    },
    async purgeAccepted() {
      const limit = now().getTime() - QUEUE_LIMITS.acceptedRetentionMs;
      const old = (await mine()).filter((item) => item.state === "aceita" && Date.parse(item.updatedAt) < limit);
      for (const item of old) await db.delete("fila", item.id);
      return old.length;
    },
    async foreignCount() {
      return (await db.all<QueuedSale>("fila")).filter((item) => item.scopeKey !== scopeKey).length;
    },
  };
}
