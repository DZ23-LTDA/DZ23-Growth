import { describe, expect, it } from 'vitest';

import { numericToFactor4 } from '../api/src/inventory/ledger/index.js';
import { InventoryBomService, dayBefore, findPath, inMemoryProductionBackend } from '../api/src/inventory/production/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';

/*
 * F5-B6 (ADR-0007 §2.2): ficha técnica versionada, em memória (razão em memória da B2 + repositório em memória da B6).
 *   - componentes com fator de 4 casas (×10⁴) por unidade do acabado; texto de máquina "0.2500" → 2500;
 *   - versão nova vale a partir da data (hoje ou depois) e a anterior termina na véspera (no mesmo dia: período vazio);
 *   - componente igual ao produto → 422 BOM_SELF_REFERENCE; ciclo direto e indireto → 422 BOM_CYCLE (nada gravado);
 *   - mesma chave e mesmo corpo → a mesma versão; outro corpo → 409; trilha na mesma transação. Dados SINTETICOS.
 */
const scope = { tenantId: 'inquilino-b6', companyId: 'empresa-b6' };
const P = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BOLO = P(1);
const FARINHA = P(2);
const OVO = P(3);
const MASSA = P(4);
const RECHEIO = P(5);
const SERVICO = P(6);
const KEY = (label: string) => `chave-b6-ficha-${label}-0123456789`;
const TODAY = '2026-12-13';

function fixture() {
  const backend = inMemoryProductionBackend(undefined, () => TODAY);
  for (const [productId, name] of [[BOLO, 'Bolo'], [FARINHA, 'Farinha'], [OVO, 'Ovo'], [MASSA, 'Massa'], [RECHEIO, 'Recheio']] as const) {
    backend.memory.seedProduct(scope, { productId, name: `${name} SINTETICO` });
  }
  backend.memory.seedProduct(scope, { productId: SERVICO, name: 'Mão de obra SINTETICO', type: 'servico' });
  const events: AuditEvent[] = [];
  const ctx: InventoryActorContext = { scope, actorId: 'estoquista-1', audit: async (event) => { events.push(event); } };
  return { backend, service: new InventoryBomService<unknown>(backend), ctx, events };
}

describe('F5-B6: ficha técnica versionada', () => {
  it('cria a versão 1 com os componentes em fator de 4 casas (0.2500 → 2500) e grava a trilha', async () => {
    const { service, ctx, events } = fixture();
    expect(numericToFactor4('0.2500')).toBe(2_500);
    expect(numericToFactor4('1')).toBe(10_000);
    const created = await service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: numericToFactor4('0.2500') }, { productId: OVO, factor4: 10_000 }], TODAY,
      { idempotencyKey: KEY('v1') });
    expect(created.replayed).toBe(false);
    expect(created.closed).toBeNull();
    expect(created.bom).toMatchObject({ productId: BOLO, version: 1, validFrom: TODAY, validTo: null, items: [{ lineNo: 1, productId: FARINHA, factor4: 2_500 }, { lineNo: 2, productId: OVO, factor4: 10_000 }] });
    expect(events.map((event) => event.action)).toEqual(['inventory.bom.create']);
    expect(await service.vigent(scope, BOLO)).toMatchObject({ id: created.bom.id });
  });

  it('versão nova vale a partir da data e a antiga termina na véspera', async () => {
    const { service, ctx } = fixture();
    const v1 = (await service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 2_500 }], TODAY, { idempotencyKey: KEY('v1') })).bom;
    const second = await service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 3_000 }], '2026-12-20', { idempotencyKey: KEY('v2') });
    expect(dayBefore('2026-12-20')).toBe('2026-12-19');
    expect(second.closed).toEqual({ id: v1.id, validTo: '2026-12-19' });
    expect(second.bom).toMatchObject({ version: 2, validFrom: '2026-12-20', validTo: null });
    expect(await service.get(scope, v1.id)).toMatchObject({ version: 1, validFrom: TODAY, validTo: '2026-12-19' });
    expect((await service.vigent(scope, BOLO, '2026-12-19'))?.version).toBe(1);
    expect((await service.vigent(scope, BOLO, '2026-12-20'))?.version).toBe(2);
    expect((await service.vigent(scope, BOLO, '2027-03-01'))?.version).toBe(2);
    expect(await service.vigent(scope, BOLO, '2026-12-12')).toBeNull();
    // No MESMO dia da versão aberta: a anterior fica com período vazio (fim = véspera do próprio início) e nunca vale.
    const third = await service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 3_500 }], '2026-12-20', { idempotencyKey: KEY('v3') });
    expect(third.closed).toEqual({ id: second.bom.id, validTo: '2026-12-19' });
    expect((await service.vigent(scope, BOLO, '2026-12-20'))?.version).toBe(3);
    expect((await service.vigent(scope, BOLO, '2026-12-19'))?.version).toBe(1);
    const listed = await service.list(scope, { productId: BOLO, limit: 10, offset: 0 });
    expect(listed.items.map((bom) => bom.version)).toEqual([3, 2, 1]);
  });

  it('início antes da versão aberta → 409 BOM_VERSION_CONFLICT; início no passado → 422; nada gravado', async () => {
    const { service, ctx, backend } = fixture();
    await service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 2_500 }], '2026-12-20', { idempotencyKey: KEY('v1') });
    await expect(service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 1 }], '2026-12-15', { idempotencyKey: KEY('antes') }))
      .rejects.toMatchObject({ code: 'BOM_VERSION_CONFLICT', statusCode: 409 });
    await expect(service.createVersion(ctx, OVO, [{ productId: FARINHA, factor4: 1 }], '2026-12-12', { idempotencyKey: KEY('passado') }))
      .rejects.toMatchObject({ code: 'BOM_INVALID', statusCode: 422 });
    expect(backend.production.allBoms(scope)).toHaveLength(1);
  });

  it('componente igual ao próprio produto → 422 BOM_SELF_REFERENCE (antes de abrir transação)', async () => {
    const { service, ctx, backend } = fixture();
    await expect(service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 1 }, { productId: BOLO.toUpperCase(), factor4: 1 }], TODAY, { idempotencyKey: KEY('auto') }))
      .rejects.toMatchObject({ code: 'BOM_SELF_REFERENCE', statusCode: 422 });
    expect(backend.production.allBoms(scope)).toHaveLength(0);
  });

  it('ciclo na ficha é recusado: direto (A→B→A) e indireto (A→B→C→A), com o caminho; nada gravado', async () => {
    const { service, ctx, backend } = fixture();
    await service.createVersion(ctx, BOLO, [{ productId: MASSA, factor4: 10_000 }], TODAY, { idempotencyKey: KEY('bolo') });
    const direct = service.createVersion(ctx, MASSA, [{ productId: BOLO, factor4: 5_000 }], TODAY, { idempotencyKey: KEY('massa-direto') });
    await expect(direct).rejects.toMatchObject({ code: 'BOM_CYCLE', statusCode: 422, details: { path: [MASSA, BOLO, MASSA] } });
    await service.createVersion(ctx, MASSA, [{ productId: RECHEIO, factor4: 2_000 }, { productId: FARINHA, factor4: 1_000 }], TODAY, { idempotencyKey: KEY('massa') });
    const indirect = service.createVersion(ctx, RECHEIO, [{ productId: OVO, factor4: 1 }, { productId: BOLO, factor4: 1 }], TODAY, { idempotencyKey: KEY('recheio') });
    await expect(indirect).rejects.toMatchObject({ code: 'BOM_CYCLE', details: { path: [RECHEIO, BOLO, MASSA, RECHEIO] } });
    await expect(indirect).rejects.toThrow(/Recheio SINTETICO → Bolo SINTETICO → Massa SINTETICO → Recheio SINTETICO/u);
    expect(backend.production.allBoms(scope).map((bom) => bom.productId).sort()).toEqual([BOLO, MASSA].sort());
    // Sem ciclo (losango: o recheio usa farinha, que a massa também usa) passa.
    await expect(service.createVersion(ctx, RECHEIO, [{ productId: FARINHA, factor4: 1 }], TODAY, { idempotencyKey: KEY('recheio-ok') })).resolves.toMatchObject({ replayed: false });
  });

  it('ciclo é procurado também nas versões FUTURAS das outras fichas (e na versão atual que ainda vale)', async () => {
    const { service, ctx } = fixture();
    await service.createVersion(ctx, MASSA, [{ productId: FARINHA, factor4: 1 }], TODAY, { idempotencyKey: KEY('massa-hoje') });
    await service.createVersion(ctx, MASSA, [{ productId: BOLO, factor4: 1 }], '2027-01-10', { idempotencyKey: KEY('massa-futura') });
    await expect(service.createVersion(ctx, BOLO, [{ productId: MASSA, factor4: 1 }], TODAY, { idempotencyKey: KEY('bolo') })).rejects.toMatchObject({ code: 'BOM_CYCLE' });
    expect(findPath([{ productId: 'a', componentId: 'b' }, { productId: 'b', componentId: 'c' }], 'a', 'c')).toEqual(['a', 'b', 'c']);
    expect(findPath([{ productId: 'a', componentId: 'b' }], 'b', 'a')).toBeNull();
  });

  it('mesma chave e mesmo corpo → a mesma versão (replayed); outro corpo → 409 BOM_IDEMPOTENCY_CONFLICT; observação fora da impressão', async () => {
    const { service, ctx, events } = fixture();
    const first = await service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 2_500 }], TODAY, { idempotencyKey: KEY('rep'), notes: 'Receita SINTETICA' });
    const again = await service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 2_500 }], TODAY, { idempotencyKey: KEY('rep'), notes: 'outro texto' });
    expect(again).toMatchObject({ replayed: true, bom: { id: first.bom.id, version: 1, notes: 'Receita SINTETICA' } });
    await expect(service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 2_501 }], TODAY, { idempotencyKey: KEY('rep') }))
      .rejects.toMatchObject({ code: 'BOM_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(events).toHaveLength(1);
  });

  it('forma: componente repetido, fator zero/negativo/com mais de 4 casas e 0 ou 101 componentes → 422; serviço e produto inexistente recusados', async () => {
    const { service, ctx } = fixture();
    const bad = async (items: Array<{ productId: string; factor4: number }>, label: string) => service.createVersion(ctx, BOLO, items, TODAY, { idempotencyKey: KEY(label) });
    await expect(bad([{ productId: FARINHA, factor4: 1 }, { productId: FARINHA, factor4: 2 }], 'repetido')).rejects.toMatchObject({ code: 'BOM_INVALID' });
    await expect(bad([{ productId: FARINHA, factor4: 0 }], 'zero')).rejects.toMatchObject({ code: 'BOM_INVALID' });
    await expect(bad([{ productId: FARINHA, factor4: 2.5 }], 'fracao')).rejects.toMatchObject({ code: 'BOM_INVALID' });
    await expect(bad([], 'vazio')).rejects.toMatchObject({ code: 'BOM_INVALID' });
    await expect(bad(Array.from({ length: 101 }, (_, index) => ({ productId: P(100 + index), factor4: 1 })), 'muitos')).rejects.toMatchObject({ code: 'BOM_INVALID' });
    expect(() => numericToFactor4('0.12345')).toThrow();
    await expect(bad([{ productId: SERVICO, factor4: 1 }], 'servico')).rejects.toMatchObject({ code: 'INVENTORY_PRODUCT_NOT_STOCKABLE', statusCode: 409 });
    await expect(bad([{ productId: P(999), factor4: 1 }], 'inexistente')).rejects.toMatchObject({ code: 'INVENTORY_PRODUCT_NOT_FOUND', statusCode: 404 });
    await expect(service.createVersion(ctx, BOLO, [{ productId: FARINHA, factor4: 1 }], '2026-02-30', { idempotencyKey: KEY('data') })).rejects.toMatchObject({ code: 'BOM_INVALID' });
    await expect(service.get(scope, P(777))).rejects.toMatchObject({ code: 'BOM_NOT_FOUND', statusCode: 404 });
  });

  it('a ficha de outra empresa não aparece (lista e leitura → 404 igual ao inexistente)', async () => {
    const { service, ctx, backend } = fixture();
    const other = { tenantId: 'inquilino-b6', companyId: 'empresa-b6-outra' };
    for (const productId of [BOLO, FARINHA]) backend.memory.seedProduct(other, { productId });
    const foreign = await service.createVersion({ ...ctx, scope: other }, BOLO, [{ productId: FARINHA, factor4: 1 }], TODAY, { idempotencyKey: KEY('outra') });
    expect((await service.list(scope, { limit: 10, offset: 0 })).items).toEqual([]);
    await expect(service.get(scope, foreign.bom.id)).rejects.toMatchObject({ code: 'BOM_NOT_FOUND' });
  });

  it('mensagens em português (nenhuma palavra da lista em inglês)', async () => {
    const { service, ctx } = fixture();
    const messages: string[] = [];
    for (const attempt of [
      service.createVersion(ctx, BOLO, [{ productId: BOLO, factor4: 1 }], TODAY, { idempotencyKey: KEY('m1') }),
      service.createVersion(ctx, BOLO, [], TODAY, { idempotencyKey: KEY('m2') }),
      service.get(scope, P(555)),
    ]) messages.push(await attempt.then(() => '', (error: Error) => error.message));
    for (const message of messages) {
      expect(message).not.toBe('');
      expect(message.toLowerCase()).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/u);
    }
  });
});
