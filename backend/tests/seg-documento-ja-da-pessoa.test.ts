import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesApiError, SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { partyReach } from '../api/src/parties/party-reach.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { SalesContext, SalesDocumentCommand } from '../api/src/sales/sales.service.js';

/*
 * Documento que já é da pessoa funciona até o fim, com o cliente de quem for: converter e faturar não escolhem a pessoa de novo.
 * Documento novo segue o alcance de quem escolhe.
 */
const scope = { tenantId: 'tenant-doc', companyId: 'company-doc' };
const TODAY = '2026-12-02';

async function buildFixture() {
  const partiesRepository = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const receivables = new RecordingReceivablesPort(scope);
  const commissions = new RecordingCommissionsPort();
  const inventory = new RecordingInventoryPort();
  const cliente = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Ltda' }, 'user-dono');
  const comLimite = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Limite', creditLimitCents: 30000 }, 'user-dono');
  const vendedor = await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));
  const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-DOC', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const service = new SalesService({ store, lookups: { parties: partiesRepository, catalog, pricing }, receivables, commissions, inventory, today: () => TODAY });
  await store.transaction(scope, (tx) => salesRepository.saveSettings(tx, scope, { maxDiscountBp: 1000, defaultInstallments: 1, defaultIntervalDays: 30 }, 'user-dono'));
  return { service, store, receivables, commissions, cliente, comLimite, vendedor, item };
}

let f: Awaited<ReturnType<typeof buildFixture>>;
let events: AuditEvent[];

function context(overrides: Partial<SalesContext> = {}): SalesContext {
  return { scope, actorId: 'user-vendedor', canApprove: false, audit: async (event) => { events.push(event); }, authorize: () => undefined, ...overrides };
}

function doc(overrides: Partial<SalesDocumentCommand> = {}): SalesDocumentCommand {
  return { partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '2', unitPriceCents: 10000 }], ...overrides };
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

beforeEach(async () => {
  f = await buildFixture();
  events = [];
});

describe('documento já gravado com cliente de outra pessoa', () => {
  const access = { profileId: 'p', profileName: 'Vendas', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: ['customers', 'suppliers', 'sales'].map((resource) => ({ resource, actions: ['view', 'create', 'edit'], ownOnly: true })) } as never;
  const vera = () => context({ reachesParty: partyReach('user-vendedor', access, scope) } as never);
  // O dono da empresa faz o orçamento do cliente dele e põe a Vera como vendedora: o orçamento é dela.
  const quote = (kind: 'orcamento' | 'pedido') => f.service.create(context({ actorId: 'user-dono' }), { kind, idempotencyKey: `doc-${kind}-0001`, ...doc({ salespersonId: f.vendedor.id }) });
  it('a vendedora do orçamento converte em venda', async () => {
    const q = await quote('orcamento'); expect(q.ownerId).toBe('user-vendedor');
    await f.service.update(vera(), q.id, { notes: 'x' } as never);
    expect(await f.service.convert(vera(), q.id, { to: 'venda', idempotencyKey: 'doc-conv-0001' })).toMatchObject({ kind: 'venda', status: 'confirmada' });
  });
  it('a vendedora do orçamento converte em pedido', async () => {
    const q = await quote('orcamento');
    expect(await f.service.convert(vera(), q.id, { to: 'pedido', idempotencyKey: 'doc-conv-0002' })).toMatchObject({ kind: 'pedido' });
  });
  it('a vendedora do pedido fatura', async () => {
    const q = await quote('pedido'); const s = f.service as never as Record<string, (...x: unknown[]) => Promise<unknown>>;
    expect(await s.invoiceOrder!.call(f.service, vera(), q.id, { idempotencyKey: 'doc-fat-0001' })).toMatchObject({ kind: 'venda' });
  });
  it('cliente de outra pessoa em documento novo continua recusado', async () => {
    expect(await errorOf(f.service.create(vera(), { kind: 'orcamento', idempotencyKey: 'doc-novo-0001', ...doc() }))).toMatchObject({ code: 'SALES_PARTY_NOT_FOUND' });
  });
});
