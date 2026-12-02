import { describe, expect, it, vi } from 'vitest';

import { posSalesSyncTaskId, reprocessPendingSalesSync, syncSaleToSalesDomain } from '../api/src/pos/pos-sales-sync.js';

import type { PosSalesSyncDeps, PosSalesSyncStore } from '../api/src/pos/pos-sales-sync.js';
import type { PosSale } from '../api/src/pos/index.js';

/*
 * F2-FIX13 (item 3): a venda do PDV vai para Vendas (espelho + comissão da C6) DEPOIS do commit do caixa.
 * Antes, a falha só ia para o log: a venda ficava sem espelho/comissão sem ninguém saber. Agora a
 * pendência nasce na MESMA transação da venda/cancelamento (pos_sale_sales_sync, no repositório) e:
 *   - deu certo → a pendência vira "feita";
 *   - falhou → a pendência fica, conta a tentativa com o código do erro (sem dado pessoal) e abre UMA
 *     tarefa para quem opera; a resposta do caixa continua de sucesso (a venda já está gravada);
 *   - a próxima venda, o cancelamento ou o fechamento do caixa reprocessam as pendências (idempotente).
 */
const scope = { tenantId: 't-1', companyId: 'c-1', businessUnitIds: [] as string[] };

function sale(id: string, overrides: Partial<PosSale> = {}): PosSale {
  return {
    id, registerId: 'r-1', items: [{ productId: 'p-1', name: 'Corte', unitPrice: 60, quantity: 1 }], discount: 0, subtotal: 60, total: 60,
    payments: [{ method: 'pix', amount: 60 }], createdAt: '2026-12-02T12:00:00.000Z', status: 'concluida', synced: true, ...overrides,
  };
}

function fakeStore(pending: Array<{ saleId: string; action: 'espelhar' | 'cancelar' }> = [], sales: PosSale[] = []) {
  const store: PosSalesSyncStore & { done: string[]; failed: Array<{ saleId: string; action: string; code: string }> } = {
    done: [],
    failed: [],
    listPendingSalesSync: vi.fn(async () => pending.filter((item) => !store.done.includes(`${item.saleId}:${item.action}`))),
    completeSalesSync: vi.fn(async (_scope, item) => { store.done.push(`${item.saleId}:${item.action}`); }),
    failSalesSync: vi.fn(async (_scope, item) => { store.failed.push({ saleId: item.saleId, action: item.action, code: item.code }); }),
    getSaleForSync: vi.fn(async (_scope, saleId: string) => sales.find((item) => item.id === saleId) ?? null),
  };
  return store;
}

function deps(store: PosSalesSyncStore, run: PosSalesSyncDeps['run']) {
  const log = { error: vi.fn<(payload: Record<string, unknown>, message: string) => void>() };
  return { store, run, log } satisfies PosSalesSyncDeps;
}

describe('F2-FIX13: pendência da venda do PDV para Vendas (espelho e comissão)', () => {
  it('deu certo: marca a pendência como feita e não abre tarefa', async () => {
    const store = fakeStore();
    const run = vi.fn(async () => undefined);
    await expect(syncSaleToSalesDomain(deps(store, run), scope, sale('s-1'), 'espelhar', 'user-1')).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ id: 's-1' }), 'espelhar');
    expect(store.done).toEqual(['s-1:espelhar']);
    expect(store.failed).toEqual([]);
  });

  it('falhou: não estoura (a venda já está gravada), conta a tentativa com o código do erro e abre a tarefa; o log não leva dado da venda além do id', async () => {
    const store = fakeStore();
    const failure = Object.assign(new Error('Maria Souza, CPF 529.982.247-25'), { code: 'SALES_PARTY_NOT_CUSTOMER' });
    const d = deps(store, vi.fn(async () => { throw failure; }));
    await expect(syncSaleToSalesDomain(d, scope, sale('s-2'), 'espelhar', 'user-1')).resolves.toBe(false);
    expect(store.done).toEqual([]);
    expect(store.failed).toEqual([{ saleId: 's-2', action: 'espelhar', code: 'SALES_PARTY_NOT_CUSTOMER' }]);
    expect(store.failSalesSync).toHaveBeenCalledWith(scope, expect.objectContaining({ saleId: 's-2', action: 'espelhar', code: 'SALES_PARTY_NOT_CUSTOMER', actorId: 'user-1' }));
    // Erro sem código (ou com texto livre) vira um código fixo: a mensagem pode ter dado pessoal.
    const other = fakeStore();
    await syncSaleToSalesDomain(deps(other, vi.fn(async () => { throw new Error('conexão caiu para Maria'); })), scope, sale('s-3'), 'cancelar', 'user-1');
    expect(other.failed).toEqual([{ saleId: 's-3', action: 'cancelar', code: 'POS_SALES_SYNC_FAILED' }]);
  });

  it('nem a gravação da falha derruba a resposta do caixa (vai para o log)', async () => {
    const store = fakeStore();
    store.failSalesSync = vi.fn(async () => { throw new Error('banco fora'); });
    const d = deps(store, vi.fn(async () => { throw new Error('x'); }));
    await expect(syncSaleToSalesDomain(d, scope, sale('s-4'), 'espelhar', 'user-1')).resolves.toBe(false);
    expect(d.log.error).toHaveBeenCalled();
  });

  it('reprocessa as pendências (espelho antes do cancelamento da mesma venda), pula a venda que esta unidade não vê e é idempotente', async () => {
    const store = fakeStore(
      [{ saleId: 's-5', action: 'espelhar' }, { saleId: 's-5', action: 'cancelar' }, { saleId: 's-6', action: 'espelhar' }, { saleId: 'invisivel', action: 'espelhar' }],
      [sale('s-5', { status: 'cancelada', cancelReason: 'erro' }), sale('s-6')],
    );
    const calls: string[] = [];
    const run = vi.fn(async (item: PosSale, action: string) => { calls.push(`${item.id}:${action}`); if (item.id === 's-6') throw Object.assign(new Error('x'), { code: 'SALES_FINANCE_REF_UNKNOWN' }); });
    const result = await reprocessPendingSalesSync(deps(store, run), scope, 'user-2');
    expect(calls).toEqual(['s-5:espelhar', 's-5:cancelar', 's-6:espelhar']);
    expect(result).toEqual({ done: 2, failed: 1 });
    expect(store.done).toEqual(['s-5:espelhar', 's-5:cancelar']);
    expect(store.failed).toEqual([{ saleId: 's-6', action: 'espelhar', code: 'SALES_FINANCE_REF_UNKNOWN' }]);
    // De novo: só a que falhou volta.
    calls.length = 0;
    await reprocessPendingSalesSync(deps(store, vi.fn(async (item: PosSale, action: string) => { calls.push(`${item.id}:${action}`); })), scope, 'user-2');
    expect(calls).toEqual(['s-6:espelhar']);
  });

  it('a listagem que falha não derruba a operação do caixa', async () => {
    const store = fakeStore();
    store.listPendingSalesSync = vi.fn(async () => { throw new Error('fora'); });
    const d = deps(store, vi.fn());
    await expect(reprocessPendingSalesSync(d, scope, 'user-2')).resolves.toEqual({ done: 0, failed: 0 });
    expect(d.log.error).toHaveBeenCalled();
  });

  it('id da tarefa: HKDF da empresa, venda e ação (mesma pendência → mesma tarefa; outra empresa → outra)', () => {
    const a = posSalesSyncTaskId(scope, 's-1', 'espelhar');
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(posSalesSyncTaskId(scope, 's-1', 'espelhar')).toBe(a);
    expect(posSalesSyncTaskId(scope, 's-1', 'cancelar')).not.toBe(a);
    expect(posSalesSyncTaskId({ ...scope, companyId: 'c-2' }, 's-1', 'espelhar')).not.toBe(a);
  });
});
