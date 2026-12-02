import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesApiError, SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { SalesContext, SalesDocumentCommand } from '../api/src/sales/sales.service.js';

/*
 * F2-FIX19 (parecer Codex da FIX17/18, achado 3): a repetição com a mesma idempotencyKey também confere
 * `overrideCreditLimit`. Venda que só passou porque foi LIBERADA acima do limite de crédito, repetida SEM
 * a liberação → 422 IDEMPOTENCY_KEY_REUSED (devolver calado a venda liberada esconde de quem envia que ela
 * precisou de liberação). Repetida com a liberação → o mesmo documento.
 * Decisão: a liberação é uma permissão ("pode passar do limite"), não um dado gravado no documento. O que
 * fica gravado é SE a venda foi liberada (trilha sales.credit_limit.override da própria venda). Venda que
 * não precisou de liberação continua a mesma com ou sem a flag na repetição (efeito igual).
 */
const scope = { tenantId: 'tenant-fix19', companyId: 'company-fix19' };
const TODAY = '2026-12-02';

async function buildFixture() {
  const partiesRepository = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemorySalesStore(new InMemorySalesRepository());
  const receivables = new RecordingReceivablesPort(scope);
  const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-FIX19', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const comLimite = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Com Limite FIX19', creditLimitCents: 15000 }, 'user-dono');
  const semLimite = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Sem Limite FIX19' }, 'user-dono');
  receivables.addOpen(comLimite.id, 10000);
  const service = new SalesService({
    store, lookups: { parties: partiesRepository, catalog, pricing },
    receivables, commissions: new RecordingCommissionsPort(), inventory: new RecordingInventoryPort(),
    today: () => TODAY,
  });
  return { service, item, comLimite, semLimite };
}

let f: Awaited<ReturnType<typeof buildFixture>>;
beforeEach(async () => {
  f = await buildFixture();
});

function context(): SalesContext {
  return { scope, actorId: 'user-gerente', canApprove: true, audit: async () => undefined, authorize: () => undefined };
}

async function errorOf(promise: Promise<unknown>): Promise<SalesApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SalesApiError) return error;
    throw error;
  }
  throw new Error('esperava erro');
}

const sale = (partyId: string): SalesDocumentCommand => ({
  partyId,
  items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 10000 }],
});

describe('F2-FIX19: idempotência da venda compara a liberação de crédito', () => {
  it('venda liberada acima do limite, repetida SEM overrideCreditLimit → 422 IDEMPOTENCY_KEY_REUSED; com → o mesmo documento', async () => {
    // Sem a liberação o limite recusa (nada é gravado).
    const refused = await errorOf(f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix19-libera', ...sale(f.comLimite.id) }));
    expect(refused.code).toBe('CREDIT_LIMIT_EXCEEDED');
    const released = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix19-libera', overrideCreditLimit: true, ...sale(f.comLimite.id) });

    for (const override of [undefined, false] as const) {
      const replay = await errorOf(f.service.create(context(), {
        kind: 'venda', idempotencyKey: 'fix19-libera', ...(override === undefined ? {} : { overrideCreditLimit: override }), ...sale(f.comLimite.id),
      }));
      expect(replay.statusCode, String(override)).toBe(422);
      expect(replay.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    const same = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix19-libera', overrideCreditLimit: true, ...sale(f.comLimite.id) });
    expect(same.id).toBe(released.id);
  });

  it('venda que não precisou de liberação: repetida com ou sem a flag → o mesmo documento (efeito igual)', async () => {
    const first = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix19-livre', ...sale(f.semLimite.id) });
    const withFlag = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix19-livre', overrideCreditLimit: true, ...sale(f.semLimite.id) });
    const without = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix19-livre', ...sale(f.semLimite.id) });
    expect(withFlag.id).toBe(first.id);
    expect(without.id).toBe(first.id);
  });

  it('orçamento (a flag não tem efeito): repetido com a flag → o mesmo documento', async () => {
    const first = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix19-orc', ...sale(f.comLimite.id) });
    const replay = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix19-orc', overrideCreditLimit: true, ...sale(f.comLimite.id) });
    expect(replay.id).toBe(first.id);
  });
});
