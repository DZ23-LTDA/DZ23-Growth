import { hkdfSync } from 'node:crypto';

import type { PosSale, PosScope } from './pos.types.js';

/**
 * F2-FIX13 (item 3): a venda do PDV em Vendas (espelho + comissão da C6) e o cancelamento do espelho
 * acontecem DEPOIS do commit do caixa (o domínio de vendas tem a própria transação e trilha). Para
 * nenhuma venda ficar sem espelho/comissão sem ninguém saber:
 *   1. a pendência (`pos_sale_sales_sync`, ação `espelhar` ou `cancelar`) nasce na MESMA transação que
 *      conclui/cancela a venda (`PosRepository`);
 *   2. logo depois do commit o servidor tenta (`syncSaleToSalesDomain`): deu certo → "feita"; falhou →
 *      fica pendente, conta a tentativa com o CÓDIGO do erro (a mensagem pode ter dado pessoal) e abre
 *      uma tarefa em Tarefas para quem opera (uma por venda e ação: id HKDF);
 *   3. a próxima venda, o cancelamento e o fechamento do caixa reprocessam as pendências da empresa
 *      (`reprocessPendingSalesSync`), espelho antes do cancelamento da mesma venda. É idempotente: a
 *      venda em Vendas usa a chave `pdv-venda:<id>` e o cancelamento de espelho já cancelado não muda nada.
 * Nada aqui derruba a resposta do caixa: a venda já está gravada.
 */
export type PosSalesSyncAction = 'espelhar' | 'cancelar';

export interface PosSalesSyncPending {
  saleId: string;
  action: PosSalesSyncAction;
}

export interface PosSalesSyncStore {
  listPendingSalesSync(scope: PosScope, limit: number): Promise<PosSalesSyncPending[]>;
  completeSalesSync(scope: PosScope, item: PosSalesSyncPending & { actorId: string }): Promise<void>;
  failSalesSync(scope: PosScope, item: PosSalesSyncPending & { actorId: string; code: string }): Promise<void>;
  /** A venda como esta unidade vê (`null`: não vê ou não existe — fica para quem vê). */
  getSaleForSync(scope: PosScope, saleId: string): Promise<PosSale | null>;
}

export interface PosSalesSyncDeps {
  store: PosSalesSyncStore;
  /** Leva a venda para Vendas (`espelhar`) ou cancela o espelho (`cancelar`). */
  run: (sale: PosSale, action: PosSalesSyncAction) => Promise<unknown>;
  log: { error: (payload: Record<string, unknown>, message: string) => void };
}

/** Quantas pendências cada operação do caixa reprocessa (as mais antigas primeiro). */
export const POS_SALES_SYNC_BATCH = 20;
export const POS_SALES_SYNC_FAILED_CODE = 'POS_SALES_SYNC_FAILED';

/** Código do erro, sem a mensagem (que pode ter nome ou documento). */
export function salesSyncErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,99}$/u.test(code) ? code : POS_SALES_SYNC_FAILED_CODE;
}

/** Id da tarefa da pendência (UUID v8 por HKDF): a mesma pendência nunca abre duas tarefas. */
export function posSalesSyncTaskId(scope: Pick<PosScope, 'tenantId' | 'companyId'>, saleId: string, action: PosSalesSyncAction): string {
  const material = `f2-fix13:pos-sales-sync\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${saleId}\u0000${action}`;
  const hex = Buffer.from(hkdfSync('sha256', material, 'dz23:pos-sales-sync-task-id:v1', '', 16)).toString('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Tenta levar a venda (ou o cancelamento) para Vendas; `true` = feito. Nunca lança. */
export async function syncSaleToSalesDomain(deps: PosSalesSyncDeps, scope: PosScope, sale: PosSale, action: PosSalesSyncAction, actorId: string): Promise<boolean> {
  const item = { saleId: sale.id, action, actorId };
  try {
    await deps.run(sale, action);
  } catch (error) {
    const code = salesSyncErrorCode(error);
    deps.log.error({ tenantId: scope.tenantId, companyId: scope.companyId, saleId: sale.id, action, code }, 'POS sale sync to sales domain failed after commit (pending kept)');
    try {
      await deps.store.failSalesSync(scope, { ...item, code });
    } catch (recordError) {
      deps.log.error({ tenantId: scope.tenantId, companyId: scope.companyId, saleId: sale.id, action, code: salesSyncErrorCode(recordError) }, 'POS sale sync failure could not be recorded (pending kept)');
    }
    return false;
  }
  try {
    await deps.store.completeSalesSync(scope, item);
  } catch (error) {
    // Ficou pendente: o próximo reprocesso repete (idempotente) e marca.
    deps.log.error({ tenantId: scope.tenantId, companyId: scope.companyId, saleId: sale.id, action, code: salesSyncErrorCode(error) }, 'POS sale sync done but not marked (will retry)');
  }
  return true;
}

/** Reprocessa as pendências da empresa (lote pequeno). Nunca lança. */
export async function reprocessPendingSalesSync(deps: PosSalesSyncDeps, scope: PosScope, actorId: string, limit = POS_SALES_SYNC_BATCH): Promise<{ done: number; failed: number }> {
  const result = { done: 0, failed: 0 };
  let pending: PosSalesSyncPending[];
  try {
    pending = await deps.store.listPendingSalesSync(scope, limit);
  } catch (error) {
    deps.log.error({ tenantId: scope.tenantId, companyId: scope.companyId, code: salesSyncErrorCode(error) }, 'POS pending sales sync could not be listed');
    return result;
  }
  const order = (item: PosSalesSyncPending) => (item.action === 'espelhar' ? 0 : 1);
  const sorted = pending.map((item, index) => ({ item, index })).sort((a, b) => (a.item.saleId === b.item.saleId ? order(a.item) - order(b.item) : a.index - b.index));
  for (const { item } of sorted) {
    let sale: PosSale | null;
    try {
      sale = await deps.store.getSaleForSync(scope, item.saleId);
    } catch (error) {
      deps.log.error({ tenantId: scope.tenantId, companyId: scope.companyId, saleId: item.saleId, code: salesSyncErrorCode(error) }, 'POS pending sale could not be read');
      continue;
    }
    if (!sale) continue;
    if (await syncSaleToSalesDomain(deps, scope, sale, item.action, actorId)) result.done += 1;
    else result.failed += 1;
  }
  return result;
}
