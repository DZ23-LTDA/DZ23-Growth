import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzlePartiesRepository, PartiesRepositoryError, buildPartySearchText } from '../api/src/parties/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PartyInput } from '../api/src/parties/index.js';

/*
 * F2-B1 no Postgres real (migração 20261202000400_f2_pessoas.sql), banco descartável dz23_f2_b1, como
 * dz23_app:
 *   - privilégio mínimo (sem DELETE em parties, sem TRUNCATE) e nenhum outro papel de execução;
 *   - empresa B não lê nem grava pessoa, endereço ou contato da A (RLS e FK composta);
 *   - dois INSERT concorrentes com o mesmo CNPJ: um falha pelo índice único parcial; no repositório,
 *     o perdedor recebe PARTY_DOCUMENT_DUPLICATE com o id do vencedor;
 *   - search_text calculado pelo banco ("João da Silva" → "joao da silva"), igual ao da memória;
 *   - gatilho de guarda (chave e criação imutáveis), exclusão lógica e isReferenced tolerante.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-b1-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const actor = 'usuario-b1';

// Sintéticos com DV válido, só para teste.
const CNPJ = '11222333000181';
const CNPJ_2 = '11444777000161';
const CPF = '52998224725';

type PgError = { code?: string; constraint?: string; message?: string };

function customer(overrides: Partial<PartyInput> = {}): PartyInput {
  return {
    kind: 'pj',
    roles: ['customer'],
    name: 'Mercado Bom Preço Ltda',
    tradeName: 'Bom Preço',
    document: { kind: 'cnpj', value: CNPJ },
    email: 'compras@bompreco.example',
    phone: '(11) 3333-4444',
    taxpayerIndicator: 'contribuinte',
    tags: ['atacado'],
    addresses: [{ kind: 'principal', postalCode: '01310-100', street: 'Av. Paulista', number: '1000', city: 'São Paulo', cityIbge: '3550308', state: 'SP' }],
    contacts: [{ name: 'Ana Compras', email: 'ana@bompreco.example', isBilling: true }],
    creditLimitCents: 1_500_050,
    paymentTermsDays: 28,
    birthDate: undefined,
    ...overrides,
  };
}

describeWithDatabase('F2-B1: pessoas no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const app2 = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let repository: DrizzlePartiesRepository;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await app2.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '10',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    repository = new DrizzlePartiesRepository(database);
    await cleanup();
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app2.end();
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    // Filhos saem pelo ON DELETE CASCADE.
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError & Record<string, unknown>> {
    try {
      await promise;
    } catch (error) {
      const cause = (error as { cause?: PgError }).cause;
      const message = [(error as Error).message, cause?.message].filter(Boolean).join(' | ');
      return { ...(cause ?? {}), ...(error as object), message } as PgError & Record<string, unknown>;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(client: Client, companyId: string, work: () => Promise<T>): Promise<T> {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      return await work();
    } finally {
      await client.query('ROLLBACK');
    }
  }

  function create(scope: typeof scopeA, input: PartyInput) {
    return database.withTenantScope(scope, (transaction) => repository.create(transaction, scope, input, actor));
  }

  it('o app roda como dz23_app, sem DELETE em parties, sem TRUNCATE, e nenhum outro papel alcança as tabelas', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query(`
      SELECT t.name,
             has_table_privilege('dz23_app', t.name, 'SELECT') AS can_select,
             has_table_privilege('dz23_app', t.name, 'INSERT') AS can_insert,
             has_table_privilege('dz23_app', t.name, 'UPDATE') AS can_update,
             has_table_privilege('dz23_app', t.name, 'DELETE') AS can_delete,
             has_table_privilege('dz23_app', t.name, 'TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
             has_table_privilege('dz23_scheduler', t.name, 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
             has_table_privilege('dz23_omnichannel_worker', t.name, 'SELECT,INSERT,UPDATE,DELETE') AS worker_any,
             has_table_privilege('public', t.name, 'SELECT,INSERT,UPDATE,DELETE') AS public_any
        FROM (VALUES ('public.parties'), ('public.party_addresses'), ('public.party_contacts')) AS t(name)
       ORDER BY t.name
    `);
    expect(rows).toEqual([
      { name: 'public.parties', can_select: true, can_insert: true, can_update: true, can_delete: false, can_destroy: false, scheduler_any: false, worker_any: false, public_any: false },
      { name: 'public.party_addresses', can_select: true, can_insert: true, can_update: true, can_delete: true, can_destroy: false, scheduler_any: false, worker_any: false, public_any: false },
      { name: 'public.party_contacts', can_select: true, can_insert: true, can_update: true, can_delete: true, can_destroy: false, scheduler_any: false, worker_any: false, public_any: false },
    ]);
  });

  it('cria e lê com endereços e contatos; valores voltam como no contrato (centavos, datas em texto)', async () => {
    const created = await create(scopeA, customer({ birthDate: '1990-05-17', retentionUntil: undefined }));
    expect(created).toMatchObject({
      kind: 'pj', roles: ['customer'], name: 'Mercado Bom Preço Ltda', tradeName: 'Bom Preço',
      document: { kind: 'cnpj', value: CNPJ }, creditLimitCents: 1_500_050, creditStatus: 'sem_consulta',
      paymentTermsDays: 28, birthDate: '1990-05-17', active: true, ownerId: actor, isDemo: false, tags: ['atacado'],
    });
    expect(created.addresses).toEqual([expect.objectContaining({ kind: 'principal', postalCode: '01310100', cityIbge: '3550308', country: 'BR' })]);
    expect(created.contacts).toEqual([expect.objectContaining({ name: 'Ana Compras', isBilling: true })]);
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
    expect(await repository.get(scopeA, created.id)).toEqual(created);
    expect(await repository.findByDocument(scopeA, { kind: 'cnpj', value: CNPJ })).toEqual(created);
    await cleanup();
  });

  it('empresa B não lê nem grava pessoa, endereço ou contato da A', async () => {
    const created = await create(scopeA, customer());
    expect(await repository.get(scopeB, created.id)).toBeNull();
    expect(await repository.findByDocument(scopeB, { kind: 'cnpj', value: CNPJ })).toBeNull();
    expect((await repository.list(scopeB, { page: 1, pageSize: 50 })).total).toBe(0);
    expect(await repository.isReferenced(scopeB, created.id)).toBe(false);

    await asApp(app, companyB, async () => {
      for (const table of ['parties', 'party_addresses', 'party_contacts']) {
        expect((await app.query(`SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`, [tenantId])).rows, table).toEqual([{ n: 0 }]);
      }
      const updated = await app.query("UPDATE public.parties SET name = 'invasor' WHERE id = $1", [created.id]);
      expect(updated.rowCount).toBe(0);
      const removed = await app.query('DELETE FROM public.party_contacts WHERE party_id = $1', [created.id]);
      expect(removed.rowCount).toBe(0);
    });

    // Gravar linha com company_id da A estando no escopo da B: o RLS recusa.
    const rlsInsert = await errorOf(asApp(app, companyB, () => app.query(
      `INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pj', ARRAY['customer'], 'Intrusa', 'x', 'x', 'x')`, [tenantId, companyA])));
    expect(rlsInsert.code).toBe('42501');

    // Endereço da B apontando para a pessoa da A: a FK composta (empresa + pessoa) recusa.
    const fkInsert = await errorOf(asApp(app, companyB, () => app.query(
      `INSERT INTO public.party_addresses (tenant_id, company_id, party_id, kind, created_by, updated_by)
       VALUES ($1, $2, $3, 'entrega', 'x', 'x')`, [tenantId, companyB, created.id])));
    expect(fkInsert.code).toBe('23503');

    // Pela API do repositório, a B também não altera nem exclui.
    expect(await errorOf(database.withTenantScope(scopeB, (transaction) => repository.update(transaction, scopeB, created.id, { name: 'invasor' }, actor))))
      .toMatchObject({ code: 'PARTY_NOT_FOUND' });
    expect(await errorOf(database.withTenantScope(scopeB, (transaction) => repository.softDelete(transaction, scopeB, created.id, actor))))
      .toMatchObject({ code: 'PARTY_NOT_FOUND' });
    expect((await repository.get(scopeA, created.id))?.name).toBe('Mercado Bom Preço Ltda');
    await cleanup();
  });

  it('dois INSERT concorrentes com o mesmo CNPJ: um falha pelo índice único parcial', async () => {
    const insert = (client: Client) => client.query(
      `INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pj', ARRAY['customer'], 'Concorrente', 'cnpj', $3, 'x', 'x', 'x')`, [tenantId, companyA, CNPJ]);
    for (const client of [app, app2]) {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
    }
    try {
      await insert(app);
      const second = errorOf(insert(app2)); // espera a trava do índice até a primeira confirmar
      await app.query('COMMIT');
      const failure = await second;
      expect(failure.code).toBe('23505');
      expect(failure.constraint).toBe('parties_document_unique_idx');
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
      await app2.query('ROLLBACK').catch(() => undefined);
    }
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM public.parties WHERE tenant_id = $1 AND document_value = $2', [tenantId, CNPJ]);
    expect(rows).toEqual([{ n: 1 }]);
    await cleanup();
  });

  it('pelo repositório, 5 criações concorrentes com o mesmo CNPJ: uma vence e as outras recebem o id dela', async () => {
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => create(scopeA, customer({ name: `Corrida ${index}` }))));
    const winners = results.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const winnerId = (winners[0] as PromiseFulfilledResult<{ id: string }>).value.id;
    for (const result of results.filter((item) => item.status === 'rejected')) {
      const reason = (result as PromiseRejectedResult).reason as unknown;
      expect(reason).toBeInstanceOf(PartiesRepositoryError);
      expect(reason).toMatchObject({ code: 'PARTY_DOCUMENT_DUPLICATE', existingId: winnerId });
    }
    // A mesma empresa com outro documento e a outra empresa com o mesmo documento passam.
    await create(scopeA, customer({ document: { kind: 'cnpj', value: CNPJ_2 } }));
    await create(scopeB, customer());
    const second = await create(scopeA, customer({ name: 'Sem documento', document: undefined }));
    const duplicateOnUpdate = await errorOf(database.withTenantScope(scopeA, (transaction) => repository.update(transaction, scopeA, second.id, { document: { kind: 'cnpj', value: CNPJ } }, actor)));
    expect(duplicateOnUpdate).toMatchObject({ code: 'PARTY_DOCUMENT_DUPLICATE', existingId: winnerId });
    await cleanup();
  });

  it('search_text: "João da Silva" vira "joao da silva", com documento com e sem máscara, igual ao da memória', async () => {
    const joao = await create(scopeA, customer({
      kind: 'pf', name: 'João da Silva', tradeName: 'Padaria São José', document: { kind: 'cpf', value: CPF },
      email: 'Joao@Exemplo.example', phone: '(11) 98765-4321', mobile: '11 9 1234-5678', taxpayerIndicator: 'nao_contribuinte',
    }));
    const alfa = await create(scopeA, customer({ name: 'Alfa Numérica', document: { kind: 'cnpj', value: '12ABC34501DE35' }, phone: undefined }));
    const { rows } = await admin.query<{ id: string; search_text: string }>('SELECT id, search_text FROM public.parties WHERE tenant_id = $1 ORDER BY name', [tenantId]);
    const joaoText = rows.find((row) => row.id === joao.id)!.search_text;
    expect(joaoText).toContain('joao da silva');
    expect(joaoText).toContain('529.982.247-25');
    expect(joaoText).toContain('52998224725');
    expect(joaoText).toContain('11912345678');
    expect(joaoText).toBe(buildPartySearchText(joao));
    expect(rows.find((row) => row.id === alfa.id)!.search_text).toBe(buildPartySearchText(alfa));

    for (const term of ['joao da silva', 'JOÃO', '529.982.247-25', '52998224725', 'joao@exemplo', '98765-4321', 'padaria sao']) {
      const found = await repository.list(scopeA, { search: term, page: 1, pageSize: 20 });
      expect(found.items.map((party) => party.id), term).toEqual([joao.id]);
    }
    expect((await repository.list(scopeA, { search: '12.abc.345/01de-35', page: 1, pageSize: 20 })).items.map((party) => party.id)).toEqual([alfa.id]);
    expect((await repository.list(scopeA, { search: '%', page: 1, pageSize: 20 })).items).toEqual([]);

    // Gravar search_text à mão não adianta: o gatilho recalcula.
    await asApp(app, companyA, async () => {
      await app.query("UPDATE public.parties SET search_text = 'forjado' WHERE id = $1", [joao.id]);
      expect((await app.query('SELECT search_text FROM public.parties WHERE id = $1', [joao.id])).rows[0].search_text).toBe(joaoText);
    });
    await cleanup();
  });

  it('lista por papel, etiqueta, ativo e página, com total', async () => {
    await create(scopeA, customer({ name: 'C Só Cliente', document: undefined, tags: ['vip'] }));
    const both = await create(scopeA, customer({ name: 'B Cliente e Fornecedor', roles: ['customer', 'supplier'], document: undefined }));
    const supplier = await create(scopeA, customer({ name: 'A Só Fornecedor', roles: ['supplier'], document: undefined, active: false, tags: ['vip'] }));
    await create(scopeA, customer({ name: 'D Transportadora', roles: ['carrier'], document: undefined }));

    const suppliers = await repository.list(scopeA, { roles: ['supplier'], page: 1, pageSize: 20 });
    expect(suppliers.items.map((party) => party.id)).toEqual([supplier.id, both.id]);
    expect(suppliers.total).toBe(2);
    expect((await repository.list(scopeA, { tag: 'vip', page: 1, pageSize: 20 })).items.map((party) => party.name)).toEqual(['A Só Fornecedor', 'C Só Cliente']);
    expect((await repository.list(scopeA, { active: false, page: 1, pageSize: 20 })).items.map((party) => party.name)).toEqual(['A Só Fornecedor']);
    const page = await repository.list(scopeA, { page: 2, pageSize: 3 });
    expect(page.items.map((party) => party.name)).toEqual(['D Transportadora']);
    expect(page.total).toBe(4);
    await cleanup();
  });

  it('update troca filhos, devolve antes e depois; o gatilho recusa mudar chave e criação e carimba updated_at', async () => {
    const created = await create(scopeA, customer());
    const { before, after } = await database.withTenantScope(scopeA, (transaction) => repository.update(transaction, scopeA, created.id, {
      roles: ['customer', 'supplier'],
      addresses: [{ kind: 'entrega', city: 'Campinas', state: 'SP' }],
      contacts: [],
      creditLimitCents: null,
      active: false,
    }, 'usuario-2'));
    expect(before).toEqual(created);
    expect(after).toMatchObject({ roles: ['customer', 'supplier'], creditLimitCents: null, active: false, ownerId: actor, createdAt: created.createdAt });
    expect(after.addresses).toEqual([expect.objectContaining({ kind: 'entrega', city: 'Campinas' })]);
    expect(after.contacts).toEqual([]);
    expect(await repository.get(scopeA, created.id)).toEqual(after);
    const { rows } = await admin.query('SELECT updated_by, created_by, updated_at > created_at AS stamped FROM public.parties WHERE id = $1', [created.id]);
    expect(rows).toEqual([{ updated_by: 'usuario-2', created_by: actor, stamped: true }]);

    for (const assignment of ["company_id = 'outra'", 'id = gen_random_uuid()', "created_by = 'outro'", "created_at = now() - interval '1 day'"]) {
      const failure = await errorOf(asApp(app, companyA, () => app.query(`UPDATE public.parties SET ${assignment} WHERE id = $1`, [created.id])));
      expect(failure.message, assignment).toContain('PARTY_ROW_KEY_IMMUTABLE');
    }
    const childFailure = await errorOf(asApp(app, companyA, async () => {
      const other = await app.query(`INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, 'pj', ARRAY['customer'], 'Outra', 'x', 'x', 'x') RETURNING id`, [tenantId, companyA]);
      await app.query('UPDATE public.party_addresses SET party_id = $1 WHERE party_id = $2', [other.rows[0].id, created.id]);
    }));
    expect(childFailure.message).toContain('PARTY_ROW_KEY_IMMUTABLE');
    await cleanup();
  });

  it('o app não apaga pessoa (só exclusão lógica); softDelete some de tudo e libera o documento', async () => {
    const created = await create(scopeA, customer());
    const denied = await errorOf(asApp(app, companyA, () => app.query('DELETE FROM public.parties WHERE id = $1', [created.id])));
    expect(denied.code).toBe('42501');

    await database.withTenantScope(scopeA, (transaction) => repository.softDelete(transaction, scopeA, created.id, 'usuario-2'));
    expect(await repository.get(scopeA, created.id)).toBeNull();
    expect(await repository.findByDocument(scopeA, { kind: 'cnpj', value: CNPJ })).toBeNull();
    expect((await repository.list(scopeA, { page: 1, pageSize: 20 })).total).toBe(0);
    const { rows } = await admin.query('SELECT deleted_at IS NOT NULL AS deleted, updated_by FROM public.parties WHERE id = $1', [created.id]);
    expect(rows).toEqual([{ deleted: true, updated_by: 'usuario-2' }]);
    const again = await create(scopeA, customer());
    expect(again.id).not.toBe(created.id);
    await cleanup();
  });

  it('aceita o id informado (cópia dos registros antigos) e recusa id repetido com PARTY_ID_CONFLICT', async () => {
    const id = randomUUID();
    const created = await create(scopeA, customer({ id, legacySource: 'workspace_records:contacts', isDemo: true }));
    expect(created).toMatchObject({ id, isDemo: true });
    const { rows } = await admin.query('SELECT legacy_source FROM public.parties WHERE id = $1', [id]);
    expect(rows).toEqual([{ legacy_source: 'workspace_records:contacts' }]);
    expect(await errorOf(create(scopeA, customer({ id, document: undefined })))).toMatchObject({ code: 'PARTY_ID_CONFLICT' });
    await cleanup();
  });

  it('isReferenced é tolerante a tabela ausente e enxerga a referência quando a tabela existe', async () => {
    const created = await create(scopeA, customer());
    expect(await repository.isReferenced(scopeA, created.id)).toBe(false);

    // Tabela de vendas de verdade (F2-C2, 20261202000700): um orçamento mínimo com uma linha, gravado
    // numa transação só (a conferência adiada exige linha que feche o total) e apagado no fim. As
    // outras fontes (crm_opportunities, de fase seguinte) continuam ausentes: a tolerância segue valendo.
    const itemId = randomUUID();
    const documentId = randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 'dono')`,
        [itemId, tenantId, companyA, `SKU-B1-${itemId}`],
      );
      await admin.query(
        `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id)
         VALUES ($1, $2, $3, 'orcamento', 1, 'rascunho', $4, '2026-12-02', 10, 10, 'dono')`,
        [documentId, tenantId, companyA, created.id],
      );
      await admin.query(
        `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, 1, $4, 'Serviço', 1, 10, 10)`,
        [tenantId, companyA, documentId, itemId],
      );
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    try {
      expect(await repository.isReferenced(scopeA, created.id)).toBe(true);
      expect(await repository.isReferenced(scopeB, created.id)).toBe(false);
    } finally {
      await admin.query('BEGIN');
      await admin.query('DELETE FROM public.sales_document_items WHERE document_id = $1', [documentId]);
      await admin.query('DELETE FROM public.sales_document_events WHERE document_id = $1', [documentId]);
      await admin.query('DELETE FROM public.sales_documents WHERE id = $1', [documentId]);
      await admin.query('DELETE FROM public.catalog_items WHERE id = $1', [itemId]);
      await admin.query('COMMIT');
    }
    await cleanup();
  });

  it('o banco recusa o que o repositório recusa: papel vazio ou desconhecido e documento fora do formato', async () => {
    for (const [values, constraint] of [
      ["ARRAY[]::text[], NULL, NULL", 'parties_roles_check'],
      ["ARRAY['admin'], NULL, NULL", 'parties_roles_check'],
      ["ARRAY['customer'], 'cnpj', '123'", 'parties_document_format_check'],
      ["ARRAY['customer'], 'cpf', '52998224725'", 'parties_document_kind_check'],
    ] as const) {
      const failure = await errorOf(asApp(app, companyA, () => app.query(
        `INSERT INTO public.parties (tenant_id, company_id, kind, roles, document_kind, document_value, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, 'pj', ${values}, 'X', 'x', 'x', 'x')`, [tenantId, companyA])));
      expect(failure.code, values).toBe('23514');
      expect(failure.constraint, values).toBe(constraint);
    }
  });
});
