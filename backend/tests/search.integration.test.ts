import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';
import { validEnv } from './helpers/env.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PoolClient } from 'pg';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { SearchType } from '../api/src/search/search-text.js';
import type { AccessScopes, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/*
 * F1-G1 no Postgres real (banco descartável dz23_f1_g1), com o papel da aplicação (dz23_app) e RLS:
 *   - "joao" acha "João da Silva" (unaccent + lower na coluna search_text, preenchida por gatilho);
 *   - CNPJ e telefone com ou sem máscara acham o registro;
 *   - busca respeita escopo: vendedor não recebe oportunidade de colega nem lançamento; financeiro
 *     restrito a um centro de custo não recebe título de outro centro nem sem centro (F3-C4: o título é do
 *     razão, `fin_documents`, com a regra da API de títulos; o registro antigo do financeiro nunca volta);
 *   - risco 2: a busca do dono da empresa A nunca devolve registro da B (registros, notas e conversas),
 *     nem pedindo explicitamente cada tipo;
 *   - o app não envenena search_text (o gatilho recalcula em todo UPDATE);
 *   - carga de 50 mil registros e 50 buscas: p95 < 300 ms (medição gravada em SEARCH_P95_EVIDENCE_FILE).
 * A porta de acesso aqui é falsa (perfis prontos da C1); a real é da C3.
 * F2-I1: cliente, produto e venda passaram ao domínio novo (parties, catalog_items, sales_documents):
 * as mesmas asserções, com os dados gravados nas tabelas novas (os casos próprios da F2 estão em
 * search-f2.integration.test.ts); o gatilho do search_text de workspace_records segue provado numa tarefa.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const companyLoad = randomUUID();
const LOAD_RECORDS = 50_000;
const ALL_SCOPES: AccessScopes = { bankAccountIds: 'all', costCenterIds: 'all' };

const users = {
  dono: `u-dono-${run}`,
  vendedor: `u-vendedor-${run}`,
  colega: `u-colega-${run}`,
  // F3-C4: perfil financeiro restrito ao centro de custo "cc1" (a conta não esconde título na B5).
  financeiroBa1: `u-financeiro-ba1-${run}`,
  donoB: `u-dono-b-${run}`,
};

function accessFor(key: PresetProfileKey, scopes: AccessScopes = ALL_SCOPES): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`,
    profileName: preset.name,
    isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes,
  };
}

/** F3-C4: centros de custo da empresa A (criados no `beforeAll`). */
const centers: Record<string, string> = {};

/** Porta falsa: acesso por (empresa, usuário); fora da tabela, null (falha fechada). */
const access: SearchAccessPort = {
  async effectiveFor({ companyId, userId }) {
    const table: Record<string, EffectiveAccess> = {
      [`${companyA}/${users.dono}`]: accessFor('dono'),
      [`${companyA}/${users.vendedor}`]: accessFor('vendedor'),
      [`${companyA}/${users.financeiroBa1}`]: accessFor('financeiro', { bankAccountIds: ['ba1'], costCenterIds: [centers.cc1 ?? 'sem-centro'] }),
      [`${companyB}/${users.donoB}`]: accessFor('dono'),
      [`${companyLoad}/${users.dono}`]: accessFor('dono'),
    };
    return table[`${companyId}/${userId}`] ?? null;
  },
};

const ids = (results: Array<{ id: string }>) => results.map((result) => result.id).sort();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

describeWithDatabase('busca no banco real com RLS e permissão (F1-G1)', () => {
  let fixtures: Pool;
  let database: DatabaseService;
  let search: SearchService;
  const recordIds: Record<string, string> = {};
  const contactA = randomUUID();

  const searchAs = (companyId: string, actorId: string, query: string, types?: SearchType[]) => search.search({
    tenantId, companyId, actorId, query, businessUnitIds: [], ...(types ? { types } : {}),
  });

  async function withScope<T>(companyId: string, handler: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await fixtures.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await handler(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function record(companyId: string, key: string, resource: string, data: Record<string, unknown>, createdBy: string = users.dono) {
    const id = randomUUID();
    recordIds[key] = id;
    await fixtures.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)`,
      [id, tenantId, companyId, resource, JSON.stringify(data), createdBy],
    );
    return id;
  }

  /** F3-C4: título a receber no razão (como o dono), com o rateio nos centros pedidos (vazio = sem centro). */
  async function title(companyId: string, key: string, description: string, costCenterIds: string[]) {
    const scope = { tenantId, companyId };
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const category = defaultCategoryId(scope, 'servicos');
    const view = await database.withTenantScope(scope, (tx) => ledger.createDocument(tx, { actorId: users.dono, access: 'system', via: 'api' }, scope, {
      direction: 'receber', description, competenceDate: '2026-11-01', origin: 'manual', ownerId: users.dono,
      allocations: costCenterIds.length === 0 ? [{ categoryId: category, amountCents: 10_000 }] : costCenterIds.map((center) => ({ categoryId: category, costCenterId: center, amountCents: 10_000 })),
      installments: [{ dueDate: '2026-11-10', amountCents: 10_000 * Math.max(1, costCenterIds.length) }],
      idempotencyKey: `g1-${key}-${run}`,
    }));
    recordIds[key] = view.document.id;
  }

  /** F2-I1: pessoa (cliente) no domínio novo. */
  async function party(companyId: string, key: string, values: { name: string; email?: string; phone?: string; cnpj?: string; demo?: boolean; ownerId?: string }) {
    const id = randomUUID();
    recordIds[key] = id;
    await fixtures.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, email, phone, document_kind, document_value, owner_id, is_demo, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, $5, $6, CASE WHEN $7::text IS NULL THEN NULL ELSE 'cnpj' END, $7, $8, $9, $8, $8)`,
      [id, tenantId, companyId, values.name, values.email ?? null, values.phone ?? null, values.cnpj ?? null, values.ownerId ?? users.dono, values.demo ?? false],
    );
    return id;
  }

  /** F2-I1: item do catálogo. */
  async function catalogItem(companyId: string, key: string, name: string, sku: string) {
    const id = randomUUID();
    recordIds[key] = id;
    await fixtures.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', $4, $5, 10.00, $6)`,
      [id, tenantId, companyId, name, `${sku}-${run}`, users.dono],
    );
    return id;
  }

  /** F2-I1: orçamento com uma linha, do dono indicado (o vendedor "só os seus" vê só os dele). */
  let quoteNumber = 0;
  async function quote(companyId: string, key: string, partyKey: string, itemKey: string, ownerId: string) {
    const id = randomUUID();
    recordIds[key] = id;
    quoteNumber += 1;
    await withScope(companyId, async (client) => {
      await client.query(
        `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'orcamento', $4, 'rascunho', $5, '2026-12-02', 10.00, 10.00, $6, $6, $6)`,
        [id, tenantId, companyId, quoteNumber, recordIds[partyKey], ownerId],
      );
      await client.query(
        `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, 1, $4, 'Item', 1, 10.00, 10.00)`,
        [tenantId, companyId, id, recordIds[itemKey]],
      );
    });
    return id;
  }

  async function seedInbox(companyId: string, contactId: string, name: string, phone: string, key: string) {
    await withScope(companyId, async (client) => {
      const queue = await client.query<{ id: string }>(
        'INSERT INTO public.inbox_queues (tenant_id, company_id, name) VALUES ($1, $2, $3) RETURNING id',
        [tenantId, companyId, `Fila ${run}`],
      );
      await client.query(
        `INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone)
         VALUES ($1, $2, $3, 'meta_whatsapp', $4, $5, $6)`,
        [contactId, tenantId, companyId, `ext-${key}-${run}`, name, phone],
      );
      const conversation = await client.query<{ id: string }>(
        `INSERT INTO public.inbox_conversations (tenant_id, company_id, contact_id, queue_id, channel, customer_name)
         VALUES ($1, $2, $3, $4, 'meta_whatsapp', $5) RETURNING id`,
        [tenantId, companyId, contactId, queue.rows[0]!.id, name],
      );
      recordIds[key] = conversation.rows[0]!.id;
    });
  }

  async function seedFiscal(companyId: string, key: string, numero: string, chave: string) {
    const id = randomUUID();
    recordIds[key] = id;
    // F4-L1: nota do caminho antigo (de antes do corte): o banco recusa inserir por ele; o migrador grava com só o gatilho do
    // corte desligado na transação.
    const client = await fixtures.connect();
    try {
      await asPreCutLegacy(client, () => client.query(
      `INSERT INTO public.fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash,
         issue_request_hash, provider_status, provider_http_status, provider_response, created_by, created_at, updated_at)
       VALUES ($1, $2::uuid, $3::uuid, 'nfe', $4, $5, $6, 'autorizado', 200, $7::jsonb, $8, now(), now())`,
      [id, tenantId, companyId, `REF${key.replace(/\W/gu, '')}${run}`, hash(`${id}-k`), hash(`${id}-r`),
        JSON.stringify({ numero, chave_nfe: chave, status: 'autorizado' }), users.dono],
      ));
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 2 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    search = new SearchService({ repository: new PostgresSearchRepository(database), access });

    await fixtures.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `g1-${run}`, 'Inquilino G1', 'active']);
    await fixtures.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES
         ($1, $4, $5, 'Empresa A G1', 'active'), ($2, $4, $6, 'Empresa B G1', 'active'), ($3, $4, $7, 'Empresa Carga G1', 'active')`,
      [companyA, companyB, companyLoad, tenantId, `g1-a-${run}`, `g1-b-${run}`, `g1-c-${run}`],
    );

    // Empresa A
    await party(companyA, 'joao', { name: 'João da Silva', email: 'joao.silva@exemplo.com', phone: '(11) 97777-1234' });
    await party(companyA, 'cnpj', { name: 'Padaria Pão Quente', cnpj: '12345678000190' });
    await party(companyA, 'demo', { name: 'Cliente Exemplo Joana', demo: true });
    await catalogItem(companyA, 'produto', 'Parafuso sextavado', 'PAR-JOAO-01');
    await record(companyA, 'tarefa', 'tasks', { title: 'Parafusar a prateleira' });
    await quote(companyA, 'dealProprio', 'joao', 'produto', users.vendedor);
    await quote(companyA, 'dealColega', 'joao', 'produto', users.colega);
    // F3-C4: títulos do razão (centro cc1, centro cc2, sem centro); o registro antigo do financeiro nunca volta.
    for (const companyId of [companyA, companyB]) await database.withTenantScope({ tenantId, companyId }, (tx) => provisionFinanceDefaults(tx, { tenantId, companyId }));
    const setup = new DrizzleFinanceSetupRepository();
    for (const name of ['cc1', 'cc2']) {
      centers[name] = (await database.withTenantScope({ tenantId, companyId: companyA }, (tx) => setup.saveCostCenter(tx, { tenantId, companyId: companyA }, { name: `Centro ${name} ${run}` }, users.dono))).id;
    }
    await title(companyA, 'finBa1', 'Recebimento João cc1', [centers.cc1!]);
    await title(companyA, 'finBa2', 'Recebimento João cc2', [centers.cc2!]);
    await title(companyA, 'finSemConta', 'Recebimento João sem centro', []);
    await record(companyA, 'finJson', 'finance', { description: 'Recebimento João do JSON antigo', direction: 'receber', bankAccountId: 'ba1' });
    await party(companyA, 'apagado', { name: 'João Apagado' });
    await fixtures.query('UPDATE public.parties SET deleted_at = now() WHERE id = $1', [recordIds.apagado]);
    await seedInbox(companyA, contactA, 'João do WhatsApp', '+55 11 98888-7777', 'conversaA');
    await seedFiscal(companyA, 'notaA', '1001', '35261112345678000190550010000010011000010010');

    // Empresa B: os mesmos termos; nada disto pode aparecer para a A.
    await party(companyB, 'joaoB', { name: 'João da Silva B', cnpj: '12345678000190', email: 'segredo-b@exemplo.com', ownerId: users.donoB });
    await catalogItem(companyB, 'produtoB', 'Item segredo B', 'ITEM-B');
    await quote(companyB, 'dealB', 'joaoB', 'produtoB', users.donoB);
    await title(companyB, 'finB', 'Recebimento João segredo B', []);
    await seedInbox(companyB, randomUUID(), 'João segredo B', '+55 11 98888-7777', 'conversaB');
    await seedFiscal(companyB, 'notaB', '1001', '35261112345678000190550010000010011000010099');
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    await fixtures?.end();
  });

  it('"joao" acha "João da Silva" (sem acento, minúsculo); apagado não aparece', async () => {
    const results = (await searchAs(companyA, users.dono, 'joao', ['customer'])).results;
    expect(ids(results)).toEqual([recordIds.joao]);
    expect(results.map((result) => result.id)).not.toContain(recordIds.apagado);
    expect(results.find((result) => result.id === recordIds.joao)).toMatchObject({
      type: 'customer', title: 'João da Silva', href: `/dashboard/contatos?registro=${recordIds.joao}`,
    });
    // Com acento e maiúscula também.
    expect((await searchAs(companyA, users.dono, 'JOÃO DA', ['customer'])).results.map((result) => result.id)).toContain(recordIds.joao);
  });

  it('CNPJ com ou sem máscara acha o cliente; telefone com ou sem máscara também', async () => {
    for (const query of ['12.345.678/0001-90', '12345678000190', '345678']) {
      const found = (await searchAs(companyA, users.dono, query, ['customer'])).results.map((result) => result.id);
      expect(found, query).toEqual([recordIds.cnpj]);
    }
    for (const query of ['(11) 97777-1234', '11977771234', '97777-1234']) {
      const found = (await searchAs(companyA, users.dono, query, ['customer'])).results.map((result) => result.id);
      expect(found, query).toEqual([recordIds.joao]);
    }
  });

  it('demonstração vem com isDemo: true', async () => {
    const results = (await searchAs(companyA, users.dono, 'joana', ['customer'])).results;
    expect(results).toEqual([expect.objectContaining({ id: recordIds.demo, isDemo: true })]);
  });

  it('nota fiscal pelo número ou chave; conversa pelo nome ou telefone (com ou sem máscara)', async () => {
    expect(ids((await searchAs(companyA, users.dono, '1001', ['fiscal_document'])).results)).toEqual([recordIds.notaA]);
    expect(ids((await searchAs(companyA, users.dono, '0010011000010010', ['fiscal_document'])).results)).toEqual([recordIds.notaA]);
    expect(ids((await searchAs(companyA, users.dono, 'joao do whats', ['conversation'])).results)).toEqual([recordIds.conversaA]);
    expect(ids((await searchAs(companyA, users.dono, '11 98888-7777', ['conversation'])).results)).toEqual([recordIds.conversaA]);
    expect(ids((await searchAs(companyA, users.dono, '5511988887777', ['conversation'])).results)).toEqual([recordIds.conversaA]);
  });

  it('busca respeita escopo: vendedor recebe só a própria oportunidade e nenhum lançamento', async () => {
    const results = (await searchAs(companyA, users.vendedor, 'joao')).results;
    expect(ids(results.filter((result) => result.type === 'sale'))).toEqual([recordIds.dealProprio]);
    expect(results.filter((result) => result.type === 'finance')).toEqual([]);
    expect(results.filter((result) => result.type === 'fiscal_document')).toEqual([]);
    // Pedindo só finance: nada (e nenhum total que entregue a existência).
    expect(await searchAs(companyA, users.vendedor, 'joao', ['finance'])).toMatchObject({ results: [] });
  });

  it('busca respeita escopo: financeiro restrito ao centro cc1 não recebe título de outro centro nem sem centro (F3-C4)', async () => {
    const results = (await searchAs(companyA, users.financeiroBa1, 'recebimento', ['finance'])).results;
    expect(ids(results)).toEqual([recordIds.finBa1]);
    // O dono acha os três títulos do razão e nunca o registro antigo do JSON.
    const owner = (await searchAs(companyA, users.dono, 'recebimento', ['finance'])).results;
    expect(ids(owner)).toEqual(ids([{ id: recordIds.finBa1! }, { id: recordIds.finBa2! }, { id: recordIds.finSemConta! }]));
    expect(owner.map((result) => result.id)).not.toContain(recordIds.finJson);
  });

  it('risco 2: a busca do dono da A nunca devolve registro da B, em nenhum tipo', async () => {
    const idsB = [recordIds.joaoB, recordIds.produtoB, recordIds.dealB, recordIds.finB, recordIds.conversaB, recordIds.notaB];
    for (const query of ['joao', 'segredo', '12345678000190', '1001', '98888-7777', 'recebimento']) {
      const found = (await searchAs(companyA, users.dono, query)).results.map((result) => result.id);
      for (const id of idsB) expect(found, `${query} -> ${id}`).not.toContain(id);
    }
    expect((await searchAs(companyA, users.dono, 'segredo')).results).toEqual([]);
    // E a B vê os dela (prova de que os dados existem e a busca funciona lá).
    // (F2-I1: o orçamento da B é achado pelo nome da pessoa dele.)
    const fromB = ids((await searchAs(companyB, users.donoB, 'joao')).results);
    expect(fromB).toEqual(ids([{ id: recordIds.joaoB! }, { id: recordIds.dealB! }, { id: recordIds.finB! }, { id: recordIds.conversaB! }]));
  });

  it('usuário sem acesso conhecido na empresa (porta devolve null) não recebe nada', async () => {
    expect(await searchAs(companyB, users.dono, 'joao')).toMatchObject({ results: [] });
  });

  it('gatilho: search_text acompanha a edição e o app não consegue gravá-lo à mão', async () => {
    const app = new Pool({ connectionString: appUrl, max: 1 });
    try {
      const client = await app.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
        await client.query('UPDATE public.workspace_records SET search_text = $1 WHERE id = $2', ['envenenado segredo-b', recordIds.tarefa]);
        const poisoned = await client.query<{ search_text: string }>('SELECT search_text FROM public.workspace_records WHERE id = $1', [recordIds.tarefa]);
        expect(poisoned.rows[0]!.search_text).not.toContain('envenenado');
        await client.query(`UPDATE public.workspace_records SET data = data || '{"title":"Arruela Ímpar"}'::jsonb WHERE id = $1`, [recordIds.tarefa]);
        const edited = await client.query<{ search_text: string }>('SELECT search_text FROM public.workspace_records WHERE id = $1', [recordIds.tarefa]);
        expect(edited.rows[0]!.search_text).toContain('arruela impar');
        expect(edited.rows[0]!.search_text).not.toContain('parafusar');
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    } finally {
      await app.end();
    }
    expect(ids((await searchAs(companyA, users.dono, 'arruela', ['task'])).results)).toEqual([recordIds.tarefa]);
  });

  it('telefone novo do contato chega à busca da conversa', async () => {
    await withScope(companyA, (client) => client.query('UPDATE public.inbox_contacts SET phone = $1 WHERE id = $2', ['+55 21 3333-4444', contactA]));
    expect(ids((await searchAs(companyA, users.dono, '2133334444', ['conversation'])).results)).toEqual([recordIds.conversaA]);
    expect((await searchAs(companyA, users.dono, '5511988887777', ['conversation'])).results).toEqual([]);
  });

  it(`carga de ${LOAD_RECORDS} registros e 50 buscas: p95 < 300 ms`, async () => {
    await fixtures.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by)
       SELECT gen_random_uuid(), $1, $2,
              (ARRAY['contacts','products','deals','finance','purchases','contracts','documents','tasks'])[1 + i % 8],
              jsonb_build_object(
                'name', 'Registro Carga ' || i || ' ' || (ARRAY['Silva','Souza','Oliveira','Pereira','Lima','Costa'])[1 + i % 6],
                'email', 'carga' || i || '@exemplo.com',
                'document', lpad((i * 7919 % 100000000)::text, 8, '0') || '000190',
                'description', 'Descrição de carga número ' || i,
                'direction', CASE WHEN i % 2 = 0 THEN 'receber' ELSE 'pagar' END,
                'bankAccountId', 'ba' || (i % 3)),
              $3
         FROM generate_series(1, $4::int) AS i`,
      [tenantId, companyLoad, users.dono, LOAD_RECORDS],
    );
    await fixtures.query('ANALYZE public.workspace_records');
    const total = await fixtures.query<{ total: number }>('SELECT count(*)::int AS total FROM public.workspace_records');
    expect(total.rows[0]!.total).toBeGreaterThanOrEqual(LOAD_RECORDS);

    const terms = ['silva', 'souza', 'carga 123', 'registro carga 4', 'oliveira', 'carga4999', 'numero 777', 'exemplo.com',
      '000190', 'pereira', 'lima', 'costa', 'carga 2', 'descricao', 'joao', 'xyz-nada', 'registro', 'carga 49999', '12', 'ca'];
    await searchAs(companyLoad, users.dono, 'aquecimento');
    const timings: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const started = performance.now();
      const response = await searchAs(companyLoad, users.dono, terms[index % terms.length]!);
      timings.push(performance.now() - started);
      expect(response.results.length).toBeLessThanOrEqual(5 * 10);
    }
    const sorted = [...timings].sort((left, right) => left - right);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
    const p50 = sorted[Math.ceil(sorted.length * 0.5) - 1]!;
    const measurement = {
      registrosNoBanco: total.rows[0]!.total, registrosNaEmpresa: LOAD_RECORDS, buscas: timings.length,
      p50Ms: Number(p50.toFixed(1)), p95Ms: Number(p95.toFixed(1)), maxMs: Number(sorted.at(-1)!.toFixed(1)),
      termos: terms, medidoEm: new Date().toISOString(),
    };
    const file = process.env.SEARCH_P95_EVIDENCE_FILE;
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(measurement, null, 2)}\n`);
    }
    expect(p95).toBeLessThan(300);
  }, 180_000);
});
