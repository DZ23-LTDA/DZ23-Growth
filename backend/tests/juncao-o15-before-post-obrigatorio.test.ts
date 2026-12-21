import { describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { InventoryBomService, InventoryProductionService, inMemoryProductionBackend } from '../api/src/inventory/production/index.js';
import { InventoryTransferService, inMemoryTransferBackend } from '../api/src/inventory/transfers/index.js';
import { SEM_CONFERENCIA_DA_CONTAGEM, TODA_A_EMPRESA, TODA_A_EMPRESA_SEM_CONFERENCIA } from './helpers/inventory-access.js';

import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';

/*
 * JUNÇÃO O15, T-O14-01 (TRIAGEM-O14): a conferência da contagem cega (`beforePost`) é OBRIGATÓRIA na conclusão da transferência e
 * da produção. Antes, o gancho era opcional e o padrão era "nada a conferir" (falha ABERTA para quem montasse o recorte sem ele).
 *   - tipo: chamar `complete` sem `beforePost` não compila (`@ts-expect-error` abaixo; o `tsc` acusa a diretiva sem uso se o campo
 *     voltar a ser opcional);
 *   - execução: sem o gancho (quem chama sem o tipo), a conclusão recusa antes de abrir a transação e nada entra no razão;
 *   - com o gancho, ele é chamado com os depósitos tocados, e o que ele lança recusa a conclusão sem gravar.
 * Dados SINTETICOS.
 */
const scope = { tenantId: 'inquilino-j15', companyId: 'empresa-j15' };
const P = '10000000-0000-4000-8000-0000000015a1';
const X = '10000000-0000-4000-8000-0000000015a2';
const D1 = '20000000-0000-4000-8000-0000000015a1';
const D2 = '20000000-0000-4000-8000-0000000015a2';
const KEY = (label: string) => `chave-j15-before-post-${label}-0123456789`;
const ctx: InventoryActorContext = { scope, actorId: 'estoquista-j15', audit: async () => undefined };

function entry(productId: string, qtyMilli: number, valueCents: number, locationId = D1): StockMovementRequest {
  const key = `e:${productId}:${locationId}:${qtyMilli}:${valueCents}`;
  return { kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO' };
}

async function transferFixture() {
  const memory = new InMemoryStockLedgerRepository();
  memory.seedProduct(scope, { productId: P, name: 'Caneta SINTETICO' });
  memory.seedLocation(scope, { id: D1, code: 'PRINCIPAL', isDefaultForSales: true });
  memory.seedLocation(scope, { id: D2, code: 'FUNDOS' });
  const backend = inMemoryTransferBackend(memory);
  await backend.transaction(scope, (tx) => backend.ledger.post(tx, scope, 'semeio', [entry(P, 10_000, 10_000)]));
  const service = new InventoryTransferService<unknown>(backend);
  const { transfer } = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 2_000 }] }, KEY('transf'));
  const preview = await service.preview(scope, transfer.id);
  const onHand = (locationId: string) => memory.balanceRows(scope).find((row) => row.locationId === locationId && row.productId === P)?.onHandMilli ?? 0;
  return { service, transfer, preview, onHand };
}

async function productionFixture() {
  const memory = new InMemoryStockLedgerRepository();
  const backend = inMemoryProductionBackend(memory, () => '2026-12-21');
  memory.seedProduct(scope, { productId: P, name: 'Bolo SINTETICO' });
  memory.seedProduct(scope, { productId: X, name: 'Farinha SINTETICO' });
  memory.seedLocation(scope, { id: D1, code: 'PRINCIPAL', isDefaultForSales: true });
  await backend.transaction(scope, (tx) => backend.ledger.post(tx, scope, 'semeio', [entry(X, 100_000, 40_000)]));
  await new InventoryBomService<unknown>(backend).createVersion(ctx, P, [{ productId: X, factor4: 20_000 }], '2026-12-21', { idempotencyKey: KEY('ficha') });
  const production = new InventoryProductionService<unknown>(backend);
  const { order } = await production.create(ctx, { productId: P, locationId: D1, qtyMilli: 1_000 }, KEY('ordem'), TODA_A_EMPRESA);
  const preview = await production.preview(scope, order.id, { extraCostCents: 0 }, TODA_A_EMPRESA);
  const onHand = (productId: string) => memory.balanceRows(scope).find((row) => row.locationId === D1 && row.productId === productId)?.onHandMilli ?? 0;
  return { production, order, preview, onHand };
}

describe('JUNÇÃO O15, T-O14-01: beforePost obrigatório na conclusão', () => {
  it('transferência: sem o gancho a conclusão recusa e nada sai da origem nem entra no destino', async () => {
    const { service, transfer, preview, onHand } = await transferFixture();
    const input = { previewHash: preview.previewHash, idempotencyKey: KEY('sem-gancho') };
    // @ts-expect-error T-O14-01: o recorte da conclusão sem beforePost não é aceito pelo tipo.
    await expect(service.complete(ctx, transfer.id, input, {})).rejects.toThrow(/conferência da contagem cega/u);
    // @ts-expect-error T-O14-01: nem sem recorte nenhum (o antigo padrão `= {}`).
    await expect(service.complete(ctx, transfer.id, input)).rejects.toThrow(/conferência da contagem cega/u);
    expect([onHand(D1), onHand(D2)]).toEqual([10_000, 0]);
    expect((await service.get(scope, transfer.id)).status).toBe('rascunho');
  });

  it('transferência: o gancho recebe origem e destino; o que ele lança recusa sem gravar; o gancho vazio explícito conclui', async () => {
    const { service, transfer, preview, onHand } = await transferFixture();
    const touched: unknown[] = [];
    const refused = new Error('recusa SINTETICA da contagem');
    await expect(service.complete(ctx, transfer.id, { previewHash: preview.previewHash, idempotencyKey: KEY('recusa') }, {
      beforePost: async (_tx, locations) => { touched.push(locations); throw refused; },
    })).rejects.toBe(refused);
    expect(touched).toEqual([[{ locationId: D1, productIds: [P] }, { locationId: D2, productIds: [P] }]]);
    expect([onHand(D1), onHand(D2)]).toEqual([10_000, 0]);
    const done = await service.complete(ctx, transfer.id, { previewHash: preview.previewHash, idempotencyKey: KEY('ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect(done.transfer.status).toBe('concluida');
    expect([onHand(D1), onHand(D2)]).toEqual([8_000, 2_000]);
  });

  it('produção: sem o gancho a conclusão recusa e nada é consumido nem produzido; com o gancho vazio explícito, conclui', async () => {
    const { production, order, preview, onHand } = await productionFixture();
    const input = { previewHash: preview.previewHash, idempotencyKey: KEY('prod-sem-gancho'), extraCostCents: 0 };
    // @ts-expect-error T-O14-01: o recorte de visibilidade sozinho não basta para concluir.
    await expect(production.complete(ctx, order.id, input, TODA_A_EMPRESA)).rejects.toThrow(/conferência da contagem cega/u);
    expect([onHand(X), onHand(P)]).toEqual([100_000, 0]);
    const touched: unknown[] = [];
    await production.complete(ctx, order.id, { ...input, idempotencyKey: KEY('prod-ok') }, {
      ...TODA_A_EMPRESA_SEM_CONFERENCIA,
      beforePost: async (_tx, locations) => { touched.push(locations); },
    });
    expect(touched).toEqual([[{ locationId: D1, productIds: [P, X] }]]);
    expect([onHand(X), onHand(P)]).toEqual([98_000, 1_000]);
  });
});
