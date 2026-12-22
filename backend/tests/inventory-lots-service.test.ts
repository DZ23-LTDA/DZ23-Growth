import { describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository, InventoryLedgerError, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { InMemoryLotRepository, InventoryLotError, LotService } from '../api/src/inventory/lots/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';

/*
 * F5-B3 (ADR-0007 §2.7): lotes e validade sobre o razão da B2 (em memória). O lote nasce SÓ pelo razão (`newLot` na
 * entrada); a B3 lista com saldo por depósito em ordem de validade, corrige fabricação/fornecedor e trava a validade depois
 * do 1º movimento. FEFO e "vencido não sai por venda" são do `post` (B2): aqui a lista mostra o efeito. Dados SINTETICOS.
 */
const A = { tenantId: 'tenant-b3', companyId: 'empresa-a' };
const B = { tenantId: 'tenant-b3', companyId: 'empresa-b' };
const P = '10000000-0000-4000-8000-0000000000b3';
const PLAIN = '10000000-0000-4000-8000-0000000000b4';
const MAIN = '20000000-0000-4000-8000-0000000000b3';
const STORE = '20000000-0000-4000-8000-0000000000b4';
const SUPPLIER = '30000000-0000-4000-8000-0000000000b3';
const TODAY = '2027-01-11';

function fixture() {
  const ledgerRepository = new InMemoryStockLedgerRepository();
  for (const scope of [A, B]) {
    ledgerRepository.seedProduct(scope, { productId: P, name: 'Iogurte natural', tracksLots: true, tracksExpiry: true });
    ledgerRepository.seedProduct(scope, { productId: PLAIN, name: 'Caneta azul' });
    ledgerRepository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    ledgerRepository.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: '11111111-1111-4111-8111-111111111111', isDefaultForSales: true });
  }
  const ledger = new StockLedgerService<unknown>(ledgerRepository, { today: () => TODAY });
  const lots = new InMemoryLotRepository(ledgerRepository);
  lots.seedSupplier(A, SUPPLIER);
  const events: AuditEvent[] = [];
  const service = new LotService<unknown>({ repository: lots, transaction: (_scope, work) => lots.transaction(work), auditTransaction: () => undefined, today: () => TODAY });
  const ctx = { scope: A, actorId: 'gerente-1', audit: async (event: AuditEvent) => { events.push(event); } };
  let key = 0;
  const entry = async (scope: typeof A, locationId: string, code: string, expiresOn: string | null, qtyMilli: number, extra: Partial<StockMovementRequest> = {}) =>
    ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'entry', productId: P, locationId, lotId: null, newLot: { code, ...(expiresOn ? { expiresOn } : {}) }, qtyMilli, valueCents: qtyMilli,
      origin: { kind: 'estoque_manual', id: `entrada-${key += 1}` }, effectKey: `teste-b3:entrada:${key}`, reason: 'Entrada SINTETICO', ...extra,
    }]));
  const sale = async (scope: typeof A, qtyMilli: number) => ledgerRepository.transaction((tx) => ledger.post(tx, scope, 'teste', [{
    kind: 'sale_output', productId: P, locationId: MAIN, lotId: null, qtyMilli, origin: { kind: 'venda', id: `venda-${key += 1}`, lineId: 'l1' },
    effectKey: `teste-b3:venda:${key}`, reason: 'Venda SINTETICO',
  }]));
  const lotIdOf = (scope: typeof A, code: string) => ledgerRepository.lotRows(scope).find((lot) => lot.code === code)!.id;
  return { ledgerRepository, ledger, lots, service, ctx, events, entry, sale, lotIdOf };
}

describe('F5-B3: lotes pela porta do razão', () => {
  it('entrada de produto com lote sem lote → 422 INVENTORY_LOT_REQUIRED (pela porta do razão; nada gravado)', async () => {
    const { ledger, ledgerRepository } = fixture();
    const attempt = ledgerRepository.transaction((tx) => ledger.post(tx, A, 'teste', [{
      kind: 'entry', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, valueCents: 100,
      origin: { kind: 'estoque_manual', id: 'sem-lote' }, effectKey: 'teste-b3:sem-lote', reason: 'Entrada sem lote',
    }]));
    await expect(attempt).rejects.toBeInstanceOf(InventoryLedgerError);
    await expect(attempt).rejects.toMatchObject({ code: 'INVENTORY_LOT_REQUIRED', statusCode: 422 });
    expect(ledgerRepository.movements(A)).toHaveLength(0);
    expect(ledgerRepository.lotRows(A)).toHaveLength(0);
  });

  it('lista de lotes com saldo por depósito em ordem de validade (sem validade por último); só os depósitos visíveis', async () => {
    const { service, entry } = fixture();
    await entry(A, MAIN, 'L-MAR', '2027-03-01', 2_000);
    await entry(A, MAIN, 'L-FEV', '2027-02-01', 5_000);
    await entry(A, STORE, 'L-FEV', '2027-02-01', 1_500);
    await entry(A, MAIN, 'L-JAN', '2027-01-05', 1_000);
    const all = await service.list(A, { locationIds: [MAIN, STORE] });
    expect(all.total).toBe(4);
    expect(all.items.map((item) => [item.code, item.locationId, item.onHandMilli, item.expired])).toEqual([
      ['L-JAN', MAIN, 1_000, true], ['L-FEV', MAIN, 5_000, false], ['L-FEV', STORE, 1_500, false], ['L-MAR', MAIN, 2_000, false],
    ]);
    expect(all.items[0]).toMatchObject({ productName: 'Iogurte natural', availableMilli: 1_000, locationCode: 'PRINCIPAL' });
    // Só o depósito que a pessoa enxerga; filtro por depósito e por validade (inclusive).
    expect((await service.list(A, { locationIds: [MAIN] })).items.map((item) => item.locationId)).toEqual([MAIN, MAIN, MAIN]);
    expect((await service.list(A, { locationIds: [MAIN, STORE], locationId: STORE })).items.map((item) => item.code)).toEqual(['L-FEV']);
    expect((await service.list(A, { locationIds: [MAIN, STORE], expiringBefore: '2027-02-01' })).items.map((item) => item.code)).toEqual(['L-JAN', 'L-FEV', 'L-FEV']);
    // Outra empresa não vê nada.
    expect((await service.list(B, { locationIds: [MAIN, STORE] })).total).toBe(0);
  });

  it('dois lotes com a mesma validade voltam sempre na mesma ordem (código, depois id)', async () => {
    const { service, entry } = fixture();
    await entry(A, MAIN, 'L-B', '2027-02-01', 1_000);
    await entry(A, MAIN, 'L-A', '2027-02-01', 1_000);
    const first = (await service.list(A, { locationIds: [MAIN] })).items.map((item) => item.code);
    const second = (await service.list(A, { locationIds: [MAIN] })).items.map((item) => item.code);
    expect(first).toEqual(['L-A', 'L-B']);
    expect(second).toEqual(first);
  });

  it('venda sem lote tira do lote que vence primeiro (FEFO do razão) e não usa o vencido; a lista mostra o efeito; lote zerado sai da lista', async () => {
    const { service, entry, sale } = fixture();
    await entry(A, MAIN, 'L-VENCIDO', '2027-01-05', 4_000);
    await entry(A, MAIN, 'L-FEV', '2027-02-01', 2_000);
    await entry(A, MAIN, 'L-MAR', '2027-03-01', 5_000);
    await sale(A, 3_000);
    const items = (await service.list(A, { locationIds: [MAIN] })).items.map((item) => [item.code, item.onHandMilli]);
    expect(items).toEqual([['L-VENCIDO', 4_000], ['L-MAR', 4_000]]);
    // Só há 4,000 dentro da validade e o resto está vencido: venda de 5,000 → 409 INVENTORY_LOT_EXPIRED, nada sai.
    await expect(sale(A, 5_000)).rejects.toMatchObject({ code: 'INVENTORY_LOT_EXPIRED' });
    expect((await service.list(A, { locationIds: [MAIN] })).items.map((item) => item.onHandMilli)).toEqual([4_000, 4_000]);
  });

  it('validade não muda depois do primeiro movimento (409); fabricação e fornecedor mudam, com a trilha; nada mudou → sem trilha', async () => {
    const { service, ctx, events, entry, lotIdOf } = fixture();
    await entry(A, MAIN, 'L-01', '2027-02-01', 1_000);
    const lotId = lotIdOf(A, 'L-01');
    await expect(service.update(ctx, lotId, { expiresOn: '2027-03-01' })).rejects.toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_LOCKED', statusCode: 409 });
    await expect(service.update(ctx, lotId, { expiresOn: null })).rejects.toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_LOCKED' });
    expect(events).toHaveLength(0);
    const updated = await service.update(ctx, lotId, { manufacturedOn: '2026-12-01', supplierPartyId: SUPPLIER.toUpperCase() });
    expect(updated).toMatchObject({ id: lotId, code: 'L-01', manufacturedOn: '2026-12-01', supplierPartyId: SUPPLIER, expiresOn: '2027-02-01' });
    expect(events).toEqual([expect.objectContaining({
      action: 'inventory.lot.update', resource: 'inventory_lots', recordId: lotId,
      before: { manufacturedOn: null, supplierPartyId: null }, after: { manufacturedOn: '2026-12-01', supplierPartyId: SUPPLIER },
    })]);
    // A mesma validade (sem mudança) e os mesmos dados: nada a gravar, nenhuma trilha nova.
    await service.update(ctx, lotId, { manufacturedOn: '2026-12-01', expiresOn: '2027-02-01' });
    expect(events).toHaveLength(1);
    expect((await service.list(A, { locationIds: [MAIN] })).items[0]).toMatchObject({ manufacturedOn: '2026-12-01', supplierPartyId: SUPPLIER });
  });

  it('lote sem movimento (só cadastrado) aceita validade nova; fabricação depois da validade, fornecedor de fora e formato → 422', async () => {
    const { service, ctx, ledgerRepository } = fixture();
    const lotId = '40000000-0000-4000-8000-0000000000b3';
    ledgerRepository.seedLot(A, { id: lotId, productId: P, code: 'L-NOVO', expiresOn: '2027-05-01' });
    expect(await service.update(ctx, lotId, { expiresOn: '2027-06-01' })).toMatchObject({ expiresOn: '2027-06-01' });
    await expect(service.update(ctx, lotId, { manufacturedOn: '2027-07-01' })).rejects.toMatchObject({ code: 'INVENTORY_LOT_DATES_INVALID', statusCode: 422 });
    await expect(service.update(ctx, lotId, { supplierPartyId: '30000000-0000-4000-8000-0000000000ff' })).rejects.toMatchObject({ code: 'INVENTORY_LOT_SUPPLIER_NOT_FOUND' });
    await expect(service.update(ctx, lotId, { expiresOn: null })).rejects.toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_REQUIRED' });
    await expect(service.update(ctx, lotId, { manufacturedOn: '01/12/2026' })).rejects.toMatchObject({ code: 'INVENTORY_LOT_REQUEST_INVALID' });
    await expect(service.update(ctx, lotId, {})).rejects.toMatchObject({ code: 'INVENTORY_LOT_REQUEST_INVALID' });
    // A validade aceita ficou; as recusas não gravaram nada.
    expect(await service.update(ctx, lotId, { supplierPartyId: SUPPLIER })).toMatchObject({ expiresOn: '2027-06-01', manufacturedOn: null, supplierPartyId: SUPPLIER });
  });

  it('lote de outra empresa ou inexistente → 404 igual (INVENTORY_LOT_NOT_FOUND)', async () => {
    const { service, entry, lotIdOf } = fixture();
    await entry(B, MAIN, 'L-B', '2027-02-01', 1_000);
    const foreign = lotIdOf(B, 'L-B');
    for (const id of [foreign, '40000000-0000-4000-8000-0000000000ff']) {
      const attempt = service.update({ scope: A, actorId: 'gerente-1', audit: async () => undefined }, id, { manufacturedOn: '2026-12-01' });
      await expect(attempt).rejects.toBeInstanceOf(InventoryLotError);
      await expect(attempt).rejects.toMatchObject({ code: 'INVENTORY_LOT_NOT_FOUND', statusCode: 404 });
    }
  });

  it('mensagens em português (nenhuma com palavra da lista em inglês)', async () => {
    const { INVENTORY_LOT_ERROR_CODES } = await import('../api/src/inventory/lots/index.js');
    for (const code of INVENTORY_LOT_ERROR_CODES) {
      const message = new InventoryLotError(code).message;
      expect(message.length, code).toBeGreaterThan(20);
      for (const word of ['the', 'is', 'was', 'not', 'already', 'required', 'invalid']) {
        expect(message.toLowerCase().split(/[^a-zà-ú]+/u), `${code}: ${word}`).not.toContain(word);
      }
    }
  });
});
