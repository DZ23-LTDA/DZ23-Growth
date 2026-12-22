import { describe, expect, it, vi } from 'vitest';

import {
  INVENTORY_LOCATION_ERROR_CODES,
  InventoryLocationError,
  InventoryLocationService,
  inMemoryInventoryLocationBackend,
  translateInventoryLocationError,
} from '../api/src/inventory/locations/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InventoryActorContext, InventoryScope } from '../api/src/inventory/locations/index.js';

/*
 * F5-B1: regras dos depósitos (ADR-0007 §2.7) no serviço, com o repositório em memória. O mesmo serviço roda com o
 * Postgres em f5-razao-de-estoque-v2.integration.test.ts (o banco confere de novo: código único, um padrão de venda por
 * (empresa, unidade), unidade imutável depois do 1º movimento e desativar com saldo). Dados SINTETICOS.
 */
const scope: InventoryScope = { tenantId: 'tenant-sintetico', companyId: 'empresa-a-sintetico' };
const otherCompany: InventoryScope = { tenantId: 'tenant-sintetico', companyId: 'empresa-b-sintetico' };
const UNIT_1 = '11111111-1111-4111-8111-111111111111';
const UNIT_2 = '22222222-2222-4222-8222-222222222222';
const UNIT_OF_B = '33333333-3333-4333-8333-333333333333';

function fixture() {
  const backend = inMemoryInventoryLocationBackend({
    businessUnits: [
      { ...scope, id: UNIT_1 },
      { ...scope, id: UNIT_2 },
      { ...otherCompany, id: UNIT_OF_B },
    ],
  });
  const service = new InventoryLocationService(backend);
  const events: AuditEvent[] = [];
  const ctx = (actorId = 'estoquista-sintetico', target: InventoryScope = scope): InventoryActorContext => ({
    scope: target, actorId, audit: async (event) => { events.push(event); },
  });
  return { backend, service, events, ctx };
}

let seq = 0;
const key = () => `chave-deposito-b1-${++seq}-sintetico`;

async function errorOf(promise: Promise<unknown>): Promise<InventoryLocationError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof InventoryLocationError) return error;
    throw error;
  }
  throw new Error('esperava InventoryLocationError');
}

describe('F5-B1: serviço de depósitos', () => {
  it('cria depósito com chave: mesma chave e corpo devolve o mesmo (replayed); outro corpo → 409', async () => {
    const { service, ctx } = fixture();
    const k = key();
    const first = await service.createWithReplay(ctx(), { businessUnitId: UNIT_1, name: 'Loja Centro', code: 'loja-centro' }, k);
    expect(first.replayed).toBe(false);
    expect(first.location).toEqual({
      id: first.location.id, businessUnitId: UNIT_1, name: 'Loja Centro', code: 'LOJA-CENTRO', isDefaultForSales: false, active: true,
    });
    const again = await service.createWithReplay(ctx(), { businessUnitId: UNIT_1, name: 'Loja Centro', code: 'LOJA-CENTRO' }, k);
    expect(again).toEqual({ location: first.location, replayed: true });
    const conflict = await errorOf(service.create(ctx(), { businessUnitId: UNIT_1, name: 'Outro nome', code: 'LOJA-CENTRO' }, k));
    expect(conflict.code).toBe('INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT');
    expect(conflict.statusCode).toBe(409);
  });

  it('lista ordenada por unidade (sem unidade primeiro), código e id', async () => {
    const { service, ctx } = fixture();
    await service.create(ctx(), { businessUnitId: UNIT_2, name: 'B2', code: 'B' }, key());
    await service.create(ctx(), { businessUnitId: UNIT_1, name: 'Z1', code: 'Z' }, key());
    await service.create(ctx(), { businessUnitId: null, name: 'Principal', code: 'PRINCIPAL', isDefaultForSales: true }, key());
    await service.create(ctx(), { businessUnitId: UNIT_1, name: 'A1', code: 'A' }, key());
    const list = await service.list(scope);
    expect(list.map((location) => [location.businessUnitId, location.code])).toEqual([
      [null, 'PRINCIPAL'], [UNIT_1, 'A'], [UNIT_1, 'Z'], [UNIT_2, 'B'],
    ]);
    expect(await service.list(otherCompany)).toEqual([]);
  });

  it('recusa segundo depósito padrão de venda na mesma unidade (ao criar e ao alterar)', async () => {
    const { service, ctx } = fixture();
    await service.create(ctx(), { businessUnitId: UNIT_1, name: 'Loja', code: 'LOJA', isDefaultForSales: true }, key());
    const second = await errorOf(service.create(ctx(), { businessUnitId: UNIT_1, name: 'Fundos', code: 'FUNDOS', isDefaultForSales: true }, key()));
    expect(second.code).toBe('INVENTORY_LOCATION_DEFAULT_EXISTS');
    expect(second.statusCode).toBe(409);
    const plain = await service.create(ctx(), { businessUnitId: UNIT_1, name: 'Fundos', code: 'FUNDOS' }, key());
    const promote = await errorOf(service.update(ctx(), plain.id, { isDefaultForSales: true }));
    expect(promote.code).toBe('INVENTORY_LOCATION_DEFAULT_EXISTS');
    // Outra unidade e a empresa (sem unidade) têm o seu próprio padrão.
    await service.create(ctx(), { businessUnitId: UNIT_2, name: 'Loja 2', code: 'LOJA-2', isDefaultForSales: true }, key());
    await service.create(ctx(), { businessUnitId: null, name: 'Principal', code: 'PRINCIPAL', isDefaultForSales: true }, key());
    const companyDefault = await errorOf(service.create(ctx(), { businessUnitId: null, name: 'CD', code: 'CD', isDefaultForSales: true }, key()));
    expect(companyDefault.code).toBe('INVENTORY_LOCATION_DEFAULT_EXISTS');
  });

  it('código: maiúsculas, único na empresa e no formato; nome obrigatório', async () => {
    const { service, ctx } = fixture();
    await service.create(ctx(), { businessUnitId: null, name: 'Central', code: ' central_1 ' }, key());
    const duplicate = await errorOf(service.create(ctx(), { businessUnitId: UNIT_1, name: 'Outro', code: 'CENTRAL_1' }, key()));
    expect(duplicate.code).toBe('INVENTORY_LOCATION_CODE_DUPLICATE');
    expect(duplicate.statusCode).toBe(409);
    for (const code of ['', 'com espaço', '-COMECA-COM-HIFEN', 'X'.repeat(41), 'ÇÃO']) {
      const invalid = await errorOf(service.create(ctx(), { businessUnitId: null, name: 'Inválido', code }, key()));
      expect(invalid.code, code).toBe('INVENTORY_LOCATION_INVALID');
      expect(invalid.statusCode).toBe(422);
    }
    const noName = await errorOf(service.create(ctx(), { businessUnitId: null, name: '   ', code: 'SEM-NOME' }, key()));
    expect(noName.code).toBe('INVENTORY_LOCATION_INVALID');
  });

  it('unidade de outra empresa ou inexistente → 422 INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND', async () => {
    const { service, ctx } = fixture();
    for (const unit of [UNIT_OF_B, '44444444-4444-4444-8444-444444444444']) {
      const error = await errorOf(service.create(ctx(), { businessUnitId: unit, name: 'Loja', code: `LOJA-${++seq}` }, key()));
      expect(error.code, unit).toBe('INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND');
      expect(error.statusCode).toBe(422);
    }
  });

  // Junção F5 onda 2 (baixo da B1): id fora do formato é erro de validação do pedido, não "unidade não encontrada".
  // (Antes, 'nao-e-uuid' estava no laço acima esperando BUSINESS_UNIT_NOT_FOUND; a asserção de 422 continua.)
  it('unidade com id fora do formato → 422 INVENTORY_LOCATION_INVALID com a próxima ação', async () => {
    const { service, ctx } = fixture();
    const error = await errorOf(service.create(ctx(), { businessUnitId: 'nao-e-uuid', name: 'Loja', code: `LOJA-${++seq}` }, key()));
    expect(error.code).toBe('INVENTORY_LOCATION_INVALID');
    expect(error.statusCode).toBe(422);
    expect(error.message).toMatch(/formato UUID/u);
  });

  it('junção F5 onda 2: impasse ou serialização do banco → 409 INVENTORY_LOCATION_CONCURRENT_UPDATE; erro de infraestrutura na criação não vira repetição', async () => {
    for (const code of ['40P01', '40001']) {
      const translated = translateInventoryLocationError({ message: 'falha', cause: { code } });
      expect(translated, code).toBeInstanceOf(InventoryLocationError);
      expect(translated, code).toMatchObject({ code: 'INVENTORY_LOCATION_CONCURRENT_UPDATE', statusCode: 409 });
    }
    const { backend, service, ctx } = fixture();
    const k = key();
    const created = await service.createWithReplay(ctx(), { businessUnitId: UNIT_1, name: 'Loja Centro', code: 'LOJA-INFRA' }, k);
    // Mesma chave e mesmo corpo, mas o banco cai (conexão) no meio: o erro sobe como veio, não vira "repetição" do vencedor.
    const outage = Object.assign(new Error('a conexão com o banco caiu'), { code: '57P01' });
    const spy = vi.spyOn(backend, 'transaction').mockRejectedValueOnce(outage);
    await expect(service.createWithReplay(ctx(), { businessUnitId: UNIT_1, name: 'Loja Centro', code: 'LOJA-INFRA' }, k)).rejects.toBe(outage);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    // A corrida verdadeira (chave primária) continua devolvendo o vencedor.
    const again = await service.createWithReplay(ctx(), { businessUnitId: UNIT_1, name: 'Loja Centro', code: 'LOJA-INFRA' }, k);
    expect(again).toEqual({ location: created.location, replayed: true });
  });

  it('desativar depósito com saldo → 409 INVENTORY_LOCATION_HAS_STOCK; sem saldo desativa e reativa', async () => {
    const { service, ctx, backend } = fixture();
    const location = await service.create(ctx(), { businessUnitId: UNIT_1, name: 'Fundos', code: 'FUNDOS' }, key());
    backend.memory.repository.setHasStock(location.id, true);
    const blocked = await errorOf(service.update(ctx(), location.id, { active: false }));
    expect(blocked.code).toBe('INVENTORY_LOCATION_HAS_STOCK');
    expect(blocked.statusCode).toBe(409);
    expect((await service.get(scope, location.id)).active).toBe(true);
    backend.memory.repository.setHasStock(location.id, false);
    expect((await service.update(ctx(), location.id, { active: false })).active).toBe(false);
    expect((await service.update(ctx(), location.id, { active: true })).active).toBe(true);
  });

  it('o depósito padrão de venda não desativa (desmarque antes); depósito inativo não vira padrão', async () => {
    const { service, ctx } = fixture();
    const main = await service.create(ctx(), { businessUnitId: null, name: 'Principal', code: 'PRINCIPAL', isDefaultForSales: true }, key());
    const deactivate = await errorOf(service.update(ctx(), main.id, { active: false }));
    expect(deactivate.code).toBe('INVENTORY_LOCATION_DEFAULT_INACTIVE');
    const both = await service.update(ctx(), main.id, { isDefaultForSales: false, active: false });
    expect(both).toMatchObject({ isDefaultForSales: false, active: false });
    const promoteInactive = await errorOf(service.update(ctx(), main.id, { isDefaultForSales: true }));
    expect(promoteInactive.code).toBe('INVENTORY_LOCATION_DEFAULT_INACTIVE');
  });

  it('defaultForSales: o padrão da unidade (ou da empresa, sem unidade); sem padrão → 409, sem cair no da empresa', async () => {
    const { service, ctx } = fixture();
    const main = await service.create(ctx(), { businessUnitId: null, name: 'Principal', code: 'PRINCIPAL', isDefaultForSales: true }, key());
    const store = await service.create(ctx(), { businessUnitId: UNIT_1, name: 'Loja', code: 'LOJA', isDefaultForSales: true }, key());
    expect(await service.defaultForSales(scope, null)).toEqual(main);
    expect(await service.defaultForSales(scope, UNIT_1)).toEqual(store);
    const missing = await errorOf(service.defaultForSales(scope, UNIT_2));
    expect(missing.code).toBe('INVENTORY_DEFAULT_LOCATION_MISSING');
    expect(missing.statusCode).toBe(409);
    const otherMissing = await errorOf(service.defaultForSales(otherCompany, null));
    expect(otherMissing.code).toBe('INVENTORY_DEFAULT_LOCATION_MISSING');
  });

  it('alterar: patch vazio → 400; nome e padrão mudam; a unidade não é campo do patch', async () => {
    const { service, ctx } = fixture();
    const location = await service.create(ctx(), { businessUnitId: UNIT_1, name: 'Loja', code: 'LOJA' }, key());
    const empty = await errorOf(service.update(ctx(), location.id, {}));
    expect(empty.code).toBe('INVENTORY_LOCATION_PATCH_EMPTY');
    expect(empty.statusCode).toBe(400);
    const renamed = await service.update(ctx(), location.id, { name: 'Loja do centro', isDefaultForSales: true });
    expect(renamed).toEqual({ ...location, name: 'Loja do centro', isDefaultForSales: true });
    // Um campo a mais (vindo de fora do tipo) é ignorado: a unidade do depósito não muda pelo patch.
    const sneakyPatch = { name: 'Loja', businessUnitId: UNIT_2 };
    const sneaky = await service.update(ctx(), location.id, sneakyPatch);
    expect(sneaky.businessUnitId).toBe(UNIT_1);
  });

  it('depósito de outra empresa → 404 igual ao inexistente', async () => {
    const { service, ctx } = fixture();
    const location = await service.create(ctx(), { businessUnitId: null, name: 'Principal', code: 'PRINCIPAL' }, key());
    const foreign = await errorOf(service.get(otherCompany, location.id));
    const unknown = await errorOf(service.get(scope, '55555555-5555-4555-8555-555555555555'));
    expect(foreign.code).toBe('INVENTORY_LOCATION_NOT_FOUND');
    expect(foreign.statusCode).toBe(404);
    expect({ code: unknown.code, message: unknown.message }).toEqual({ code: foreign.code, message: foreign.message });
    const patchForeign = await errorOf(service.update(ctx('outra-pessoa', otherCompany), location.id, { name: 'Invasão' }));
    expect(patchForeign.code).toBe('INVENTORY_LOCATION_NOT_FOUND');
  });

  it('trilha na mesma transação: inventory.location.create e inventory.location.update', async () => {
    const { service, ctx, events } = fixture();
    const location = await service.create(ctx(), { businessUnitId: UNIT_1, name: 'Loja', code: 'LOJA' }, key());
    await service.update(ctx(), location.id, { name: 'Loja nova' });
    expect(events.map((event) => [event.action, event.resource, event.recordId])).toEqual([
      ['inventory.location.create', 'inventory_locations', location.id],
      ['inventory.location.update', 'inventory_locations', location.id],
    ]);
    expect(events[1]!.before).toMatchObject({ name: 'Loja' });
    expect(events[1]!.after).toMatchObject({ name: 'Loja nova' });
  });

  it('mensagens em português, com a próxima ação', () => {
    const forbidden = /\b(the|is|was|not|already|required|invalid)\b/iu;
    for (const code of INVENTORY_LOCATION_ERROR_CODES) {
      const message = new InventoryLocationError(code).message;
      expect(message, code).not.toMatch(forbidden);
      expect(message.length, code).toBeGreaterThan(20);
    }
  });
});
