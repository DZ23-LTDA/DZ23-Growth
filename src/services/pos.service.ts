/**
 * POS service: REST boundary for cash register, sales and cash movements.
 * Pages MUST NOT import usePosStore directly.
 *
 * F5-D6 (ADR-0008 §2.6–§2.10): a venda sem internet vai para a fila do IndexedDB (`features/pos/offline`), com o turno e o
 * terminal EM QUE FOI FEITA, `soldAt` do aparelho e valores em centavos e milésimos; `syncOffline` chama o executor
 * (`sync-runner`) contra `POST /api/pos/v2/devices/:id/sales`, uma por vez, e o heartbeat leva as pendências ao servidor (a guarda
 * do fechamento lê). O contador do painel sai da fila real. Queda detectada por falha de envio ou `navigator.onLine` falso.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { makeIdempotencyKey } from "@/lib/idempotency";
import { toCents } from "@/lib/money";
import { useAuthStore } from "@/stores/authStore";
import { usePosStore } from "@/stores/posStore";
import { assertCatalogFresh, saveCatalog, type CachedProduct } from "@/features/pos/offline/catalog-cache";
import {
  connection,
  ensureDeviceId,
  logoutCleanup,
  readOfflineEnabled,
  readShiftContext,
  saveOfflineEnabled,
  saveShiftContext,
  type ShiftContext,
} from "@/features/pos/offline/device";
import { getPosDb } from "@/features/pos/offline/idb";
import { createOfflineQueue, OfflineBlockedError, type QueuedSale, type QueuedSaleInput } from "@/features/pos/offline/offline-queue";
import { runSync, type SyncOutcome, type SyncSubmitResult } from "@/features/pos/offline/sync-runner";
import type {
  CashMovement,
  CashMovementType,
  CashRegister,
  PaymentMethod,
  RegisterStatus,
  Sale,
  SaleItem,
  SalePayment,
  SaleStatus,
} from "@/stores/posStore";

type ApiEnvelope<T> = {
  data?: T;
  success?: boolean;
};

function unwrap<T>(payload: T | ApiEnvelope<T>): T {
  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as ApiEnvelope<T>).data as T;
  }

  return payload as T;
}


/** Sem internet: detectado (falha de envio, `navigator.onLine`) ou o aviso antigo da tela (a L1 remove o interruptor). */
function isOffline(): boolean {
  return usePosStore.getState().offlineMode || connection.isOffline();
}

/**
 * Empresa da sessão: os registros da fila são separados por `tenantId:companyId`.
 * FIX-O6 G-02: falha fechada sem inquilino ou sem empresa selecionada (hidratação inicial): antes caía para o inquilino ativo, e
 * duas empresas do mesmo inquilino dividiriam a chave `tenantId:tenantId`.
 */
function sessionScope(): { tenantId: string; companyId: string } {
  const { selectedTenantId, selectedCompanyId } = useAuthStore.getState();
  if (!selectedTenantId || !selectedCompanyId) {
    throw new OfflineBlockedError("POS_OFFLINE_SCOPE_UNKNOWN", "Sessão sem empresa selecionada: entre de novo ou escolha a empresa antes de vender.");
  }
  return { tenantId: selectedTenantId, companyId: selectedCompanyId };
}

const UUID_IN_KEY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;

/**
 * FIX-O6 G-03: o `clientSaleId` da venda offline sai da chave de repetição da tela (`sale_<uuid>`, a mesma em dois cliques ou numa
 * nova tentativa do mesmo carrinho), para a fila (idempotente por `clientSaleId`) e o servidor (`pos-v2:<deviceId>:<clientSaleId>`)
 * não gravarem a venda duas vezes. Chave com UUID → o UUID em minúsculas; chave sem UUID → UUID no formato v5 tirado do SHA-256 da
 * chave (estável); sem chave (ou sem `crypto.subtle`) → UUID aleatório, como antes.
 */
async function offlineClientSaleId(idempotencyKey: string | undefined): Promise<string> {
  const embedded = idempotencyKey ? UUID_IN_KEY.exec(idempotencyKey)?.[0] : undefined;
  if (embedded) return embedded.toLowerCase();
  const subtle = globalThis.crypto?.subtle;
  if (idempotencyKey && subtle) {
    const digest = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(`dz23-pdv-venda-offline:${idempotencyKey}`)));
    const bytes = digest.slice(0, 16);
    bytes[6] = (bytes[6]! & 0x0f) | 0x50;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return globalThis.crypto?.randomUUID?.() ?? makeIdempotencyKey("sale");
}

const SYNC_TIMEOUT_MS = 8_000;
let failedRounds = 0;

/** Texto decimal exato → inteiro na escala (milésimos de quantidade), sem float: "1.5" → 1500. */
function decimalToScaled(value: number, scale: number, field: string): number {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(text);
  const decimals = 10 ** scale;
  if (!match || (match[2] ?? "").length > scale) {
    throw new OfflineBlockedError("POS_OFFLINE_INVALID", `${field}: use no máximo ${scale} casas decimais.`);
  }
  return Number(match[1]) * decimals + Number((match[2] ?? "").padEnd(scale, "0"));
}

async function offlineQueue() {
  return createOfflineQueue(await getPosDb(), sessionScope());
}

/** Envio de uma venda da fila (tempo esgotado em 8 s; sem reenvio automático do cliente HTTP: quem tenta de novo é o executor). */
async function submitQueued(sale: QueuedSale): Promise<SyncSubmitResult> {
  const body = {
    deviceId: sale.deviceId, clientSaleId: sale.clientSaleId, terminalId: sale.terminalId, shiftId: sale.shiftId,
    ...(sale.clientId ? { clientId: sale.clientId } : {}), ...(sale.vendor ? { vendor: sale.vendor } : {}),
    ...(sale.observations ? { observations: sale.observations } : {}),
    items: sale.items.map((item) => ({ productId: item.productId, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, name: item.name })),
    discountCents: sale.discountCents, payments: sale.payments, changeCents: sale.changeCents, offline: { soldAt: sale.soldAt },
  };
  try {
    const response = unwrap<{ result: SyncSubmitResult }>(await api.post(`/api/pos/v2/devices/${encodeURIComponent(sale.deviceId)}/sales`, body, {
      timeoutMs: SYNC_TIMEOUT_MS, retry: false,
    }));
    connection.markUp();
    return response.result;
  } catch (error) {
    const failure = ApiError.from(error, { code: "network" });
    if (failure.isTransient) connection.markDown();
    throw failure;
  }
}

const offline = {
  async deviceId(): Promise<string> {
    return ensureDeviceId(await getPosDb());
  },
  /** O caixa novo (D7) guarda o turno aberto enquanto há internet: a venda offline entra NESTE turno. */
  async rememberShift(context: ShiftContext): Promise<void> {
    await saveShiftContext(await getPosDb(), sessionScope(), context);
  },
  /** Catálogo vendável em cache (vence em 12 h). */
  async saveCatalog(products: readonly CachedProduct[]): Promise<void> {
    await saveCatalog(await getPosDb(), sessionScope(), products);
  },
  /** Grava a venda na fila (só dinheiro e Pix; catálogo em dia; limites de 500 vendas / 24 h). */
  async enqueue(sale: Omit<QueuedSaleInput, "deviceId" | "terminalId" | "shiftId" | "operatorUserId" | "soldAt"> & { soldAt?: string }): Promise<QueuedSale> {
    const db = await getPosDb();
    const scope = sessionScope();
    // FIX-O6 G-01: só vende offline com a confirmação do servidor (`true` gravado pelo heartbeat). Aparelho que nunca recebeu a
    // configuração (novo, IndexedDB limpo, primeira sessão) falha fechado: a venda nasce desligada (PEND-81, ADR-0008 §2.7).
    const enabled = await readOfflineEnabled(db, scope);
    if (enabled === false) {
      throw new OfflineBlockedError("POS_OFFLINE_DISABLED", "Sem internet: a venda offline está desligada nesta empresa. A venda não foi gravada; o carrinho continua na tela.");
    }
    if (enabled !== true) {
      throw new OfflineBlockedError("POS_OFFLINE_DISABLED", "Sem internet: a venda offline ainda não foi confirmada para esta empresa; conecte para atualizar. A venda não foi gravada; o carrinho continua na tela.");
    }
    const shift = await readShiftContext(db, scope);
    if (!shift) {
      throw new OfflineBlockedError("POS_OFFLINE_SHIFT_UNKNOWN", "Sem internet e sem o turno guardado neste aparelho: abra o caixa com internet antes de vender offline.");
    }
    await assertCatalogFresh(db, scope);
    const deviceId = await ensureDeviceId(db);
    return createOfflineQueue(db, scope).enqueue({
      ...sale, deviceId, terminalId: shift.terminalId, shiftId: shift.shiftId, operatorUserId: shift.operatorUserId,
      soldAt: sale.soldAt ?? new Date().toISOString(),
    });
  },
  async list(): Promise<QueuedSale[]> {
    return (await offlineQueue()).list();
  },
  /** Selo e painel "Pendências do caixa": da fila real. */
  async summary() {
    const queue = await offlineQueue();
    const [count, limits, foreign] = await Promise.all([queue.count(), queue.limits(), queue.foreignCount()]);
    return { ...count, limits, foreign, offline: isOffline() };
  },
  /** Heartbeat (a cada 60 s, ao reconectar e ao fim da rodada): pendências e a venda mais antiga para a guarda do fechamento. */
  async heartbeat(): Promise<{ offlineSalesEnabled: boolean } | null> {
    const db = await getPosDb();
    const scope = sessionScope();
    const shift = await readShiftContext(db, scope);
    if (!shift) return null;
    const deviceId = await ensureDeviceId(db);
    const { pending, oldestSoldAt } = await createOfflineQueue(db, scope).count();
    const response = unwrap<{ offlineSalesEnabled: boolean }>(await api.post(`/api/pos/v2/devices/${encodeURIComponent(deviceId)}/heartbeat`, {
      terminalId: shift.terminalId, pendingCount: pending, oldestSoldAt,
    }, { timeoutMs: SYNC_TIMEOUT_MS, retry: false }));
    connection.markUp();
    await saveOfflineEnabled(db, scope, response.offlineSalesEnabled === true);
    return response;
  },
  /** Registra o aparelho no terminal do turno guardado (idempotente; só com a venda offline ligada). */
  async registerDevice(): Promise<void> {
    const db = await getPosDb();
    const shift = await readShiftContext(db, sessionScope());
    if (!shift) return;
    await api.post("/api/pos/v2/devices", { deviceId: await ensureDeviceId(db), terminalId: shift.terminalId }, { timeoutMs: SYNC_TIMEOUT_MS, retry: false });
    connection.markUp();
  },
  /** "Sair": apaga catálogo e estado (menos o deviceId) e mantém a fila com venda não aceita. */
  async logout(): Promise<{ unsent: number; warning: string | null }> {
    return logoutCleanup(await getPosDb());
  },
};

function offlineUnavailable(action: string): never {
  throw new ApiError({
    code: "network",
    message: `${action} exige conexão. As vendas continuam disponíveis no modo offline.`,
  });
}

function cacheRegister(register: CashRegister | null): CashRegister | null {
  usePosStore.setState({ register });
  return register;
}

function cacheSales(remote: Sale[]): Sale[] {
  const pending = usePosStore.getState().sales.filter((sale) => !sale.synced);
  const ids = new Set(remote.map((sale) => sale.id));
  const merged = [...pending.filter((sale) => !ids.has(sale.id)), ...remote];
  usePosStore.setState({ sales: merged });
  return merged;
}

function cacheMovements(movements: CashMovement[]): CashMovement[] {
  usePosStore.setState({ movements });
  return movements;
}

function expectedCashFor(register: CashRegister, sales: Sale[], movements: CashMovement[]) {
  let total = register.initialAmount;

  for (const sale of sales) {
    if (sale.registerId !== register.id || sale.status !== "concluida") continue;
    for (const payment of sale.payments) {
      if (payment.method === "dinheiro") total += payment.amount;
    }
  }

  for (const movement of movements) {
    if (movement.registerId !== register.id) continue;
    total += movement.type === "suprimento" ? movement.amount : -movement.amount;
  }

  return Number(total.toFixed(2));
}

export const posService = {
  async getRegister() {
    if (isOffline()) return usePosStore.getState().register;
    return cacheRegister(unwrap<CashRegister | null>(await api.get("/api/pos/register/current")));
  },
  async getSales() {
    if (isOffline()) return usePosStore.getState().sales;
    return cacheSales(unwrap<Sale[]>(await api.get("/api/pos/sales")));
  },
  async getMovements() {
    if (isOffline()) return usePosStore.getState().movements;
    return cacheMovements(unwrap<CashMovement[]>(await api.get("/api/pos/cash-movements")));
  },
  async getOfflineMode() {
    return isOffline();
  },
  async setOfflineMode(value: boolean) {
    if (!value) await posService.syncOffline();
    usePosStore.getState().setOfflineMode(value);
    return value;
  },
  async openRegister(operator: string, initial: number) {
    if (isOffline()) return offlineUnavailable("Abrir o caixa");
    return unwrap<CashRegister>(await api.post("/api/pos/registers/open", {
      operator,
      initialAmount: initial,
    }));
  },
  async closeRegister(payload: { informedAmount: number; notes?: string }) {
    if (isOffline()) return offlineUnavailable("Fechar o caixa");
    const register = await posService.getRegister();
    if (!register) return null;

    return unwrap<CashRegister>(await api.post(
      `/api/pos/registers/${encodeURIComponent(register.id)}/close`,
      payload,
    ));
  },
  async reopenRegister() {
    if (isOffline()) return offlineUnavailable("Reabrir o caixa");
    const register = await posService.getRegister();
    if (!register) return null;

    return unwrap<CashRegister>(await api.post(
      `/api/pos/registers/${encodeURIComponent(register.id)}/reopen`,
    ));
  },
  async getExpectedCash() {
    const register = await posService.getRegister();
    if (!register) return 0;

    const [sales, movements] = await Promise.all([
      posService.getSales(),
      posService.getMovements(),
    ]);

    return expectedCashFor(register, sales, movements);
  },
  async registerCashMovement(input: {
    type: CashMovementType;
    amount: number;
    reason?: string;
    operator: string;
  }, options: { idempotencyKey?: string } = {}) {
    if (isOffline()) return offlineUnavailable("Registrar sangria ou suprimento");
    // F2-FIX5: chave estável por diálogo aberto. `retry: false` porque o servidor ainda não
    // deduplica movimentos por essa chave; um reenvio automático do cliente HTTP lançaria em dobro.
    return unwrap<CashMovement>(await api.post("/api/pos/cash-movements", input, {
      idempotencyKey: options.idempotencyKey ?? makeIdempotencyKey("cash"),
      retry: false,
    }));
  },
  async finalizeSale(payload: {
    items: SaleItem[];
    payments: SalePayment[];
    discount: number;
    subtotal: number;
    total: number;
    clientId?: string;
    vendor?: string;
    observations?: string;
  }, options: { idempotencyKey?: string } = {}) {
    if (isOffline()) {
      // F5-D6: a venda vai para a fila do IndexedDB (não mais para o zustand), no turno guardado, com o relógio do aparelho.
      const register = usePosStore.getState().register;
      if (!register || register.closedAt) return offlineUnavailable("Registrar a venda");
      const clientSaleId = await offlineClientSaleId(options.idempotencyKey);
      const cashCents = payload.payments.filter((payment) => payment.method === "dinheiro").reduce((sum, payment) => sum + toCents(payment.amount), 0);
      const paidCents = payload.payments.reduce((sum, payment) => sum + toCents(payment.amount), 0);
      // Troco (única conta permitida no navegador, ADR-0008): o que passou do total sai do dinheiro; o servidor confere.
      const changeCents = Math.min(Math.max(paidCents - toCents(payload.total), 0), cashCents);
      const queued = await offline.enqueue({
        clientSaleId,
        items: payload.items.map((item) => ({
          productId: item.productId, name: item.name, qtyMilli: decimalToScaled(item.quantity, 3, "Quantidade"), unitPriceCents: toCents(item.unitPrice),
          discountCents: toCents(item.discount ?? 0),
        })),
        discountCents: toCents(payload.discount),
        payments: payload.payments.map((payment) => ({ method: payment.method, amountCents: toCents(payment.amount) })),
        changeCents,
        ...(payload.clientId ? { clientId: payload.clientId } : {}),
        ...(payload.vendor ? { vendor: payload.vendor } : {}),
        ...(payload.observations ? { observations: payload.observations } : {}),
      });
      const sale: Sale = {
        id: queued.clientSaleId, registerId: queued.shiftId, items: payload.items, payments: payload.payments, discount: payload.discount,
        subtotal: payload.subtotal, total: payload.total, createdAt: queued.soldAt, status: "concluida", synced: false,
        ...(payload.clientId ? { clientId: payload.clientId } : {}), ...(payload.vendor ? { vendor: payload.vendor } : {}),
        ...(payload.observations ? { observations: payload.observations } : {}),
      };
      return sale;
    }
    // F2-FIX5: a tela passa a chave do carrinho; uma nova tentativa reusa a mesma chave e o
    // servidor devolve a venda já gravada em vez de duplicar estoque e financeiro.
    return unwrap<Sale>(await api.post("/api/pos/sales/finalize", payload, {
      idempotencyKey: options.idempotencyKey ?? makeIdempotencyKey("sale"),
    }));
  },
  async cancelSale(input: { id: string; reason: string; operator: string }) {
    if (isOffline()) return offlineUnavailable("Cancelar uma venda");
    return unwrap<Sale>(await api.post(
      `/api/pos/sales/${encodeURIComponent(input.id)}/cancel`,
      { reason: input.reason, operator: input.operator },
    ));
  },
  /**
   * F5-D6: envia a fila do IndexedDB pelo executor (uma por vez, em ordem de `soldAt`; negócio marca e segue; rede para com
   * espera crescente; 401/403 param a rodada) e manda o heartbeat no fim. Nunca lança por rede: o resultado diz onde parou.
   */
  async syncOffline(): Promise<SyncOutcome & { synced: number; at: string }> {
    const queue = await offlineQueue();
    await queue.resetSending();
    await queue.purgeAccepted();
    const stoppedBy = (error: unknown): SyncOutcome["stopped"] => {
      const failure = ApiError.from(error, { code: "network" });
      if (failure.code === "unauthorized") return "sessao";
      if (failure.code === "forbidden") return "permissao";
      if (failure.isTransient) connection.markDown();
      return failure.isTransient ? "rede" : null;
    };
    try {
      await offline.registerDevice();
    } catch (error) {
      const stopped = stoppedBy(error);
      // Venda offline desligada ou terminal trocado: a rodada segue (o servidor recusa e GUARDA cada venda com o motivo).
      if (stopped) {
        failedRounds = stopped === "rede" ? failedRounds + 1 : failedRounds;
        return { accepted: 0, pending: 0, rejected: 0, stopped, retryInMs: null, synced: 0, at: new Date().toISOString() };
      }
    }
    const outcome = await runSync(queue, { submit: submitQueued }, { attempt: failedRounds });
    failedRounds = outcome.stopped === "rede" ? failedRounds + 1 : 0;
    if (outcome.stopped === null) await offline.heartbeat().catch(() => null);
    return { ...outcome, synced: outcome.accepted + outcome.pending + outcome.rejected, at: new Date().toISOString() };
  },
  offline,
  async dashboard() {
    const [register, sales, movements, offlineMode, queue] = await Promise.all([
      posService.getRegister(),
      posService.getSales(),
      posService.getMovements(),
      posService.getOfflineMode(),
      // F5-D6: o contador sai da fila real (antes `pendingSync: 0` fixo); sem IndexedDB, nenhuma pendência local.
      offline.summary().catch(() => ({ pending: 0 })),
    ]);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todays = sales.filter((sale) => new Date(sale.createdAt).getTime() >= today.getTime());
    const concluded = todays.filter((sale) => sale.status === "concluida");
    const totalSold = concluded.reduce((acc, sale) => acc + sale.total, 0);
    const itemsSold = concluded.reduce(
      (acc, sale) => acc + sale.items.reduce((itemAcc, item) => itemAcc + item.quantity, 0),
      0,
    );
    const byMethod: Record<string, number> = {};

    for (const sale of concluded) {
      for (const payment of sale.payments) {
        byMethod[payment.method] = (byMethod[payment.method] ?? 0) + payment.amount;
      }
    }

    return {
      register,
      salesToday: concluded.length,
      totalSold,
      averageTicket: concluded.length ? totalSold / concluded.length : 0,
      itemsSold,
      cancellations: todays.filter((sale) => sale.status === "cancelada").length,
      byMethod,
      pendingSync: queue.pending,
      offlineMode,
      expectedCash: register ? expectedCashFor(register, sales, movements) : 0,
    };
  },
};

export type {
  PaymentMethod,
  SaleItem,
  SalePayment,
  Sale,
  CashRegister,
  CashMovement,
  CashMovementType,
  SaleStatus,
  RegisterStatus,
};
