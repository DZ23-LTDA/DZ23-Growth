import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleCatalogRepository } from '../api/src/catalog/index.js';
import { DrizzlePartiesRepository, PARTY_REFERENCE_SOURCES } from '../api/src/parties/index.js';
import { ContractError, DrizzleContractsRepository } from '../api/src/recurring-contracts/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ContractErrorCode, ContractInput } from '../api/src/recurring-contracts/index.js';

/*
 * F2-D1 no Postgres real (migração 20261202000800_f2_contratos_recorrentes.sql), banco
 * descartável dz23_f2_d1, como dz23_app:
 *   - privilégio mínimo (sem TRUNCATE; DELETE só nos itens; sem mudar id, empresa, número,
 *     contrato pai nem competência);
 *   - empresa B não lê nem grava linha da A nas 4 tabelas (RLS) e não aponta para pessoa, item,
 *     vendedor ou contrato da A (FKs compostas); variação precisa ser do item da linha;
 *   - competência repetida recusada pelo banco (e `insertBillingOnce` devolve null, inclusive em
 *     duas conexões ao mesmo tempo);
 *   - CHECKs recusam fim, reajuste, desconto e cobrança incoerentes;
 *   - search_text calculado pelo banco (número, pessoa, observações) e busca pelo repositório;
 *   - o repositório converte numeric ↔ centavos sem perder centavo e mapeia as recusas.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-d1-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const actor = 'user-d1-dono';
const TABLES = ['sales_contracts', 'sales_contract_items', 'sales_contract_billings', 'sales_contract_adjustments'] as const;

type PgError = { code?: string; message?: string; constraint?: string; cause?: { code?: string; message?: string; constraint?: string } };
type Fixtures = { party: string; item: string; variant: string; otherItem: string; salesperson: string };

describeWithDatabase('F2-D1: contratos recorrentes no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let repository: DrizzleContractsRepository;
  let a: Fixtures;
  let b: Fixtures;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '5',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new DrizzleContractsRepository(database);
    await cleanup();
    a = await seed(companyA, 'Padaria Aurora Ltda');
    b = await seed(companyB, 'Oficina Beta');
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const nameOf of ['sales_contract_adjustments', 'sales_contract_billings', 'sales_contract_items', 'sales_contracts',
      'catalog_item_variants', 'catalog_items', 'salespeople', 'parties']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  /** Pessoa, item com variação, outro item e vendedor da empresa, gravados pelo migrador (sem RLS). */
  async function seed(companyId: string, partyName: string): Promise<Fixtures> {
    const party = (await admin.query<{ id: string }>(
      `INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, trade_name, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pj', ARRAY['customer'], $3, 'Fantasia Única', 'u', 'u', 'u') RETURNING id`, [tenantId, companyId, partyName],
    )).rows[0]!.id;
    const item = (await admin.query<{ id: string }>(
      `INSERT INTO public.catalog_items (tenant_id, company_id, type, format, name, sku, unit, owner_id)
       VALUES ($1, $2, 'produto', 'com_variacao', 'Plano', $3, 'UN', 'u') RETURNING id`, [tenantId, companyId, `PLANO-${randomUUID().slice(0, 8)}`],
    )).rows[0]!.id;
    const variant = (await admin.query<{ id: string }>(
      `INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku)
       VALUES ($1, $2, $3, '{"nivel":"ouro"}', $4) RETURNING id`, [tenantId, companyId, item, `PLANO-OURO-${randomUUID().slice(0, 8)}`],
    )).rows[0]!.id;
    const otherItem = (await admin.query<{ id: string }>(
      `INSERT INTO public.catalog_items (tenant_id, company_id, type, format, name, sku, unit, owner_id)
       VALUES ($1, $2, 'servico', 'simples', 'Suporte', $3, 'H', 'u') RETURNING id`, [tenantId, companyId, `SUP-${randomUUID().slice(0, 8)}`],
    )).rows[0]!.id;
    const salesperson = (await admin.query<{ id: string }>(
      `INSERT INTO public.salespeople (tenant_id, company_id, name, created_by) VALUES ($1, $2, 'Vera Vendas', 'teste:fixture') RETURNING id`, [tenantId, companyId],
    )).rows[0]!.id;
    return { party, item, variant, otherItem, salesperson };
  }

  function input(fixtures: Fixtures, overrides: Partial<ContractInput> = {}): ContractInput {
    return {
      number: 1,
      partyId: fixtures.party,
      salespersonId: fixtures.salesperson,
      items: [
        { itemId: fixtures.item, variantId: fixtures.variant, description: 'Plano ouro', quantity: '1', unitPriceCents: 19_990 },
        { itemId: fixtures.otherItem, description: 'Horas de suporte', quantity: '2.5', unitPriceCents: 12_345, discountCents: 1 },
      ],
      discount: { type: 'valor', value: 500 },
      billing: { frequency: 'mensal', dayOfMonth: 31, startDate: '2027-01-31', end: { mode: 'n_vezes', count: 12 }, paymentMethod: 'pix', generateDaysBefore: 5, installmentsPerBilling: 1 },
      adjustment: { mode: 'indice', index: 'ipca', month: 1 },
      notes: 'Assinatura café da manhã',
      ownerId: 'user-vendedora',
      terms: { secoes: [{ titulo: 'Objeto', texto: 'Fornecimento mensal' }], versao: 3 },
      ...overrides,
    };
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function contractCode(promise: Promise<unknown>): Promise<ContractErrorCode | string> {
    try {
      await promise;
    } catch (error) {
      return error instanceof ContractError ? error.code : `NAO_E_CONTRACT_ERROR:${(error as Error).message}`;
    }
    return 'NO_ERROR';
  }

  async function asApp<T>(companyId: string | null, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      if (companyId) {
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      }
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  /** O contrato nº 1 da A (o único com "café" nas observações). */
  async function contractOne() {
    const [found] = await repository.list(scopeA, { q: 'cafe' });
    expect(found?.number).toBe(1);
    return found!;
  }

  const inA = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const inB = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeB, work);

  it('o app roda como dz23_app: sem TRUNCATE, DELETE só nos itens, sem mudar chave, número, contrato pai nem competência', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    for (const nameOf of TABLES) {
      const { rows } = await admin.query(`
        SELECT has_table_privilege('dz23_app', $1, 'SELECT') AS can_select,
               has_table_privilege('dz23_app', $1, 'INSERT') AS can_insert,
               has_table_privilege('dz23_app', $1, 'DELETE') AS can_delete,
               has_table_privilege('dz23_app', $1, 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
               has_column_privilege('dz23_app', $1, 'company_id', 'UPDATE') AS can_move_company,
               has_column_privilege('dz23_app', $1, 'id', 'UPDATE') AS can_change_id,
               has_column_privilege('dz23_app', $1, 'updated_at', 'UPDATE') AS can_touch,
               has_table_privilege('dz23_scheduler', $1, 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
               has_table_privilege('public', $1, 'SELECT,INSERT,UPDATE,DELETE') AS public_any,
               (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = $1::regclass) AS forced
      `, [`public.${nameOf}`]);
      expect(rows[0], nameOf).toEqual({
        can_select: true,
        can_insert: true,
        can_delete: nameOf === 'sales_contract_items',
        can_destroy: false,
        can_move_company: false,
        can_change_id: false,
        can_touch: true,
        scheduler_any: false,
        public_any: false,
        forced: true,
      });
    }
    const fixed = await admin.query(`
      SELECT has_column_privilege('dz23_app', 'public.sales_contracts', 'number', 'UPDATE') AS contract_number,
             has_column_privilege('dz23_app', 'public.sales_contracts', 'search_text', 'UPDATE') AS contract_search,
             has_column_privilege('dz23_app', 'public.sales_contract_items', 'contract_id', 'UPDATE') AS item_parent,
             has_column_privilege('dz23_app', 'public.sales_contract_billings', 'competence', 'UPDATE') AS billing_competence,
             has_column_privilege('dz23_app', 'public.sales_contract_billings', 'amount', 'UPDATE') AS billing_amount,
             has_column_privilege('dz23_app', 'public.sales_contract_adjustments', 'competence', 'UPDATE') AS adjustment_competence,
             has_column_privilege('dz23_app', 'public.sales_contract_adjustments', 'before_amount', 'UPDATE') AS adjustment_before`);
    expect(fixed.rows[0]).toEqual({
      contract_number: false, contract_search: false, item_parent: false, billing_competence: false,
      billing_amount: false, adjustment_competence: false, adjustment_before: false,
    });
  });

  it('o repositório grava e lê pelo banco: centavos exatos, quantidade normalizada, terms e reajuste intactos', async () => {
    const created = await inA((tx) => repository.create(tx, scopeA, input(a), actor));
    const read = await repository.get(scopeA, created.id);
    expect(read).toEqual(created);
    expect(read).toEqual(expect.objectContaining({
      number: 1, status: 'rascunho', partyId: a.party, salespersonId: a.salesperson, discount: { type: 'valor', value: 500 },
      adjustment: { mode: 'indice', index: 'ipca', month: 1 }, billingsGenerated: 0, ownerId: 'user-vendedora',
      terms: { secoes: [{ titulo: 'Objeto', texto: 'Fornecimento mensal' }], versao: 3 }, createdBy: actor, updatedBy: actor,
      billing: { frequency: 'mensal', dayOfMonth: 31, startDate: '2027-01-31', end: { mode: 'n_vezes', count: 12 }, paymentMethod: 'pix', generateDaysBefore: 5, installmentsPerBilling: 1 },
    }));
    expect(read?.items).toEqual([
      expect.objectContaining({ itemId: a.item, variantId: a.variant, description: 'Plano ouro', quantity: '1', unitPriceCents: 19_990, discountCents: 0 }),
      expect.objectContaining({ itemId: a.otherItem, description: 'Horas de suporte', quantity: '2.5', unitPriceCents: 12_345, discountCents: 1 }),
    ]);
    const stored = await admin.query<{ quantity: string; unit_price: string; discount_amount: string; line_number: number }>(
      'SELECT quantity::text, unit_price::text, discount_amount::text, line_number FROM public.sales_contract_items WHERE contract_id = $1 ORDER BY line_number', [created.id],
    );
    expect(stored.rows).toEqual([
      { quantity: '1.0000', unit_price: '199.90', discount_amount: '0.00', line_number: 1 },
      { quantity: '2.5000', unit_price: '123.45', discount_amount: '0.01', line_number: 2 },
    ]);

    const { notes: _notes, terms: _terms, ...withoutOptionals } = input(a);
    const max = await inA((tx) => repository.create(tx, scopeA, {
      ...withoutOptionals,
      number: 2, discount: { type: 'percentual', value: 1050 }, adjustment: null,
      items: [{ itemId: a.otherItem, description: 'Teto', quantity: '9999999999.9999', unitPriceCents: 99_999_999_999_999 }],
      billing: { frequency: 'anual', startDate: '2028-02-29', end: { mode: 'sem_fim' }, paymentMethod: 'a_combinar', generateDaysBefore: 0, installmentsPerBilling: 1 },
    }, actor));
    expect(await repository.get(scopeA, max.id)).toEqual(max);
    expect(max).toEqual(expect.objectContaining({ adjustment: null, discount: { type: 'percentual', value: 1050 } }));
    expect(max.billing).not.toHaveProperty('dayOfMonth');
    expect(max.items[0]).toEqual(expect.objectContaining({ quantity: '9999999999.9999', unitPriceCents: 99_999_999_999_999 }));
  });

  it('search_text é do banco: número, nome e fantasia da pessoa e observações, sem acento; a busca do repositório usa', async () => {
    const { rows } = await admin.query<{ search_text: string }>('SELECT search_text FROM public.sales_contracts WHERE tenant_id = $1 AND company_id = $2 AND number = 1', [tenantId, companyA]);
    expect(rows[0]!.search_text).toContain('contrato 1');
    expect(rows[0]!.search_text).toContain('padaria aurora');
    expect(rows[0]!.search_text).toContain('fantasia unica');
    expect(rows[0]!.search_text).toContain('cafe da manha');
    // O app não grava search_text à mão: o gatilho recalcula.
    const forged = await asApp(companyA, async () => {
      await app.query("UPDATE public.sales_contracts SET notes = 'nova observação' WHERE tenant_id = $1 AND company_id = $2 AND number = 1", [tenantId, companyA]);
      return (await app.query<{ search_text: string }>('SELECT search_text FROM public.sales_contracts WHERE number = 1')).rows[0]!.search_text;
    });
    expect(forged).toContain('nova observacao');
    expect((await repository.list(scopeA, { q: 'Aurora' })).map((contract) => contract.number)).toEqual([2, 1]);
    expect((await repository.list(scopeA, { q: 'café' })).map((contract) => contract.number)).toEqual([1]);
    expect(await repository.list(scopeA, { q: 'inexistente' })).toEqual([]);
    expect((await repository.list(scopeA)).map((contract) => [contract.number, contract.itemCount])).toEqual([[2, 1], [1, 2]]);
    expect((await repository.list(scopeA, { partyId: a.party, ownerIds: ['user-vendedora'] })).map((contract) => contract.number)).toEqual([2, 1]);
    expect(await repository.list(scopeA, { ownerIds: ['ninguem'] })).toEqual([]);
  });

  it('empresa B não lê nem grava linha da A nas 4 tabelas; sem escopo, nada', async () => {
    const contract = await contractOne();
    await inA((tx) => repository.insertBillingOnce(tx, scopeA, { contractId: contract.id, competence: '2027-01', dueDate: '2027-01-31', amountCents: 41_342 }, actor));
    await inA((tx) => repository.insertAdjustmentOnce(tx, scopeA, {
      contractId: contract.id, competence: '2028-01', mode: 'indice', index: 'ipca', beforeCents: 41_342, status: 'adiado', note: 'sem índice',
    }, actor));
    for (const nameOf of TABLES) {
      const seenByB = await asApp(companyB, async () => (await app.query(`SELECT count(*)::int AS total FROM public.${nameOf} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA])).rows[0].total);
      expect(seenByB, nameOf).toBe(0);
      const seenWithoutScope = await asApp(null, async () => (await app.query(`SELECT count(*)::int AS total FROM public.${nameOf}`)).rows[0].total);
      expect(seenWithoutScope, nameOf).toBe(0);
      const updatedByB = await asApp(companyB, async () => (await app.query(`UPDATE public.${nameOf} SET updated_at = now() WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA])).rowCount);
      expect(updatedByB, nameOf).toBe(0);
    }
    const deletedByB = await asApp(companyB, async () => (await app.query('DELETE FROM public.sales_contract_items WHERE contract_id = $1', [contract.id])).rowCount);
    expect(deletedByB).toBe(0);
    const forgedInsert = await asApp(companyB, () => errorOf(app.query(
      `INSERT INTO public.sales_contracts (tenant_id, company_id, number, party_id, start_date, owner_id) VALUES ($1, $2, 99, $3, '2027-01-01', 'u')`,
      [tenantId, companyA, a.party],
    )));
    expect(forgedInsert.code).toBe('42501');
    expect(await repository.get(scopeB, contract.id)).toBeNull();
    expect(await repository.listBillings(scopeB, contract.id)).toEqual([]);
    expect(await repository.listAdjustments(scopeB, contract.id)).toEqual([]);
    expect(await contractCode(inB((tx) => repository.insertBillingOnce(tx, scopeB, { contractId: contract.id, competence: '2027-02', dueDate: '2027-02-28', amountCents: 1 }, actor)))).toBe('CONTRACT_NOT_FOUND');
    expect(await contractCode(inB((tx) => repository.update(tx, scopeB, contract.id, { notes: 'x' }, actor)))).toBe('CONTRACT_NOT_FOUND');
  });

  it('FKs compostas: B não aponta para pessoa, vendedor, item ou contrato da A; variação precisa ser do item', async () => {
    expect(await contractCode(inB((tx) => repository.create(tx, scopeB, input(b, { number: 10, partyId: a.party }), actor)))).toBe('CONTRACT_PARTY_NOT_FOUND');
    expect(await contractCode(inB((tx) => repository.create(tx, scopeB, input(b, { number: 10, salespersonId: a.salesperson }), actor)))).toBe('CONTRACT_SALESPERSON_NOT_FOUND');
    expect(await contractCode(inB((tx) => repository.create(tx, scopeB, input(b, {
      number: 10, items: [{ itemId: a.item, description: 'Item da A', quantity: '1', unitPriceCents: 1 }],
    }), actor)))).toBe('CONTRACT_ITEM_NOT_FOUND');
    expect(await contractCode(inB((tx) => repository.create(tx, scopeB, input(b, {
      number: 10, items: [{ itemId: b.otherItem, variantId: b.variant, description: 'Variação de outro item', quantity: '1', unitPriceCents: 1 }],
    }), actor)))).toBe('CONTRACT_ITEM_NOT_FOUND');
    const own = await inB((tx) => repository.create(tx, scopeB, input(b, { number: 1 }), actor));
    expect(own.number).toBe(1);
    const contractA = await contractOne();
    const crossChild = await asApp(companyB, () => errorOf(app.query(
      `INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount) VALUES ($1, $2, $3, '2027-05', '2027-05-31', 1)`,
      [tenantId, companyB, contractA.id],
    )));
    expect(crossChild.code).toBe('23503');
  });

  it('competência repetida: o banco recusa; insertBillingOnce devolve null, inclusive em duas conexões ao mesmo tempo', async () => {
    const contract = await contractOne();
    const duplicate = await asApp(companyA, () => errorOf(app.query(
      `INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount) VALUES ($1, $2, $3, '2027-01', '2027-01-31', 1)`,
      [tenantId, companyA, contract.id],
    )));
    expect(duplicate.code).toBe('23505');
    expect(duplicate.constraint).toBe('sales_contract_billings_competence_key');
    expect(await inA((tx) => repository.insertBillingOnce(tx, scopeA, { contractId: contract.id, competence: '2027-01', dueDate: '2027-01-31', amountCents: 9 }, actor))).toBeNull();

    const results = await Promise.all([0, 1, 2].map(() => inA((tx) => repository.insertBillingOnce(tx, scopeA, {
      contractId: contract.id, competence: '2027-02', dueDate: '2027-02-28', amountCents: 41_342,
    }, actor))));
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    const billings = await repository.listBillings(scopeA, contract.id);
    expect(billings.map((billing) => [billing.competence, billing.amountCents, billing.status])).toEqual([['2027-01', 41_342, 'gerada'], ['2027-02', 41_342, 'gerada']]);

    // F2-D4 (20261202001500): a cobrança só aponta para venda que existe na mesma empresa (FK composta
    // sales_contract_billings_document_fkey); o vínculo com venda real está em recurring-billing.integration.test.ts.
    const orphan = await errorOf(inA((tx) => repository.updateBilling(tx, scopeA, billings[1]!.id, { salesDocumentId: randomUUID() }, actor)));
    expect(orphan.code ?? orphan.cause?.code).toBe('23503');
    const cancelled = await inA((tx) => repository.updateBilling(tx, scopeA, billings[1]!.id, { status: 'cancelada' }, actor));
    expect(cancelled).toEqual(expect.objectContaining({ status: 'cancelada' }));
    expect(await repository.listBillings(scopeA, contract.id)).toContainEqual(cancelled);

    const adjustmentDuplicate = await asApp(companyA, () => errorOf(app.query(
      `INSERT INTO public.sales_contract_adjustments (tenant_id, company_id, contract_id, competence, mode, index_code, before_amount, status) VALUES ($1, $2, $3, '2028-01', 'indice', 'ipca', 1, 'adiado')`,
      [tenantId, companyA, contract.id],
    )));
    expect(adjustmentDuplicate.constraint).toBe('sales_contract_adjustments_competence_key');
  });

  it('reajuste: acumulado numeric(9,6) volta com 6 casas; decisão grava quem e quando', async () => {
    const contract = await contractOne();
    const proposed = (await inA((tx) => repository.insertAdjustmentOnce(tx, scopeA, {
      contractId: contract.id, competence: '2029-01', mode: 'indice', index: 'ipca', accumulatedPercent: '4.8321',
      beforeCents: 100_000, afterCents: 104_832, notifiedAt: '2028-12-17T12:00:00.000Z',
    }, 'sistema')))!;
    expect(proposed).toEqual(expect.objectContaining({ status: 'proposto', accumulatedPercent: '4.832100', beforeCents: 100_000, afterCents: 104_832, notifiedAt: '2028-12-17T12:00:00.000Z' }));
    const applied = await inA((tx) => repository.updateAdjustment(tx, scopeA, proposed.id, { status: 'aplicado', decidedBy: 'user-d1-dono', decidedAt: '2028-12-20T08:30:00.000Z' }, actor));
    expect(applied).toEqual(expect.objectContaining({ status: 'aplicado', decidedBy: 'user-d1-dono', decidedAt: '2028-12-20T08:30:00.000Z' }));
    expect((await repository.listAdjustments(scopeA, contract.id)).map((adjustment) => [adjustment.competence, adjustment.status])).toEqual([['2028-01', 'adiado'], ['2029-01', 'aplicado']]);
  });

  it('CHECKs do banco recusam forma incoerente (mesmo escrevendo direto como dz23_app)', async () => {
    const contract = await contractOne();
    const base = `INSERT INTO public.sales_contracts (tenant_id, company_id, number, party_id, start_date, owner_id`;
    const cases: Array<[string, string, unknown[]]> = [
      ['sales_contracts_end_check', `${base}, end_mode, end_date) VALUES ($1, $2, 50, $3, '2027-03-01', 'u', 'ate_data', '2027-02-01')`, [tenantId, companyA, a.party]],
      ['sales_contracts_end_check', `${base}, end_mode) VALUES ($1, $2, 51, $3, '2027-03-01', 'u', 'n_vezes')`, [tenantId, companyA, a.party]],
      ['sales_contracts_active_day_check', `${base}, status) VALUES ($1, $2, 52, $3, '2027-03-01', 'u', 'ativo')`, [tenantId, companyA, a.party]],
      ['sales_contracts_adjustment_check', `${base}, adjustment_mode, adjustment_month) VALUES ($1, $2, 53, $3, '2027-03-01', 'u', 'indice', 3)`, [tenantId, companyA, a.party]],
      ['sales_contracts_discount_check', `${base}, discount_type, discount_amount) VALUES ($1, $2, 54, $3, '2027-03-01', 'u', 'percentual', 10)`, [tenantId, companyA, a.party]],
      ['sales_contracts_installments_check', `${base}, installments_per_billing) VALUES ($1, $2, 55, $3, '2027-03-01', 'u', 2)`, [tenantId, companyA, a.party]],
      ['sales_contracts_billings_generated_check', `${base}, end_mode, end_count, billings_generated) VALUES ($1, $2, 56, $3, '2027-03-01', 'u', 'n_vezes', 2, 3)`, [tenantId, companyA, a.party]],
      ['sales_contracts_number_check', `${base}) VALUES ($1, $2, 0, $3, '2027-03-01', 'u')`, [tenantId, companyA, a.party]],
      ['sales_contract_billings_competence_check', `INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount) VALUES ($1, $2, $3, '2027-13', '2027-01-31', 1)`, [tenantId, companyA, contract.id]],
      ['sales_contract_billings_amount_check', `INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount) VALUES ($1, $2, $3, '2027-11', '2027-11-30', -0.01)`, [tenantId, companyA, contract.id]],
      ['sales_contract_items_quantity_check', `INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price) VALUES ($1, $2, $3, 9, $4, 'x', 0, 1)`, [tenantId, companyA, contract.id, a.otherItem]],
      ['sales_contract_adjustments_decision_check', `INSERT INTO public.sales_contract_adjustments (tenant_id, company_id, contract_id, competence, mode, index_code, before_amount) VALUES ($1, $2, $3, '2030-01', 'indice', 'ipca', 1)`, [tenantId, companyA, contract.id]],
      ['sales_contract_adjustments_index_mode_check', `INSERT INTO public.sales_contract_adjustments (tenant_id, company_id, contract_id, competence, mode, before_amount, status) VALUES ($1, $2, $3, '2030-02', 'indice', 1, 'adiado')`, [tenantId, companyA, contract.id]],
      ['sales_contract_adjustments_amounts_check', `INSERT INTO public.sales_contract_adjustments (tenant_id, company_id, contract_id, competence, mode, before_amount, accumulated_percent, after_amount, status) VALUES ($1, $2, $3, '2030-03', 'percentual_fixo', 1, -100, 0, 'proposto')`, [tenantId, companyA, contract.id]],
    ];
    for (const [constraint, statement, values] of cases) {
      const failure = await asApp(companyA, () => errorOf(app.query(statement, values)));
      expect(failure.code, constraint).toBe('23514');
      expect(failure.constraint, constraint).toBe(constraint);
    }
    const repeatedNumber = await asApp(companyA, () => errorOf(app.query(`${base}) VALUES ($1, $2, 1, $3, '2027-03-01', 'u')`, [tenantId, companyA, a.party])));
    expect(repeatedNumber.constraint).toBe('sales_contracts_number_key');
    expect(await contractCode(inA((tx) => repository.create(tx, scopeA, input(a, { number: 1 }), actor)))).toBe('CONTRACT_NUMBER_DUPLICATE');
  });

  it('atualização troca itens na mesma transação; contrato apagado some e não aceita cobrança', async () => {
    const contract = await contractOne();
    const change = await inA((tx) => repository.update(tx, scopeA, contract.id, {
      status: 'ativo', activatedAt: '2027-01-02T10:00:00.000Z', nextBillingDate: '2027-03-31', billingsGenerated: 2, adjustment: null,
      items: [{ itemId: a.otherItem, description: 'Só suporte', quantity: '3', unitPriceCents: 10_000 }],
    }, 'user-editor'));
    expect(change.before.items).toHaveLength(2);
    expect(change.after).toEqual(expect.objectContaining({ status: 'ativo', billingsGenerated: 2, adjustment: null, activatedAt: '2027-01-02T10:00:00.000Z', updatedBy: 'user-editor', createdBy: actor }));
    expect(change.after.items).toEqual([expect.objectContaining({ description: 'Só suporte', quantity: '3', unitPriceCents: 10_000 })]);
    expect((await repository.list(scopeA, { status: 'ativo', nextBillingUntil: '2027-03-31' })).map((item) => item.id)).toEqual([contract.id]);
    expect(await repository.list(scopeA, { nextBillingUntil: '2027-03-30' })).toEqual([]);
    expect(await contractCode(inA((tx) => repository.update(tx, scopeA, contract.id, { billingsGenerated: 13 }, actor)))).toBe('CONTRACT_INVALID');

    await inA((tx) => repository.softDelete(tx, scopeA, contract.id, actor));
    expect(await repository.get(scopeA, contract.id)).toBeNull();
    expect(await contractCode(inA((tx) => repository.insertBillingOnce(tx, scopeA, { contractId: contract.id, competence: '2027-04', dueDate: '2027-04-30', amountCents: 1 }, actor)))).toBe('CONTRACT_NOT_FOUND');
    const deletedRow = await admin.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM public.sales_contracts WHERE id = $1', [contract.id]);
    expect(deletedRow.rows).toEqual([{ deleted: true }]);
  });

  it('pessoa e item ligados a contrato aparecem como referenciados para os repositórios de pessoas e catálogo', async () => {
    expect(PARTY_REFERENCE_SOURCES).toContainEqual({ table: 'sales_contracts', column: 'party_id' });
    // Contrato nº 1 da B (vivo) usa b.party, b.item (com variação) e b.otherItem.
    const parties = new DrizzlePartiesRepository(database);
    const catalog = new DrizzleCatalogRepository(database);
    expect(await parties.isReferenced(scopeB, b.party)).toBe(true);
    expect(await catalog.isReferenced(scopeB, b.item)).toBe(true);
    expect(await catalog.isReferenced(scopeB, b.otherItem)).toBe(true);
    // A empresa A não enxerga a referência da B (RLS de cada tabela).
    expect(await parties.isReferenced(scopeA, b.party)).toBe(false);
    const columns = await admin.query<{ table_name: string; column_name: string }>(`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND ((table_name = 'sales_contracts' AND column_name = 'party_id') OR (table_name = 'sales_contract_items' AND column_name = 'item_id'))
       ORDER BY table_name`);
    expect(columns.rows).toEqual([
      { table_name: 'sales_contract_items', column_name: 'item_id' },
      { table_name: 'sales_contracts', column_name: 'party_id' },
    ]);
  });

  it('o preço de origem da linha volta do banco, a edição o mantém, e a volta da migração recusa enquanto houver algum', async () => {
    const { items: [first, second], ...rest } = input(a);
    const created = await inA((tx) => repository.create(tx, scopeA, { ...rest, number: 90, items: [{ ...first!, originUnitCents: 25_001 }, second!] }, actor));
    expect((await repository.get(scopeA, created.id))!.items.map((item) => item.originUnitCents)).toEqual([25_001, undefined]);
    const { after } = await inA((tx) => repository.update(tx, scopeA, created.id, { items: created.items.slice(0, 1) }, actor));
    expect(after.items.map((item) => item.originUnitCents)).toEqual([25_001]);

    const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261229000920_seg_preco_de_origem_do_contrato.sql', import.meta.url), 'utf8');
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT cheio');
      await expect(admin.query(down)).rejects.toThrow('DZ23_SEG_PRECO_ORIGEM_DOWN_DATA');
      await admin.query('ROLLBACK TO SAVEPOINT cheio');
      await admin.query('UPDATE public.sales_contract_items SET origin_unit_price = NULL WHERE origin_unit_price IS NOT NULL');
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      await admin.query(down);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
