/**
 * POS service: a fila offline do caixa (IndexedDB) e a leitura das vendas antigas.
 * F5-L1 (ADR-0008 §8): o caminho antigo em reais (abrir/fechar/reabrir caixa, vender, cancelar, sangria pela rota antiga, o
 * painel calculado no navegador e o interruptor manual de "modo offline" com o store zustand) saiu; o caixa é a API v2.
 *
 * F5-D6 (ADR-0008 §2.6–§2.10): a venda sem internet vai para a fila do IndexedDB (`features/pos/offline`), com o turno e o
 * terminal EM QUE FOI FEITA, `soldAt` do aparelho e valores em centavos e milésimos; `syncOffline` chama o executor
 * (`sync-runner`) contra `POST /api/pos/v2/devices/:id/sales`, uma por vez, e o heartbeat leva as pendências ao servidor (a guarda
 * do fechamento lê). O contador do painel sai da fila real. Queda detectada por falha de envio ou `navigator.onLine` falso.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { useAuthStore } from "@/stores/authStore";
import { assertCatalogFresh, saveCatalog, type CachedProduct } from "@/features/pos/offline/catalog-cache";
import {
  connection,
  ensureDeviceId,
  logoutCleanup,
  readOfflineEnabled,
  readOfflineRules,
  readRegisteredTerminal,
  readShiftContext,
  saveOfflineEnabled,
  saveRegisteredTerminal,
  saveShiftContext,
  type ShiftContext,
} from "@/features/pos/offline/device";
import { readDeviceReceipt, recordDevicePrint, saveReceiptHeader, sendDevicePrints, type DeviceReceipt } from "@/features/pos/offline/device-receipt";
import type { ReceiptHeader, ReceiptPaper } from "@/features/pos/api";
import { getPosDb, scopeKeyOf, type PosDb } from "@/features/pos/offline/idb";
import { createOfflineQueue, OfflineBlockedError, type QueuedSale, type QueuedSaleInput } from "@/features/pos/offline/offline-queue";
import { retryDelayMs, runSync, type SyncOutcome, type SyncSubmitResult } from "@/features/pos/offline/sync-runner";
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


/** Sem internet: detectado (falha de envio, `navigator.onLine`); não há interruptor manual (F5-L1). */
function isOffline(): boolean {
  return connection.isOffline();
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

const SYNC_TIMEOUT_MS = 8_000;
/**
 * J2-D16: a fila sobe sozinha, então o erro dela não passa pelo aviso geral (que cobre a tela inteira num 5xx e pararia o caixa a cada
 * nova tentativa): quem chamou recebe onde parou, e a venda continua na fila.
 */
const QUIET = { skipGlobalErrorHandler: true } as const;
type QuietOptions = { skipGlobalErrorHandler?: true };
let failedRounds = 0;

async function offlineQueue() {
  return createOfflineQueue(await getPosDb(), sessionScope());
}

/** Envio de uma venda da fila (tempo esgotado em 8 s; sem reenvio automático do cliente HTTP: quem tenta de novo é o executor). */
async function submitQueued(sale: QueuedSale): Promise<SyncSubmitResult> {
  // J2-D16: trocou de empresa no meio da rodada. A venda é da empresa anterior e não sai com a sessão da nova: a rodada para e ela fica na fila.
  if (scopeKeyOf(sessionScope()) !== sale.scopeKey) throw new ApiError({ code: "forbidden", message: "A empresa da sessão mudou durante o envio." });
  const body = {
    deviceId: sale.deviceId, clientSaleId: sale.clientSaleId, terminalId: sale.terminalId, shiftId: sale.shiftId,
    ...(sale.clientId ? { clientId: sale.clientId } : {}), ...(sale.vendor ? { vendor: sale.vendor } : {}),
    ...(sale.observations ? { observations: sale.observations } : {}),
    items: sale.items.map((item) => ({ productId: item.productId, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents, name: item.name })),
    discountCents: sale.discountCents, payments: sale.payments, changeCents: sale.changeCents, offline: { soldAt: sale.soldAt },
  };
  try {
    const response = unwrap<{ result: SyncSubmitResult }>(await api.post(`/api/pos/v2/devices/${encodeURIComponent(sale.deviceId)}/sales`, body, {
      timeoutMs: SYNC_TIMEOUT_MS, retry: false, ...QUIET,
    }));
    connection.markUp();
    return response.result;
  } catch (error) {
    const failure = ApiError.from(error, { code: "network" });
    if (failure.isTransient) connection.markDown();
    throw failure;
  }
}

/**
 * FUSO-3: o servidor só aceita o sinal de aparelho registrado (404 nos outros, a cada minuto). Quando o aparelho não pode ser registrado
 * (FIX-F6-FINAL: venda offline desligada), pergunta a lista do terminal e só manda o sinal quando estiver nela. Sem resposta (rede, sem acesso à lista), manda como sempre mandou: a
 * guarda do fechamento prefere um aviso a mais a uma venda pendente calada.
 */
async function knownByServer(db: PosDb, scope: { tenantId: string; companyId: string }, terminalId: string, deviceId: string): Promise<boolean> {
  if (await readRegisteredTerminal(db, scope) === terminalId) return true;
  let known: boolean;
  try {
    const { devices } = unwrap<{ devices: Array<{ deviceId: string }> }>(await api.get("/api/pos/v2/devices", { query: { terminalId }, skipGlobalErrorHandler: true, retry: false }));
    known = devices.some((device) => device.deviceId.toLowerCase() === deviceId.toLowerCase());
  } catch {
    return true;
  }
  if (known) await saveRegisteredTerminal(db, scope, terminalId);
  return known;
}

/** A empresa ligou a venda sem internet? `null` = não deu para saber (rede, perfil). */
async function companySellsOffline(): Promise<boolean | null> {
  try {
    const { settings } = unwrap<{ settings: { offlineSalesEnabled: boolean } }>(await api.get("/api/pos/v2/settings", { skipGlobalErrorHandler: true, retry: false }));
    return settings.offlineSalesEnabled === true;
  } catch {
    return null;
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
    const db = await getPosDb();
    const scope = sessionScope();
    const queue = createOfflineQueue(db, scope);
    const [count, limits, foreign, shift] = await Promise.all([queue.count(), queue.limits(), queue.foreignCount(), readShiftContext(db, scope)]);
    // FIX-O13C (R2-B-01): o turno guardado, para a tela dizer qual recusa local segura o fechamento (só a do turno dela).
    return { ...count, limits, foreign, offline: isOffline(), shiftId: shift?.shiftId ?? null };
  },
  /** Heartbeat (a cada 60 s, ao reconectar e ao fim da rodada): pendências e a venda mais antiga para a guarda do fechamento. */
  async heartbeat(options: QuietOptions = {}): Promise<{ offlineSalesEnabled: boolean } | null> {
    const db = await getPosDb();
    const scope = sessionScope();
    const shift = await readShiftContext(db, scope);
    if (!shift) return null;
    const deviceId = await ensureDeviceId(db);
    const queue = createOfflineQueue(db, scope);
    const { pending, oldestSoldAt: oldestUnsent } = await queue.count();
    // FIX-O10B (B-03): a venda recusada só aqui (o servidor não guardou) também segura o fechamento do turno.
    // FIX-O13C (R2-B-01): só do turno em que foi feita (o guardado agora); a de turno anterior não prende os turnos seguintes.
    const local = await queue.unsyncedRejected(shift.shiftId);
    // FIX-F6-FINAL (R-F6-45, ponto 2): aparelho novo é registrado AQUI, com internet, e não só depois de ela cair e voltar. Só na empresa que
    // ligou a venda offline (PEND-81: nasce desligada); nas outras nada é registrado e a venda sem internet segue recusada.
    if (await readRegisteredTerminal(db, scope) !== shift.terminalId) {
      const sellsOffline = await companySellsOffline();
      if (sellsOffline) await offline.registerDevice(options);
      else {
        if (sellsOffline === false) {
          await saveOfflineEnabled(db, scope, false);
          if (pending + local.count === 0) return null;
        }
        if (!(await knownByServer(db, scope, shift.terminalId, deviceId))) return null;
      }
    }
    const oldestSoldAt = [oldestUnsent, local.oldestSoldAt].filter((value): value is string => value !== null).sort()[0] ?? null;
    const response = unwrap<{ offlineSalesEnabled: boolean; serverTime?: string; queueMaxCents?: number; sellUntil?: string | null }>(await api.post(`/api/pos/v2/devices/${encodeURIComponent(deviceId)}/heartbeat`, {
      terminalId: shift.terminalId, pendingCount: pending + local.count, oldestSoldAt,
    }, { timeoutMs: SYNC_TIMEOUT_MS, retry: false, ...options }));
    connection.markUp();
    // SEG-13: o que o servidor não respondeu desta vez (cobrança fora do ar) continua como este aparelho já sabia.
    const { queueMaxCents, sellUntil } = { ...await readOfflineRules(db, scope), ...response };
    await saveOfflineEnabled(db, scope, response.offlineSalesEnabled === true, {
      ...(queueMaxCents === undefined ? {} : { queueMaxCents }), ...(sellUntil === undefined ? {} : { sellUntil }),
      ...(response.serverTime ? { serverAt: response.serverTime, deviceAt: new Date().toISOString() } : {}),
    });
    return response;
  },
  /** Registra o aparelho no terminal do turno guardado (idempotente; só com a venda offline ligada). */
  async registerDevice(options: QuietOptions = {}): Promise<void> {
    const db = await getPosDb();
    const scope = sessionScope();
    const shift = await readShiftContext(db, scope);
    if (!shift) return;
    await api.post("/api/pos/v2/devices", { deviceId: await ensureDeviceId(db), terminalId: shift.terminalId }, { timeoutMs: SYNC_TIMEOUT_MS, retry: false, ...options });
    await saveRegisteredTerminal(db, scope, shift.terminalId);
    connection.markUp();
  },
  /** Guarda o cabeçalho do comprovante deste terminal enquanto há internet. */
  async rememberReceiptHeader(terminalId: string): Promise<void> {
    const scope = sessionScope();
    const { header } = unwrap<{ header: ReceiptHeader }>(await api.get(`/api/pos/v2/terminals/${encodeURIComponent(terminalId)}/receipt-header`, { skipGlobalErrorHandler: true, retry: false }));
    await saveReceiptHeader(await getPosDb(), scope, terminalId, header);
  },
  /** Comprovante de uma venda que está neste aparelho; `null` = não está mais. */
  async deviceReceipt(clientSaleId: string): Promise<DeviceReceipt | null> {
    return readDeviceReceipt(await getPosDb(), sessionScope(), clientSaleId);
  },
  /** Conta a via que saiu deste aparelho; vai para a trilha quando a venda for aceita. */
  async registerDevicePrint(clientSaleId: string, printId: string, paper: ReceiptPaper): Promise<number> {
    return recordDevicePrint(await getPosDb(), sessionScope(), clientSaleId, printId, paper);
  },
  /** "Sair": apaga catálogo e estado (menos o deviceId) e mantém a fila com venda não aceita. */
  async logout(): Promise<{ unsent: number; warning: string | null }> {
    return logoutCleanup(await getPosDb());
  },
};

type SyncRound = SyncOutcome & { synced: number; at: string };

/** J2-D16: uma sincronização por vez nesta aba; quem chama no meio recebe o resultado da que já corre (entre abas: `navigator.locks`). */
let syncing: { scope: string; round: Promise<SyncRound> } | null = null;

/** Uma rodada inteira: registra o aparelho, envia a fila, manda as vias impressas e o heartbeat. */
async function sendQueue(): Promise<SyncRound> {
  const queue = await offlineQueue();
  await queue.purgeAccepted();
  const stoppedBy = (error: unknown): SyncOutcome["stopped"] => {
    const failure = ApiError.from(error, { code: "network" });
    if (failure.code === "unauthorized") return "sessao";
    if (failure.code === "forbidden") return "permissao";
    if (failure.httpStatus === 402) return "licenca";
    if (failure.isTransient) connection.markDown();
    return failure.isTransient ? "rede" : null;
  };
  try {
    await offline.registerDevice(QUIET);
  } catch (error) {
    const stopped = stoppedBy(error);
    // Venda offline desligada ou terminal trocado: a rodada segue (o servidor recusa e GUARDA cada venda com o motivo).
    if (stopped) {
      const retryInMs = stopped === "rede" ? retryDelayMs(failedRounds) : null;
      failedRounds = stopped === "rede" ? failedRounds + 1 : failedRounds;
      return { accepted: 0, pending: 0, rejected: 0, stopped, retryInMs, synced: 0, at: new Date().toISOString() };
    }
  }
  const outcome = await runSync(queue, { submit: submitQueued }, { attempt: failedRounds });
  failedRounds = outcome.stopped === "rede" ? failedRounds + 1 : 0;
  await sendDevicePrints(await getPosDb(), await queue.list(), (saleId, print) => api.post(`/api/pos/v2/sales/${encodeURIComponent(saleId)}/receipt/prints`,
    { printId: print.printId, paper: print.paper, printedAt: print.at }, { timeoutMs: SYNC_TIMEOUT_MS, retry: false, skipGlobalErrorHandler: true }));
  if (outcome.stopped === null) await offline.heartbeat(QUIET).catch(() => null);
  return { ...outcome, synced: outcome.accepted + outcome.pending + outcome.rejected, at: new Date().toISOString() };
}

export const posService = {
  /** Vendas do caminho antigo, só leitura (reais convertidos pelo servidor a partir dos centavos; aba Avançado e relatórios). */
  async getSales() {
    return unwrap<Sale[]>(await api.get("/api/pos/sales"));
  },
  /**
   * F5-D6: envia a fila do IndexedDB pelo executor (uma por vez, em ordem de `soldAt`; negócio marca e segue; rede para com
   * espera crescente; 401/403 param a rodada) e manda o heartbeat no fim. Nunca lança por rede: o resultado diz onde parou.
   */
  async syncOffline(): Promise<SyncRound> {
    const scope = scopeKeyOf(sessionScope());
    if (syncing?.scope === scope) return syncing.round;
    const previous = syncing?.round;
    const round = (async () => {
      await previous?.catch(() => null);
      return sendQueue();
    })();
    syncing = { scope, round };
    try {
      return await round;
    } finally {
      if (syncing?.round === round) syncing = null;
    }
  },
  offline,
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
