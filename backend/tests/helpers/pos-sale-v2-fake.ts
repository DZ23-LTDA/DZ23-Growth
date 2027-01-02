import { randomUUID } from 'node:crypto';

import { TefSaleLinkError } from '../../api/src/pos/tef/index.js';

import type { PostedMovement, StockMovementRequest, StoredMovementRow } from '../../api/src/inventory/ledger/index.js';
import type { ClaimResult, NewSaleV2, SaleV2Backend, SaleV2CatalogProduct, SaleV2ShiftRow, StoredSaleV2 } from '../../api/src/pos/sales-v2/index.js';
import type { CardTransactionRow } from '../../api/src/pos/tef/index.js';

/*
 * F5-D3: backend de TESTE da venda v2 (memória) que REGISTRA a ordem das chamadas em `log`. Usado pelos testes do serviço e das
 * rotas; as travas de verdade estão provadas no Postgres (f5-pdv-venda.integration.test.ts). Dados SINTETICOS.
 */
export const tenantId = 'tenant_1';
export const companyId = 'company-1';
export const terminalId = randomUUID();
export const shiftId = randomUUID();
export const locationId = randomUUID();
export const PRODUTO = randomUUID();
export const SERVICO = randomUUID();
export const KIT = randomUUID();
export const PARTE = randomUUID();
export const PARTE_ZERO = randomUUID();
export const TEF = randomUUID();
/** FIX-O13C (H-01): a única pessoa (cliente) da empresa do dublê. */
export const CLIENTE = randomUUID();

export type Log = string[];

export function fakeSaleV2Backend(options: {
  shiftUnderLock?: Partial<SaleV2ShiftRow>; tefFails?: boolean; stockError?: Error; shiftOwner?: string; cancelConflict?: boolean;
  /** FIX-F5-O4 (B1): unidade do turno (a reivindicação da chave fica nela, como no banco). */
  shiftUnit?: string;
  /** SEG-13: limite de desconto da empresa (pontos-base); padrão 10 000, sem limite. */
  maxDiscountBp?: number;
} = {}) {
  const log: Log = [];
  const catalog = new Map<string, SaleV2CatalogProduct>([
    [PRODUTO, { id: PRODUTO, type: 'produto', name: 'Caneta SINTETICO', priceCents: 3333 }],
    [SERVICO, { id: SERVICO, type: 'servico', name: 'Embrulho SINTETICO', priceCents: 500 }],
    [KIT, { id: KIT, type: 'kit', name: 'Kit SINTETICO', priceCents: 10000 }],
    [PARTE, { id: PARTE, type: 'produto', name: 'Parte SINTETICO', priceCents: 100 }],
    [PARTE_ZERO, { id: PARTE_ZERO, type: 'produto', name: 'Parte mínima SINTETICO', priceCents: 1 }],
  ]);
  const shift: SaleV2ShiftRow = { id: shiftId, terminalId, businessUnitId: options.shiftUnit ?? null, status: 'aberto', createdBy: options.shiftOwner ?? 'caixa-1', operator: 'Caixa 1' };
  // FIX-F5-O4 (B1): a chave vale POR UNIDADE (como o índice único do banco): `findClaim` só acha na mesma unidade.
  // FIX-F5-O4b (B4): guardada por `unidade|chave` (unidade vazia = a empresa), como o índice único — a mesma chave em outra
  // unidade é outra reivindicação e não apaga a primeira.
  const claims = new Map<string, { fingerprint: string; saleId: string | null; claimId: string; businessUnitId: string | null }>();
  const claimKey = (unit: string | null, key: string) => `${unit ?? ''}|${key}`;
  const sales = new Map<string, StoredSaleV2>();
  const posted: StoredMovementRow[] = [];
  const requests: StockMovementRequest[][] = [];
  const tefRow = { id: TEF, status: 'aprovada', pendingOperation: null, version: 3 } as unknown as CardTransactionRow;
  const backend: SaleV2Backend<unknown> = {
    // Transação de teste: registra COMMIT ou ROLLBACK no log (o banco desfaz tudo no erro; aqui o log mostra que houve erro).
    transaction: async (_scope, work) => {
      try {
        const result = await work(undefined);
        log.push('commit');
        return result;
      } catch (error) {
        log.push('rollback');
        throw error;
      }
    },
    auditTransaction: () => undefined,
    repository: {
      catalog: async (_tx, _scope, ids) => { log.push('catalog'); return new Map(ids.map((id) => [id.toLowerCase(), catalog.get(id.toLowerCase())!]).filter(([, row]) => row !== undefined) as Array<[string, SaleV2CatalogProduct]>); },
      kitComponents: async () => new Map([[KIT, [{ productId: PARTE, factor4: 20_000 }, { productId: PARTE_ZERO, factor4: 1 }]]]),
      findParty: async (_tx, _scope, id) => { log.push('findParty'); return id.toLowerCase() === CLIENTE ? { id: CLIENTE } : null; },
      maxDiscountBp: async () => options.maxDiscountBp ?? 10_000,
      terminal: async (_tx, _scope, id) => (id === terminalId ? { id: terminalId, businessUnitId: null, defaultLocationId: locationId, active: true } : null),
      shift: async (_tx, _scope, id, lock) => {
        log.push(`shift:${lock}`);
        if (id !== shiftId) return null;
        return lock === 'share' ? { ...shift, ...options.shiftUnderLock } : { ...shift };
      },
      findClaim: async (_tx, _scope, unit, key) => {
        const claim = claims.get(claimKey(unit, key));
        return claim ? { fingerprint: claim.fingerprint, saleId: claim.saleId } : null;
      },
      claim: async (_tx, _scope, input): Promise<ClaimResult> => {
        log.push('claim');
        const existing = claims.get(claimKey(input.businessUnitId, input.key));
        if (existing) return { kind: 'existing', fingerprint: existing.fingerprint, saleId: existing.saleId };
        const claimId = randomUUID();
        claims.set(claimKey(input.businessUnitId, input.key), { fingerprint: input.fingerprint, saleId: null, claimId, businessUnitId: input.businessUnitId });
        return { kind: 'claimed', claimId };
      },
      finishClaim: async (_tx, _scope, claimId, saleId) => {
        log.push('finishClaim');
        for (const claim of claims.values()) if (claim.claimId === claimId) claim.saleId = saleId;
      },
      insertSale: async (_tx, _scope, sale: NewSaleV2) => {
        log.push('insertSale');
        sales.set(sale.id, {
          id: sale.id, terminalId: sale.terminalId, shiftId: sale.shiftId, businessUnitId: sale.businessUnitId, ownerId: shift.createdBy, clientId: sale.clientId,
          vendor: sale.vendor, observations: sale.observations, subtotalCents: sale.subtotalCents, discountCents: sale.discountCents, totalCents: sale.totalCents,
          changeCents: sale.changeCents, payments: sale.payments, status: 'concluida', createdAt: new Date().toISOString(), createdBy: sale.actorId,
          cancelReason: null, canceledAt: null, canceledBy: null,
          items: sale.items.map((item) => ({ ...item, totalCents: item.unitPriceCents })),
        });
      },
      // FIX-F5-O4 (M4): o valor em dinheiro que entra no caixa (centavos) vai no log.
      insertCashSale: async (_tx, _scope, input) => { log.push(`insertCashSale:${input.amountCents}`); },
      insertOutbox: async (_tx, _scope, rows) => { log.push(`outbox:${rows.map((row) => row.integration).join(',')}`); },
      registerSalesSync: async (_tx, _scope, input) => { log.push(`salesSync:${input.action}`); },
      sale: async (_tx, _scope, id, lock) => { log.push(`sale:${lock}`); const sale = sales.get(id); return sale ? { ...sale } : null; },
      markCanceled: async (_tx, _scope, id, input) => {
        log.push('markCanceled');
        if (options.cancelConflict) return false;
        const sale = sales.get(id)!;
        sales.set(id, { ...sale, status: 'cancelada', cancelReason: input.reason, canceledBy: input.operator, canceledAt: new Date().toISOString() });
        return true;
      },
      // FIX-F5-O4 (B2/B6): como o banco — "só os seus" (dono do turno), `created_at DESC, id DESC`, cursor e limite.
      listSales: async (_tx, _scope, query) => {
        log.push(`list:${query.ownerId ?? 'todos'}`);
        const at = (sale: StoredSaleV2) => sale.cursorAt ?? sale.createdAt;
        return [...sales.values()]
          .filter((sale) => query.ownerId === null || sale.ownerId === query.ownerId)
          .sort((left, right) => (at(left) === at(right) ? (left.id < right.id ? 1 : -1) : at(left) < at(right) ? 1 : -1))
          .filter((sale) => !query.cursor || at(sale) < query.cursor.createdAt || (at(sale) === query.cursor.createdAt && sale.id < query.cursor.id))
          .slice(0, query.limit);
      },
    },
    effects: {
      postStock: async (_tx, _scope, _actor, batch): Promise<PostedMovement[]> => {
        log.push(`postStock:${batch.map((request) => request.kind).join(',')}`);
        if (options.stockError) throw options.stockError;
        requests.push(batch);
        return batch.map((request, index) => {
          const id = randomUUID();
          if (request.kind === 'pos_sale') {
            posted.push({ id, kind: 'pos_sale', productId: request.productId, locationId: request.locationId, lotId: request.lotId, qtyMilli: -request.qtyMilli, effectKey: request.effectKey } as unknown as StoredMovementRow);
          }
          return { id, kind: request.kind, productId: request.productId, locationId: request.locationId, lotId: request.lotId, qtyMilli: request.qtyMilli, valueCents: 0,
            costDifferenceCents: 0, resulting: { companyQtyMilli: 0, companyValueCents: 0, locationOnHandMilli: 0 }, replayed: false, lowStock: false, requestIndex: index, effectKey: request.effectKey };
        });
      },
      defaultLocation: async () => ({ id: locationId }),
      available: async () => new Map(),
      saleMovements: async (_tx, _scope, key) => { log.push('saleMovements'); return posted.filter((movement) => movement.effectKey!.startsWith(`${key}:`)); },
      stockAudit: () => async () => undefined,
      recordFinance: async (_tx, input) => { log.push(`finance:${input.payments.map((payment) => `${payment.method}=${payment.amount}`).join(',')}`); },
      reverseFinance: async () => { log.push('reverseFinance'); },
      refundCash: async (_tx, input) => { log.push(`refundCash:${input.amountCents}`); },
      assertNoLiveFiscalDocument: async () => { log.push('fiscalLock'); },
      lockApprovedTef: async () => { log.push('lockApprovedTef'); if (options.tefFails) throw new TefSaleLinkError(); return tefRow; },
      linkTef: async () => { log.push('linkTef'); },
      lockSaleTef: async () => { log.push('lockSaleTef'); return []; },
      markTefCancellation: async () => { log.push('markTef'); },
    },
  };
  // Junção O4: `posted` (as saídas gravadas) deixa o teste conferir que o estorno aponta a saída EXATA da venda.
  // FIX-F5-O4b (B5): `closeShift` fecha o turno do dublê de verdade (as leituras, com e sem trava, passam a ver `fechado`).
  const closeShift = () => { shift.status = 'fechado'; };
  // Correção O8 (P-D7-e): o turno da venda muda de estado depois da venda (fechamento iniciado, fechado, divergente).
  const setShiftStatus = (status: SaleV2ShiftRow['status']) => { shift.status = status; };
  return { backend, log, sales, requests, claims, posted, closeShift, setShiftStatus };
}

