import { ApiError } from "@/lib/http/ApiError";
import type { OfflineQueue, QueuedSale } from "./offline-queue";

/**
 * F5-D6 (ADR-0008 §2.10): executor da sincronização. UMA venda por vez, em ordem de `soldAt` (empate por `clientSaleId`), só as da
 * empresa da sessão (a fila já filtra). Resposta de negócio (aceita, pendencia_estoque, recusada) marca a venda e SEGUE para a
 * próxima; rede, tempo esgotado, 429 ou 5xx (e conflito de gravação ao mesmo tempo) deixam a venda `na_fila` e param a rodada com
 * a espera crescente (5 s, 15 s, 60 s, até 5 min); 401 para a rodada (sessão vencida: a fila fica e o PDV pede login); 403 para a
 * rodada desta sessão (outra pessoa com permissão pode enviar). Com `navigator.locks`, duas abas não rodam juntas
 * (`dz23-pdv-sync`); a garantia contra duplicidade é sempre o servidor (chave derivada pos-v2:<deviceId>:<clientSaleId>).
 */
export interface SyncSubmitResult {
  state: "aceita" | "pendencia_estoque" | "recusada";
  saleId: string | null;
  offlineSaleId?: string | null;
  replayed?: boolean;
  reason?: { code: string; message: string };
}

export interface SyncApi {
  submit(sale: QueuedSale): Promise<SyncSubmitResult>;
}

export interface SyncOutcome {
  accepted: number;
  pending: number;
  rejected: number;
  /** Por que a rodada parou antes do fim: `sessao` (401), `permissao` (403), `rede` (rede/5xx/tempo). */
  stopped: "sessao" | "permissao" | "licenca" | "rede" | null;
  /** Espera até a próxima rodada (só quando parou por rede). */
  retryInMs: number | null;
}

export interface SyncOptions {
  /** Quantas rodadas seguidas já pararam por rede (para a espera crescente). */
  attempt?: number;
  /** `navigator.locks` (ou um substituto nos testes); `null` = sem trava entre abas. */
  locks?: { request<T>(name: string, callback: () => Promise<T>): Promise<T> } | null;
}

export const SYNC_LOCK_NAME = "dz23-pdv-sync";
const RETRY_STEPS_MS = [5_000, 15_000, 60_000, 300_000] as const;
const RETRY_CODES = new Set(["POS_SALE_CONCURRENT_UPDATE", "POS_FINALIZE_IN_PROGRESS", "INVENTORY_CONCURRENT_UPDATE", "POS_OFFLINE_CONCURRENT_UPDATE"]);

export function retryDelayMs(attempt: number): number {
  return RETRY_STEPS_MS[Math.min(Math.max(Math.trunc(attempt), 0), RETRY_STEPS_MS.length - 1)]!;
}

type Failure = "sessao" | "permissao" | "licenca" | "rede" | "negocio";

export function classifySyncError(error: unknown): Failure {
  const failure = error instanceof ApiError ? error : ApiError.from(error, { code: "network" });
  const status = failure.httpStatus ?? 0;
  if (failure.code === "unauthorized" || status === 401) return "sessao";
  if (failure.code === "forbidden" || status === 403) return "permissao";
  // Assinatura do DZ23 vencida. A venda já aconteceu no balcão: fica na fila até a assinatura voltar, nunca "recusada".
  if (status === 402) return "licenca";
  if (failure.isTransient || status === 408 || status >= 500 || failure.code === "parse" || failure.code === "unknown") return "rede";
  const serverCode = typeof failure.details?.code === "string" ? failure.details.code : String(failure.details?.serverCode ?? "");
  if (status === 409 && (RETRY_CODES.has(serverCode) || serverCode.endsWith("_CONCURRENT_UPDATE") || serverCode === "")) return "rede";
  return "negocio";
}

function browserLocks(): SyncOptions["locks"] {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? { request: <T>(name: string, callback: () => Promise<T>) => locks.request(name, callback) as Promise<T> } : null;
}

async function round(queue: OfflineQueue, api: SyncApi, attempt: number): Promise<SyncOutcome> {
  const outcome: SyncOutcome = { accepted: 0, pending: 0, rejected: 0, stopped: null, retryInMs: null };
  // J2-D16: dentro da trava, "enviando" só pode ser sobra de uma página fechada no meio do envio. Fora dela, a segunda aba devolvia
  // para a fila a venda que a primeira ainda estava mandando.
  await queue.resetSending();
  const waiting = (await queue.list()).filter((item) => item.state === "na_fila");
  for (const item of waiting) {
    await queue.mark(item.clientSaleId, "enviando");
    let result: SyncSubmitResult;
    try {
      result = await api.submit(item);
    } catch (error) {
      const kind = classifySyncError(error);
      if (kind === "negocio") {
        // Erro de negócio que o servidor não guardou (formato): fica recusada AQUI, visível, e a rodada segue.
        await queue.mark(item.clientSaleId, "recusada", error instanceof Error ? error.message : "O servidor recusou esta venda.");
        outcome.rejected += 1;
        continue;
      }
      await queue.mark(item.clientSaleId, "na_fila", item.reason);
      outcome.stopped = kind;
      if (kind === "rede") outcome.retryInMs = retryDelayMs(attempt);
      return outcome;
    }
    const reason = result.state === "aceita" ? null : (result.reason?.message ?? null);
    await queue.mark(item.clientSaleId, result.state, reason, { offlineSaleId: result.offlineSaleId ?? null, saleId: result.saleId });
    if (result.state === "aceita") outcome.accepted += 1;
    else if (result.state === "pendencia_estoque") outcome.pending += 1;
    else outcome.rejected += 1;
  }
  return outcome;
}

export async function runSync(queue: OfflineQueue, api: SyncApi, options: SyncOptions = {}): Promise<SyncOutcome> {
  const attempt = options.attempt ?? 0;
  const locks = options.locks === undefined ? browserLocks() : options.locks;
  if (!locks) return round(queue, api, attempt);
  return locks.request(SYNC_LOCK_NAME, () => round(queue, api, attempt));
}
