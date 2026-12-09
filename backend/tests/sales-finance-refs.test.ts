import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { LEDGER_SALES_FINANCE_REF_FIELDS } from '../api/src/finance/ledger-finance-refs.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { salesFinanceScopes } from '../api/src/sales/sales-access.js';
import { SalesApiError, SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LedgerSalesFinanceRefField, LedgerSalesFinanceRefs, SalesFinanceRefsLookup } from '../api/src/finance/ledger-finance-refs.js';
import type { SalesContext, SalesDocumentCommand } from '../api/src/sales/sales.service.js';

/*
 * F2-FIX3 (achado 6 da revisão da onda 3): a categoria financeira, o centro de custo e a conta
 * bancária da venda vão para o título a receber. Antes não eram conferidos. Agora, ao criar, converter,
 * faturar, duplicar e editar:
 *   - fora do escopo de conta/centro de custo do perfil de quem age (o mesmo critério do Financeiro da
 *     F1: lista do perfil, "all" libera, dono libera) → 403 ACCESS_SCOPE_DENIED;
 *   - id que não é desta empresa (inventado ou de outra empresa) → 422 SALES_FINANCE_REF_UNKNOWN;
 *   - nos dois casos nada é gravado (nem documento, nem número, nem título).
 * O escopo é conferido ANTES da existência: quem tem escopo restrito não descobre se uma conta fora
 * dele existe.
 */
/**
 * F3-C5: a conferência em memória (ids conhecidos por empresa) era a `InMemorySalesFinanceRefs` do arquivo
 * antigo `finance/sales-finance-refs.ts`, removido no corte; o teste é do SERVIÇO de vendas, então a porta
 * em memória vem para cá, com o mesmo comportamento (o Postgres usa `LedgerFinanceRefs`, os cadastros do razão).
 */
class InMemorySalesFinanceRefs implements SalesFinanceRefsLookup {
  private readonly known = new Map<string, { categories: Set<string>; costCenters: Set<string>; bankAccounts: Set<string> }>();

  add(target: { tenantId: string; companyId: string }, ids: { categories?: readonly string[]; costCenters?: readonly string[]; bankAccounts?: readonly string[] }): void {
    const key = `${target.tenantId}\u0000${target.companyId}`;
    const current = this.known.get(key) ?? { categories: new Set<string>(), costCenters: new Set<string>(), bankAccounts: new Set<string>() };
    for (const id of ids.categories ?? []) current.categories.add(id);
    for (const id of ids.costCenters ?? []) current.costCenters.add(id);
    for (const id of ids.bankAccounts ?? []) current.bankAccounts.add(id);
    this.known.set(key, current);
  }

  async unknownRefs(target: { tenantId: string; companyId: string }, refs: LedgerSalesFinanceRefs): Promise<LedgerSalesFinanceRefField[]> {
    const known = this.known.get(`${target.tenantId}\u0000${target.companyId}`);
    const sets: Record<LedgerSalesFinanceRefField, Set<string> | undefined> = {
      financeCategoryId: known?.categories,
      costCenterId: known?.costCenters,
      bankAccountId: known?.bankAccounts,
    };
    return LEDGER_SALES_FINANCE_REF_FIELDS.filter((field) => {
      const id = refs[field];
      return typeof id === 'string' && id !== '' && !sets[field]?.has(id);
    });
  }
}

const scope = { tenantId: 'tenant-fix3', companyId: 'empresa-a' };
const otherCompany = { tenantId: 'tenant-fix3', companyId: 'empresa-b' };
const TODAY = '2026-12-02';

let f: Awaited<ReturnType<typeof buildFixture>>;

async function buildFixture() {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const receivables = new RecordingReceivablesPort(scope);
  const finance = new InMemorySalesFinanceRefs();
  finance.add(scope, { categories: ['cat-vendas'], costCenters: ['cc-loja', 'cc-web'], bankAccounts: ['conta-itau', 'conta-caixa'] });
  finance.add(otherCompany, { categories: ['cat-b'], costCenters: ['cc-b'], bankAccounts: ['conta-b'] });
  const cliente = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-1', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const service = new SalesService({
    store,
    lookups: { parties, catalog, pricing, finance },
    receivables,
    commissions: new RecordingCommissionsPort(),
    inventory: new RecordingInventoryPort(),
    today: () => TODAY,
  });
  return { service, salesRepository, receivables, cliente, item };
}

function context(overrides: Partial<SalesContext> = {}): SalesContext {
  return {
    scope,
    actorId: 'user-vendedor',
    canApprove: false,
    audit: async () => undefined,
    authorize: () => undefined,
    ...overrides,
  };
}

const scoped = (bankAccountIds: 'all' | string[], costCenterIds: 'all' | string[]) => context({ financeScopes: { bankAccountIds, costCenterIds } });

function command(overrides: Partial<SalesDocumentCommand> = {}): SalesDocumentCommand {
  return { partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 10000 }], ...overrides };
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

async function nothingRecorded(): Promise<void> {
  expect((await f.salesRepository.list(scope, { page: 1, pageSize: 50 })).items).toEqual([]);
  expect(f.receivables.calls).toEqual([]);
}

beforeEach(async () => {
  f = await buildFixture();
});

describe('F2-FIX3: categoria, centro de custo e conta da venda conferidos', () => {
  it('venda com conta, centro e categoria desta empresa → criada e o título leva os três', async () => {
    const sale = await f.service.create(scoped(['conta-itau'], ['cc-loja']), {
      kind: 'venda', idempotencyKey: 'fix3-venda-ok', ...command({ financeCategoryId: 'cat-vendas', costCenterId: 'cc-loja', bankAccountId: 'conta-itau' }),
    });
    expect(sale).toMatchObject({ status: 'confirmada', financeCategoryId: 'cat-vendas', costCenterId: 'cc-loja', bankAccountId: 'conta-itau' });
    expect(f.receivables.calls.map((call) => call.method)).toEqual(['createForSale']);
  });

  it('id que não é desta empresa (inventado ou da empresa B) → 422 SALES_FINANCE_REF_UNKNOWN em pt-BR, nada gravado', async () => {
    const cases: Array<[Partial<SalesDocumentCommand>, string[], string]> = [
      [{ costCenterId: 'cc-inventado' }, ['costCenterId'], 'O centro de custo escolhido não é desta empresa. Escolha um da lista do Financeiro.'],
      [{ bankAccountId: 'conta-b' }, ['bankAccountId'], 'A conta bancária escolhida não é desta empresa. Escolha uma da lista do Financeiro.'],
      [{ financeCategoryId: 'cat-b' }, ['financeCategoryId'], 'A categoria financeira escolhida não é desta empresa. Escolha uma da lista do Financeiro.'],
      [{ financeCategoryId: 'x', costCenterId: 'y', bankAccountId: 'z' }, ['financeCategoryId', 'costCenterId', 'bankAccountId'],
        'A categoria financeira, o centro de custo e a conta bancária escolhidos não são desta empresa. Escolha da lista do Financeiro.'],
    ];
    for (const [refs, fields, message] of cases) {
      for (const kind of ['venda', 'orcamento', 'pedido'] as const) {
        const error = await errorOf(f.service.create(context(), { kind, idempotencyKey: `fix3-${kind}-${fields.join('-')}`, ...command(refs) }));
        expect(error, `${kind} ${JSON.stringify(refs)}`).toMatchObject({ statusCode: 422, code: 'SALES_FINANCE_REF_UNKNOWN', message, details: { fields } });
      }
    }
    await nothingRecorded();
  });

  it('fora do escopo de conta ou de centro de custo do perfil → 403 ACCESS_SCOPE_DENIED, mesmo se o id nem existir; nada gravado', async () => {
    const cases: Array<[ReturnType<typeof scoped>, Partial<SalesDocumentCommand>]> = [
      [scoped(['conta-itau'], 'all'), { bankAccountId: 'conta-caixa' }],
      [scoped('all', ['cc-loja']), { costCenterId: 'cc-web' }],
      [scoped(['conta-itau'], ['cc-loja']), { bankAccountId: 'conta-itau', costCenterId: 'cc-web' }],
      [scoped([], 'all'), { bankAccountId: 'conta-que-nao-existe' }],
    ];
    for (const [ctx, refs] of cases) {
      const error = await errorOf(f.service.create(ctx, { kind: 'venda', idempotencyKey: `fix3-escopo-${JSON.stringify(refs).length}-${Object.keys(refs).join('')}`, ...command(refs) }));
      expect(error, JSON.stringify(refs)).toMatchObject({
        statusCode: 403,
        code: 'ACCESS_SCOPE_DENIED',
        message: 'A conta bancária ou o centro de custo escolhido está fora do seu acesso. Escolha um que você pode usar ou peça ao dono da empresa.',
      });
    }
    await nothingRecorded();
    // Sem conta nem centro na venda, o escopo não impede vender (o vendedor não precisa do Financeiro).
    const plain = await f.service.create(scoped(['conta-itau'], ['cc-loja']), { kind: 'venda', idempotencyKey: 'fix3-sem-refs', ...command() });
    expect(plain.status).toBe('confirmada');
  });

  it('converter, faturar e duplicar conferem de novo com o perfil de quem age agora', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix3-orc', ...command({ costCenterId: 'cc-web', bankAccountId: 'conta-caixa' }) });
    const converted = await errorOf(f.service.convert(scoped('all', ['cc-loja']), quote.id, { to: 'venda', idempotencyKey: 'fix3-conv' }));
    expect(converted).toMatchObject({ statusCode: 403, code: 'ACCESS_SCOPE_DENIED' });

    const order = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix3-ped', ...command({ bankAccountId: 'conta-caixa' }) });
    const invoiced = await errorOf(f.service.invoiceOrder(scoped(['conta-itau'], 'all'), order.id, { idempotencyKey: 'fix3-fat' }));
    expect(invoiced).toMatchObject({ statusCode: 403, code: 'ACCESS_SCOPE_DENIED' });

    const duplicated = await errorOf(f.service.duplicate(scoped(['conta-itau'], 'all'), order.id, { idempotencyKey: 'fix3-dup' }));
    expect(duplicated).toMatchObject({ statusCode: 403, code: 'ACCESS_SCOPE_DENIED' });
    expect(f.receivables.calls).toEqual([]);
  });

  it('editar: id de outra empresa → 422; fora do escopo → 403; limpar (null) passa', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix3-orc-edit', ...command({ costCenterId: 'cc-loja' }) });
    expect(await errorOf(f.service.update(context(), quote.id, { costCenterId: 'cc-b' }))).toMatchObject({ statusCode: 422, code: 'SALES_FINANCE_REF_UNKNOWN' });
    expect(await errorOf(f.service.update(scoped('all', ['cc-loja']), quote.id, { costCenterId: 'cc-web' }))).toMatchObject({ statusCode: 403, code: 'ACCESS_SCOPE_DENIED' });
    expect((await f.service.get(scope, quote.id))!.costCenterId).toBe('cc-loja');
    const cleared = await f.service.update(scoped('all', ['cc-loja']), quote.id, { costCenterId: null });
    expect(cleared.costCenterId).toBeUndefined();
    const changed = await f.service.update(context(), quote.id, { bankAccountId: 'conta-itau', financeCategoryId: 'cat-vendas' });
    expect(changed).toMatchObject({ bankAccountId: 'conta-itau', financeCategoryId: 'cat-vendas' });
  });
});

describe('F2-FIX3: escopo financeiro do perfil para a venda', () => {
  const access = (overrides: Partial<EffectiveAccess>): EffectiveAccess => ({
    isOwner: false,
    grants: [{ resource: 'sales', actions: ['view', 'create'], ownOnly: false }],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    ...overrides,
  } as EffectiveAccess);

  it('dono: tudo; perfil: as listas dele; malformado: nada (falha fechada)', () => {
    expect(salesFinanceScopes(access({ isOwner: true, scopes: { bankAccountIds: ['a'], costCenterIds: ['b'] } }))).toEqual({ bankAccountIds: 'all', costCenterIds: 'all' });
    expect(salesFinanceScopes(access({ scopes: { bankAccountIds: ['conta-itau'], costCenterIds: 'all' } }))).toEqual({ bankAccountIds: ['conta-itau'], costCenterIds: 'all' });
    expect(salesFinanceScopes(access({ scopes: undefined as unknown as EffectiveAccess['scopes'] }))).toEqual({ bankAccountIds: [], costCenterIds: [] });
  });
});
