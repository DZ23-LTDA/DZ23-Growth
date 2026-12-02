import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { SearchType } from '../api/src/search/search-text.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/*
 * F2-I1 no Postgres real (banco descartável dz23_f2_i1), com o papel da aplicação (dz23_app) e RLS:
 *   - "joao" acha o cliente em `parties` (sem acento, minúsculo); CNPJ com ou sem máscara acha;
 *   - fornecedor sai de `parties` pelo papel; produto do catálogo; orçamento, contrato e oportunidade
 *     das tabelas novas — com título "Orçamento nº 12 · João da Silva";
 *   - vendedor ("só os seus" em vendas) não acha orçamento nem oportunidade de colega;
 *   - quem só vê clientes não acha a pessoa pelo CPF (a máscara não vira oráculo);
 *   - LGPD: pessoa anonimizada não aparece pelo nome antigo, nem ela nem o orçamento dela (mesmo com
 *     o texto de busca do orçamento ainda antigo); aparece só como "Titular anonimizado";
 *   - risco 2: a empresa B nunca recebe resultado da A, em nenhum tipo novo.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();

const users = {
  dono: `u-dono-${run}`,
  vendedor: `u-vendedor-${run}`,
  colega: `u-colega-${run}`,
  consulta: `u-consulta-${run}`,
  donoB: `u-dono-b-${run}`,
};

function accessFor(key: PresetProfileKey, grants?: AccessGrant[]): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`,
    profileName: preset.name,
    isOwner: preset.isOwner,
    grants: grants ?? preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const access: SearchAccessPort = {
  async effectiveFor({ companyId, userId }) {
    const table: Record<string, EffectiveAccess> = {
      [`${companyA}/${users.dono}`]: accessFor('dono'),
      [`${companyA}/${users.vendedor}`]: accessFor('vendedor'),
      [`${companyA}/${users.consulta}`]: accessFor('somente_leitura', [{ resource: 'customers', actions: ['view'], ownOnly: false }]),
      [`${companyB}/${users.donoB}`]: accessFor('dono'),
    };
    return table[`${companyId}/${userId}`] ?? null;
  },
};

const ids = (results: Array<{ id: string }>) => results.map((result) => result.id).sort();

describeWithDatabase('busca no domínio novo, no banco real com RLS (F2-I1)', () => {
  let admin: Pool;
  let database: DatabaseService;
  let search: SearchService;
  const id: Record<string, string> = {};

  const searchAs = (companyId: string, actorId: string, query: string, types?: SearchType[]) => search.search({
    tenantId, companyId, actorId, query, businessUnitIds: [], ...(types ? { types } : {}),
  });

  async function party(companyId: string, key: string, values: { name: string; roles?: string[]; kind?: string; doc?: [string, string]; ownerId?: string; demo?: boolean; email?: string }) {
    id[key] = randomUUID();
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, is_demo, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, $11, $10, $10)`,
      [id[key], tenantId, companyId, values.kind ?? (values.doc?.[0] === 'cpf' ? 'pf' : 'pj'), values.roles ?? ['customer'], values.name,
        values.doc?.[0] ?? null, values.doc?.[1] ?? null, values.email ?? null, values.ownerId ?? users.dono, values.demo ?? false],
    );
  }

  async function item(companyId: string, key: string, name: string, type = 'produto', demo = false) {
    id[key] = randomUUID();
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, is_demo)
       VALUES ($1, $2, $3, $4, $5, $6, 10.00, $7, $8)`,
      [id[key], tenantId, companyId, type, name, `SKU-I1-${key}-${run}`, users.dono, demo],
    );
  }

  async function quote(companyId: string, key: string, number: number, partyKey: string, itemKey: string, ownerId: string, kind = 'orcamento', status = 'rascunho') {
    id[key] = randomUUID();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-02', 10.00, 10.00, $8, $8, $8)`,
        [id[key], tenantId, companyId, kind, number, status, id[partyKey], ownerId],
      );
      await client.query(
        `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, 1, $4, 'Item', 1, 10.00, 10.00)`,
        [tenantId, companyId, id[key], id[itemKey]],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function contract(companyId: string, key: string, number: number, partyKey: string) {
    id[key] = randomUUID();
    await admin.query(
      `INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, discount_amount, start_date, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 0, '2026-12-02', $6, $6, $6)`,
      [id[key], tenantId, companyId, number, id[partyKey], users.dono],
    );
  }

  async function opportunity(companyId: string, key: string, title: string, partyKey: string, ownerId: string, stage: { pipeline: string; stage: string }) {
    id[key] = randomUUID();
    await admin.query(
      `INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, title, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $8)`,
      [id[key], tenantId, companyId, stage.pipeline, stage.stage, id[partyKey], title, ownerId],
    );
  }

  async function pipeline(companyId: string) {
    const pipelineId = randomUUID();
    const stageId = randomUUID();
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Funil I1')`, [pipelineId, tenantId, companyId]);
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3, $4, 'Novo', 'aberta')`, [stageId, tenantId, companyId, pipelineId]);
    return { pipeline: pipelineId, stage: stageId };
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: migrationUrl, max: 2 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    search = new SearchService({ repository: new PostgresSearchRepository(database), access, phase: 'F2' });

    await admin.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `i1-${run}`, 'Inquilino I1', 'active']);
    await admin.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $3, $4, 'Empresa A I1', 'active'), ($2, $3, $5, 'Empresa B I1', 'active')`,
      [companyA, companyB, tenantId, `i1-a-${run}`, `i1-b-${run}`],
    );

    // Empresa A
    await party(companyA, 'joao', { name: 'João da Silva', doc: ['cpf', '52998224725'], email: 'joao.silva@exemplo.com' });
    await party(companyA, 'padaria', { name: 'Padaria Pão Quente', doc: ['cnpj', '12345678000190'] });
    await party(companyA, 'fornecedor', { name: 'Distribuidora João Atacado', roles: ['supplier'], doc: ['cnpj', '11222333000181'] });
    await party(companyA, 'transportadora', { name: 'Transportes João Rápido', roles: ['carrier'] });
    await party(companyA, 'demo', { name: 'Cliente Exemplo Joana', demo: true });
    await party(companyA, 'apagado', { name: 'João Apagado' });
    await admin.query('UPDATE public.parties SET deleted_at = now() WHERE id = $1', [id.apagado]);
    await party(companyA, 'titular', { name: 'Joaquim Segredo Pessoal', email: 'joaquim@exemplo.com' });
    await item(companyA, 'parafuso', 'Parafuso do João');
    await item(companyA, 'consultoria', 'Consultoria João', 'servico', true);
    await quote(companyA, 'orcamentoProprio', 12, 'joao', 'parafuso', users.vendedor);
    await quote(companyA, 'orcamentoColega', 13, 'joao', 'parafuso', users.colega);
    await quote(companyA, 'venda', 4, 'padaria', 'parafuso', users.dono, 'venda', 'confirmada');
    await quote(companyA, 'orcamentoTitular', 21, 'titular', 'parafuso', users.dono);
    await contract(companyA, 'contrato', 3, 'joao');
    const stageA = await pipeline(companyA);
    await opportunity(companyA, 'opProprio', 'Reforma da loja do João', 'joao', users.vendedor, stageA);
    await opportunity(companyA, 'opColega', 'Reforma do galpão do João', 'joao', users.colega, stageA);
    // Titular anonimizado (H3): nome trocado e dados apagados. O orçamento 21 fica com o texto de busca
    // antigo (o pior caso: nenhuma regravação depois da anonimização).
    await admin.query(
      `UPDATE public.parties SET name = 'Titular anonimizado PROT-I1', email = NULL, anonymized_at = now() WHERE id = $1`,
      [id.titular],
    );

    // Empresa B: os mesmos termos; nada disto pode aparecer para a A.
    await party(companyB, 'joaoB', { name: 'João da Silva B', doc: ['cnpj', '12345678000190'], ownerId: users.donoB });
    await party(companyB, 'fornecedorB', { name: 'Distribuidora João segredo B', roles: ['supplier'], ownerId: users.donoB });
    await item(companyB, 'itemB', 'Parafuso do João segredo B');
    await quote(companyB, 'orcamentoB', 12, 'joaoB', 'itemB', users.donoB);
    await contract(companyB, 'contratoB', 3, 'joaoB');
    await opportunity(companyB, 'opB', 'Reforma João segredo B', 'joaoB', users.donoB, await pipeline(companyB));
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin?.end();
  });

  it('"joao" acha o cliente em parties (sem acento, minúsculo); apagado e fornecedor não entram como cliente', async () => {
    const results = (await searchAs(companyA, users.dono, 'joao', ['customer'])).results;
    expect(ids(results)).toEqual([id.joao].sort());
    expect(results[0]).toMatchObject({ type: 'customer', title: 'João da Silva', subtitle: 'joao.silva@exemplo.com', href: `/dashboard/contatos?registro=${id.joao}` });
    expect(ids((await searchAs(companyA, users.dono, 'JOÃO DA', ['customer'])).results)).toEqual([id.joao]);
  });

  it('CNPJ com ou sem máscara acha o cliente; o subtítulo mostra o CNPJ formatado', async () => {
    for (const query of ['12.345.678/0001-90', '12345678000190', '345678']) {
      const found = (await searchAs(companyA, users.dono, query, ['customer'])).results;
      expect(ids(found), query).toEqual([id.padaria]);
    }
    expect((await searchAs(companyA, users.dono, 'padaria', ['customer'])).results[0]).toMatchObject({ subtitle: '12.345.678/0001-90' });
  });

  it('fornecedor pelos papéis fornecedor e transportadora, com a tela de fornecedores', async () => {
    const results = (await searchAs(companyA, users.dono, 'joao', ['supplier'])).results;
    expect(ids(results)).toEqual([id.fornecedor, id.transportadora].sort());
    expect(results.find((result) => result.id === id.fornecedor)).toMatchObject({ href: `/dashboard/fornecedores?registro=${id.fornecedor}` });
  });

  it('produto do catálogo; demonstração vem com isDemo', async () => {
    const results = (await searchAs(companyA, users.dono, 'joao', ['product'])).results;
    expect(ids(results)).toEqual([id.parafuso, id.consultoria].sort());
    expect(results.find((result) => result.id === id.consultoria)).toMatchObject({ isDemo: true, subtitle: expect.stringContaining('Serviço') });
    expect(results.find((result) => result.id === id.parafuso)).not.toHaveProperty('isDemo');
    expect(ids((await searchAs(companyA, users.dono, 'exemplo joana', ['customer'])).results)).toEqual([id.demo]);
  });

  it('orçamento: "Orçamento nº 12 · João da Silva", achado pelo número e pelo cliente; contrato e oportunidade também', async () => {
    const byNumber = (await searchAs(companyA, users.dono, 'orçamento 12', ['sale'])).results;
    expect(byNumber).toEqual([expect.objectContaining({
      id: id.orcamentoProprio, type: 'sale', title: 'Orçamento nº 12 · João da Silva', href: `/dashboard/vendas?documento=${id.orcamentoProprio}`,
    })]);
    expect(ids((await searchAs(companyA, users.dono, 'joao da silva', ['sale'])).results)).toEqual([id.orcamentoProprio, id.orcamentoColega].sort());
    expect((await searchAs(companyA, users.dono, 'padaria', ['sale'])).results[0]).toMatchObject({ title: 'Venda nº 4 · Padaria Pão Quente' });
    expect((await searchAs(companyA, users.dono, 'joao', ['contract'])).results).toEqual([expect.objectContaining({
      id: id.contrato, title: 'Contrato nº 3 · João da Silva', href: `/dashboard/vendas?contrato=${id.contrato}`,
    })]);
    expect(ids((await searchAs(companyA, users.dono, 'reforma', ['opportunity'])).results)).toEqual([id.opProprio, id.opColega].sort());
  });

  it('vendedor ("só os seus" em vendas) não acha orçamento nem oportunidade de colega', async () => {
    const results = (await searchAs(companyA, users.vendedor, 'joao')).results;
    expect(ids(results.filter((result) => result.type === 'sale'))).toEqual([id.orcamentoProprio]);
    expect(ids(results.filter((result) => result.type === 'opportunity'))).toEqual([id.opProprio]);
    expect(results.filter((result) => result.type === 'supplier')).toEqual([]);
    // Cliente ele vê todos (vendedor não tem "só os seus" em clientes).
    expect(ids(results.filter((result) => result.type === 'customer'))).toEqual([id.joao]);
  });

  it('CPF: quem edita acha pelo CPF; quem só vê clientes não acha pelo CPF, mas acha pelo nome (subtítulo mascarado)', async () => {
    expect(ids((await searchAs(companyA, users.dono, '529.982.247-25', ['customer'])).results)).toEqual([id.joao]);
    expect(ids((await searchAs(companyA, users.dono, '52998224725', ['customer'])).results)).toEqual([id.joao]);
    expect((await searchAs(companyA, users.consulta, '529.982.247-25', ['customer'])).results).toEqual([]);
    expect((await searchAs(companyA, users.consulta, '52998224725', ['customer'])).results).toEqual([]);
    const byName = (await searchAs(companyA, users.consulta, 'joao da silva', ['customer'])).results;
    expect(ids(byName)).toEqual([id.joao]);
    expect(JSON.stringify(byName)).not.toContain('529.982.247-25');
  });

  it('LGPD: pessoa anonimizada e o orçamento dela não aparecem pelo nome antigo; só como titular anonimizado', async () => {
    for (const query of ['joaquim', 'segredo pessoal', 'joaquim@exemplo.com']) {
      const found = (await searchAs(companyA, users.dono, query)).results;
      expect(found, query).toEqual([]);
    }
    const byNumber = (await searchAs(companyA, users.dono, 'orçamento 21', ['sale'])).results;
    expect(byNumber).toEqual([expect.objectContaining({ id: id.orcamentoTitular, title: 'Orçamento nº 21 · Titular anonimizado PROT-I1' })]);
    expect(JSON.stringify(byNumber)).not.toMatch(/joaquim/iu);
    expect(ids((await searchAs(companyA, users.dono, 'titular anonimizado', ['customer'])).results)).toEqual([id.titular]);
  });

  it('risco 2: a empresa B nunca recebe resultado da A (e vice-versa), em nenhum tipo novo', async () => {
    const idsA = Object.entries(id).filter(([key]) => !key.endsWith('B')).map(([, value]) => value);
    const idsB = [id.joaoB, id.fornecedorB, id.itemB, id.orcamentoB, id.contratoB, id.opB];
    for (const query of ['joao', 'segredo', '12345678000190', 'orçamento 12', 'contrato 3', 'reforma', 'parafuso']) {
      const fromA = (await searchAs(companyA, users.dono, query)).results.map((result) => result.id);
      for (const other of idsB) expect(fromA, `${query} -> ${other}`).not.toContain(other);
      const fromB = (await searchAs(companyB, users.donoB, query)).results.map((result) => result.id);
      for (const other of idsA) expect(fromB, `${query} (B) -> ${other}`).not.toContain(other);
    }
    expect(ids((await searchAs(companyB, users.donoB, 'segredo')).results)).toEqual([id.fornecedorB, id.itemB, id.opB].sort());
    // Usuário da A sem acesso conhecido na B: nada.
    expect(await searchAs(companyB, users.dono, 'joao')).toMatchObject({ results: [] });
  });
});
