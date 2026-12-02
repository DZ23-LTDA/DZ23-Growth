import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { normalizePersonDocument } from '../shared/src/person-document.js';
import { crmIdempotentId } from '../api/src/crm/crm.service.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-E3 no Postgres real — migração 20261202001800_f2_migra_registros_legados.sql, banco
 * descartável dz23_f2_e3. Registros antigos sintéticos (workspace_records) das empresas A e B de um
 * inquilino de teste; a função dz23_private.f2_sync_legacy_records roda como dz23_migrator.
 *
 * Prova: contagens batem com a origem; o mesmo id; rodar de novo não duplica nem altera nada;
 * contato com CNPJ inválido migra com aviso (documento nas observações); documento repetido migra
 * sem documento; contrato sempre rascunho; nenhuma venda, conta a receber, comissão ou cobrança
 * nasce da migração; B não recebe nada da A; dz23_app não executa a função; edição no legado depois
 * da cópia é sincronizada, mas edição feita no domínio novo é preservada.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-e3-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const creator = 'user-e3-dono';
const ACTOR = 'system:migracao-f2-e3';

/* Documentos sintéticos com dígito verificador válido (só em teste). */
function cpfFrom(base9: string): string {
  const digit = (value: string) => {
    let sum = 0;
    for (let index = 0; index < value.length; index += 1) sum += Number(value[index]) * (value.length + 1 - index);
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  const first = digit(base9);
  return `${base9}${first}${digit(`${base9}${first}`)}`;
}
function cnpjFrom(base12: string): string {
  const digit = (value: string) => {
    let sum = 0;
    let weight = 2;
    for (let index = value.length - 1; index >= 0; index -= 1) {
      sum += (value.charCodeAt(index) - 48) * weight;
      weight = weight === 9 ? 2 : weight + 1;
    }
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  const first = digit(base12);
  return `${base12}${first}${digit(`${base12}${first}`)}`;
}
const CNPJ_ALFA = cnpjFrom('12ABC34501DE');
const CNPJ_ALFA_MASK = `${CNPJ_ALFA.slice(0, 2)}.${CNPJ_ALFA.slice(2, 5)}.${CNPJ_ALFA.slice(5, 8)}/${CNPJ_ALFA.slice(8, 12)}-${CNPJ_ALFA.slice(12)}`;
const CPF_A = cpfFrom('390533447');
const CPF_B = cpfFrom('123456780');
const CNPJ_INVALIDO = '12.345.678/0001-00';

const A = {
  supplier: randomUUID(), customer: randomUUID(), invalidDoc: randomUUID(), duplicateDoc: randomUUID(), demo: randomUUID(), deleted: randomUUID(),
  shirt: randomUUID(), service: randomUUID(), kit: randomUUID(),
  dealNew: randomUUID(), dealWon: randomUUID(), dealLost: randomUUID(), dealProposal: randomUUID(),
  ruleGeneral: randomUUID(), ruleItem: randomUUID(), ruleServiceScope: randomUUID(),
  quote7: randomUUID(), quoteNoClient: randomUUID(), quoteMissingItem: randomUUID(), quoteRenumber: randomUUID(),
  contract: randomUUID(), contractNoClient: randomUUID(),
  nativeParty: randomUUID(), nativeItem: randomUUID(), nativeQuote: randomUUID(),
};
const B = { contact: randomUUID(), product: randomUUID() };

type Report = {
  tenantId: string;
  companyId: string;
  counts: Record<string, Record<string, number>>;
  notMigrated: Array<{ resource: string; id: string; reason: string }>;
  warnings: Array<{ resource: string; id: string; warning: string }>;
};

const TARGET_TABLES = ['parties', 'party_addresses', 'catalog_categories', 'catalog_items', 'catalog_kit_components', 'salespeople', 'commission_rules',
  'crm_pipelines', 'crm_stages', 'crm_opportunities', 'sales_documents', 'sales_document_items', 'sales_contracts'] as const;

describeWithDatabase('F2-E3: migração dos registros antigos para o domínio novo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let at = Date.parse('2026-11-01T12:00:00Z');

  async function legacy(companyId: string, resource: string, id: string, data: Record<string, unknown>, deleted = false): Promise<void> {
    at += 60_000;
    await admin.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at, deleted_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, $7, $7, $8)`,
      [id, tenantId, companyId, resource, JSON.stringify(data), creator, new Date(at).toISOString(), deleted ? new Date(at).toISOString() : null],
    );
  }

  async function sync(companyId: string): Promise<Report> {
    const result = await admin.query<{ report: Report }>('SELECT dz23_private.f2_sync_legacy_records($1, $2) AS report', [tenantId, companyId]);
    return result.rows[0]!.report;
  }

  async function count(table: string, companyId: string, where = 'true', params: unknown[] = []): Promise<number> {
    const result = await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.${table} WHERE tenant_id = $1 AND company_id = $2 AND (${where})`, [tenantId, companyId, ...params]);
    return Number(result.rows[0]!.n);
  }

  /** Foto de tudo o que a migração pode gravar (domínio novo, numeração e o JSON antigo), para provar "não altera". */
  async function snapshot(companyId: string): Promise<string> {
    const parts: unknown[] = [];
    for (const table of TARGET_TABLES) {
      // xmin: qualquer regravação da linha (mesmo com os mesmos valores) muda a versão.
      parts.push((await admin.query(`SELECT t.xmin::text AS version, to_jsonb(t) - 'search_text' AS row FROM public.${table} t WHERE tenant_id = $1 AND company_id = $2 ORDER BY id`, [tenantId, companyId])).rows);
    }
    parts.push((await admin.query('SELECT xmin::text AS version, kind, next_value, updated_at FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 ORDER BY kind', [tenantId, companyId])).rows);
    parts.push((await admin.query('SELECT xmin::text AS version, id, data, updated_at FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2 ORDER BY id', [tenantId, companyId])).rows);
    return JSON.stringify(parts);
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    expect(normalizePersonDocument(CNPJ_ALFA)).toEqual({ kind: 'cnpj', value: CNPJ_ALFA });
    expect(normalizePersonDocument(CPF_A)?.kind).toBe('cpf');
    expect(normalizePersonDocument(CNPJ_INVALIDO)).toBeNull();

    // Empresa A: o que já existe no domínio novo (orçamento nativo nº 3, para forçar a renumeração).
    await admin.query(
      "INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente nativo', $4, $4, $4)",
      [A.nativeParty, tenantId, companyA, creator],
    );
    await admin.query(
      "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'produto', 'Item nativo', $4, 10, $5, $5, $5)",
      [A.nativeItem, tenantId, companyA, `NAT-${A.nativeItem.slice(0, 8)}`, creator],
    );
    await admin.query('BEGIN');
    await admin.query(
      `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'orcamento', 3, 'rascunho', $4, '2026-11-20', 10, 10, $5, $5, $5)`, [A.nativeQuote, tenantId, companyA, A.nativeParty, creator]);
    await admin.query(
      `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total)
       VALUES ($1, $2, $3, 1, $4, 'Item nativo', 1, 10, 10)`, [tenantId, companyA, A.nativeQuote, A.nativeItem]);
    await admin.query('COMMIT');

    // Empresa A: registros antigos.
    await legacy(companyA, 'contacts', A.supplier, { name: 'Fornecedora Alfa', type: 'fornecedor', cnpj: CNPJ_ALFA_MASK, email: 'Compras@Alfa.example', phone: '(11) 3333-4444' });
    await legacy(companyA, 'contacts', A.customer, { name: 'Beatriz Cliente', document: CPF_A, company: 'Loja da Bia', tags: ['vip', 'vip', 'atacado'], city: 'Campinas', state: 'sp', cep: '13010-000' });
    await legacy(companyA, 'contacts', A.invalidDoc, { name: 'Empresa Documento Errado', cnpj: CNPJ_INVALIDO, notes: 'Cliente antigo' });
    await legacy(companyA, 'contacts', A.duplicateDoc, { name: 'Fornecedora Alfa (filial)', document: CNPJ_ALFA });
    await legacy(companyA, 'contacts', A.demo, { name: 'Cliente Exemplo 1', email: 'cliente.exemplo1@example.com', __demo: true, __demoBatchId: 'lote-1' });
    await legacy(companyA, 'contacts', A.deleted, { name: 'Contato apagado' }, true);

    await legacy(companyA, 'products', A.shirt, { name: 'Camiseta', sku: 'CAM-1', price: 59.9, cost: 20, category: 'Roupas', stock: 0, catalogType: 'product', active: true });
    await legacy(companyA, 'products', A.service, { name: 'Consultoria', price: '150,00', catalogType: 'service', description: 'Hora técnica' });
    await legacy(companyA, 'products', A.kit, { name: 'Kit Camiseta + Consultoria', sku: 'KIT-1', price: 199, retailKind: 'kit', kitItems: [{ productId: A.shirt, quantity: 2 }, { productId: A.service, quantity: 1 }, { productId: randomUUID(), quantity: 1 }] });

    await legacy(companyA, 'pos-commission-rules', A.ruleGeneral, { vendor: 'Ana', percent: 5, scope: 'geral' });
    await legacy(companyA, 'pos-commission-rules', A.ruleItem, { vendor: 'ana ', percent: 7.5, scope: 'produto', productId: A.shirt });
    await legacy(companyA, 'pos-commission-rules', A.ruleServiceScope, { vendor: 'Bruno', percent: 3, scope: 'servico' });

    await legacy(companyA, 'deals', A.dealNew, { company: 'Loja da Bia', contact: 'Beatriz', value: 1000.5, columnId: 'new', clientId: A.customer, notes: 'Primeiro contato' });
    await legacy(companyA, 'deals', A.dealWon, { company: 'Fornecedora Alfa', contact: 'Carlos', value: 2000, columnId: 'won' });
    await legacy(companyA, 'deals', A.dealLost, { company: 'Empresa Perdida', contact: 'Duda', value: 300, stage: 'Perdido' });
    await legacy(companyA, 'deals', A.dealProposal, { company: 'Empresa Proposta', value: 0, columnId: 'proposal' });

    await legacy(companyA, 'pos-quotes', A.quote7, {
      number: '0007', status: 'aberto', validUntil: '2026-12-31', clientId: A.customer, vendor: 'Ana', discount: 10, total: 259, notes: 'Entregar sexta',
      items: [{ productId: A.shirt, name: 'Camiseta', quantity: 2, unitPrice: 59.9, discount: 0.8 }, { productId: A.service, name: 'Consultoria', quantity: 1, unitPrice: 150 }],
    });
    await legacy(companyA, 'pos-quotes', A.quoteNoClient, { number: '0002', status: 'convertido', validUntil: '2026-12-31', clientName: 'Balcão', discount: 0, total: 59.9, items: [{ productId: A.shirt, name: 'Camiseta', quantity: 1, unitPrice: 59.9 }] });
    await legacy(companyA, 'pos-quotes', A.quoteMissingItem, { number: '0012', status: 'expirado', validUntil: '2026-11-30', clientId: A.supplier, discount: 0, total: 5, items: [{ productId: randomUUID(), name: 'Item sumido', quantity: 1, unitPrice: 5 }] });
    await legacy(companyA, 'pos-quotes', A.quoteRenumber, { number: '0003', status: 'aberto', validUntil: '2026-12-31', clientId: A.customer, discount: 0.01, total: 99.98, items: [{ productId: A.service, name: 'Consultoria', quantity: 3, unitPrice: 33.33 }] });

    await legacy(companyA, 'contracts', A.contract, {
      title: 'Contrato anual de serviço', clientId: A.supplier, clientName: 'Fornecedora Alfa', value: 12000, startDate: '2026-01-01', endDate: '2026-12-31', status: 'Assinado', signedAt: '2026-01-02T10:00:00Z',
      sections: [{ id: 's1', title: 'Objeto', body: 'Consultoria.' }, { id: 's2', title: 'Valor', body: 'R$ 12.000,00.' }],
      versions: [{ id: 'v1', at: '2026-01-01T00:00:00Z', label: 'Primeira' }], events: [{ id: 'e1', type: 'signed', message: 'Assinado' }], notes: 'Renova em janeiro',
    });
    await legacy(companyA, 'contracts', A.contractNoClient, { title: 'Contrato sem cliente', clientName: 'Fulano', value: 100, startDate: '2026-02-01', endDate: '', status: 'Rascunho' });

    // Empresa B.
    await legacy(companyB, 'contacts', B.contact, { name: 'Cliente da B', document: CPF_B });
    await legacy(companyB, 'products', B.product, { name: 'Camiseta B', sku: 'CAM-1', price: 10 });
  });

  afterAll(async () => {
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE').catch(() => undefined);
    for (const table of ['crm_opportunities', 'crm_stages', 'crm_pipelines', 'sales_document_items', 'sales_documents', 'sales_contracts', 'commission_rules', 'salespeople',
      'catalog_kit_components', 'catalog_items', 'catalog_categories', 'party_addresses', 'parties', 'document_sequences', 'workspace_records']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await app.end();
    await admin.end();
  });

  it('dz23_app não executa a função (nem PUBLIC); o migrador executa', async () => {
    const privileges = await admin.query<{ app: boolean; migrator: boolean; public_grant: boolean; definer: boolean }>(`
      SELECT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f2_sync_legacy_records(text, text)', 'EXECUTE') AS app,
             pg_catalog.has_function_privilege('dz23_migrator', 'dz23_private.f2_sync_legacy_records(text, text)', 'EXECUTE') AS migrator,
             EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) acl
                      WHERE p.oid = 'dz23_private.f2_sync_legacy_records(text, text)'::pg_catalog.regprocedure AND acl.grantee = 0) AS public_grant,
             (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = 'dz23_private.f2_sync_legacy_records(text, text)'::pg_catalog.regprocedure) AS definer`);
    expect(privileges.rows[0]).toEqual({ app: false, migrator: true, public_grant: false, definer: true });
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
      await expect(app.query('SELECT dz23_private.f2_sync_legacy_records($1, $2)', [tenantId, companyA])).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.query('ROLLBACK');
    }
    expect(await count('parties', companyA, 'legacy_source = $3', ['workspace'])).toBe(0);
  });

  it('escopo obrigatório: sem empresa a função recusa', async () => {
    await expect(admin.query('SELECT dz23_private.f2_sync_legacy_records($1, NULL)', [tenantId])).rejects.toMatchObject({ code: '22023' });
  });

  it('primeira execução na A: contagens batem com a origem, mesmo id, avisos e motivos', async () => {
    const report = await sync(companyA);
    expect(report.tenantId).toBe(tenantId);
    expect(report.companyId).toBe(companyA);
    expect(report.counts.contacts).toEqual({ source: 5, inserted: 5, updated: 0, unchanged: 0, keptNewer: 0, skipped: 0 });
    expect(report.counts.products).toEqual({ source: 3, inserted: 3, updated: 0, unchanged: 0, keptNewer: 0, skipped: 0 });
    expect(report.counts['pos-commission-rules']).toEqual({ source: 3, inserted: 2, updated: 0, unchanged: 0, keptNewer: 0, skipped: 1 });
    expect(report.counts.deals).toEqual({ source: 4, inserted: 4, updated: 0, unchanged: 0, keptNewer: 0, skipped: 0 });
    expect(report.counts['pos-quotes']).toEqual({ source: 4, inserted: 2, updated: 0, unchanged: 0, keptNewer: 0, skipped: 2 });
    expect(report.counts.contracts).toEqual({ source: 2, inserted: 1, updated: 0, unchanged: 0, keptNewer: 0, skipped: 1 });
    expect(report.counts.salespeople).toEqual({ inserted: 1 });
    for (const counts of Object.values(report.counts).filter((value) => 'source' in value)) {
      const accounted = ['inserted', 'updated', 'unchanged', 'keptNewer', 'skipped'].reduce((sum, key) => sum + (counts[key] ?? 0), 0);
      expect(accounted).toBe(counts.source);
    }
    expect(report.notMigrated.map(({ resource, id, reason }) => ({ resource, id, reason })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { resource: 'pos-commission-rules', id: A.ruleServiceScope, reason: 'escopo_sem_equivalente' },
      { resource: 'pos-quotes', id: A.quoteNoClient, reason: 'cliente_ausente' },
      { resource: 'pos-quotes', id: A.quoteMissingItem, reason: 'item_ausente' },
      { resource: 'contracts', id: A.contractNoClient, reason: 'cliente_ausente' },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    const warnings = report.warnings.map(({ resource, id, warning }) => `${resource}:${id}:${warning}`);
    expect(warnings).toEqual(expect.arrayContaining([
      `contacts:${A.invalidDoc}:documento_invalido`,
      `contacts:${A.duplicateDoc}:documento_duplicado`,
      `products:${A.service}:sku_gerado`,
      `products:${A.kit}:componente_ignorado`,
      `pos-quotes:${A.quoteRenumber}:numero_renumerado`,
    ]));
    expect(JSON.stringify(report), 'o relatório não carrega documento nem e-mail').not.toMatch(new RegExp(`${CPF_A}|${CNPJ_ALFA}|12\\.345\\.678|@`, 'u'));
  });

  it('pessoas: mesmo id, papéis, documento normalizado; CNPJ inválido vai para observações com aviso; demonstração marcada', async () => {
    const rows = await admin.query(`SELECT id, kind, roles, name, trade_name, document_kind, document_value, email, notes, tags, is_demo, legacy_source, owner_id, created_by, updated_by
                                      FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND legacy_source = 'workspace' ORDER BY name`, [tenantId, companyA]);
    const byId = new Map(rows.rows.map((row) => [row.id as string, row]));
    expect(byId.size).toBe(5);
    expect(byId.get(A.supplier)).toMatchObject({ kind: 'pj', roles: ['supplier'], document_kind: 'cnpj', document_value: CNPJ_ALFA, email: 'compras@alfa.example', owner_id: creator, created_by: creator, updated_by: ACTOR });
    expect(byId.get(A.customer)).toMatchObject({ kind: 'pf', roles: ['customer'], document_kind: 'cpf', document_value: CPF_A, tags: ['atacado', 'vip'], trade_name: null });
    expect(byId.get(A.customer)!.notes).toContain('Loja da Bia');
    expect(byId.get(A.invalidDoc)).toMatchObject({ kind: 'pj', document_kind: null, document_value: null });
    expect(byId.get(A.invalidDoc)!.notes).toContain('Cliente antigo');
    expect(byId.get(A.invalidDoc)!.notes).toContain('documento do cadastro antigo inválido');
    expect(byId.get(A.invalidDoc)!.notes).toContain(CNPJ_INVALIDO);
    expect(byId.get(A.duplicateDoc)).toMatchObject({ document_value: null });
    expect(byId.get(A.duplicateDoc)!.notes).toContain('já usado por outro cadastro');
    expect(byId.get(A.demo)).toMatchObject({ is_demo: true });
    expect(byId.has(A.deleted)).toBe(false);
    const address = await admin.query('SELECT kind, city, state, postal_code FROM public.party_addresses WHERE tenant_id = $1 AND company_id = $2 AND party_id = $3', [tenantId, companyA, A.customer]);
    expect(address.rows).toEqual([{ kind: 'principal', city: 'Campinas', state: 'SP', postal_code: '13010000' }]);
  });

  it('catálogo: tipos, preço em reais, SKU gerado quando falta, categoria, kit com os componentes que existem; estoque fica de fora', async () => {
    const items = await admin.query(`SELECT i.id, i.type, i.name, i.sku, i.sale_price::text AS price, i.cost_price::text AS cost, i.kit_pricing, c.name AS category
                                       FROM public.catalog_items i LEFT JOIN public.catalog_categories c ON c.id = i.category_id
                                      WHERE i.tenant_id = $1 AND i.company_id = $2 AND i.legacy_source = 'workspace'`, [tenantId, companyA]);
    const byId = new Map(items.rows.map((row) => [row.id as string, row]));
    expect(byId.get(A.shirt)).toMatchObject({ type: 'produto', sku: 'CAM-1', price: '59.90', cost: '20.00', category: 'Roupas', kit_pricing: null });
    expect(byId.get(A.service)).toMatchObject({ type: 'servico', price: '150.00', sku: `E3-${A.service.replace(/-/gu, '').toUpperCase()}` });
    expect(byId.get(A.kit)).toMatchObject({ type: 'kit', kit_pricing: 'fixo', price: '199.00', sku: 'KIT-1' });
    const components = await admin.query('SELECT component_item_id, quantity::text AS quantity FROM public.catalog_kit_components WHERE tenant_id = $1 AND company_id = $2 AND kit_item_id = $3 ORDER BY "position"', [tenantId, companyA, A.kit]);
    expect(components.rows).toEqual([{ component_item_id: A.shirt, quantity: '2.0000' }, { component_item_id: A.service, quantity: '1.0000' }]);
  });

  it('funil: funil padrão com os ids do app, colunas viram etapas, ganho/perdido com estado e motivo', async () => {
    const scope = { tenantId, companyId: companyA };
    const pipeline = await admin.query('SELECT id, name, is_default FROM public.crm_pipelines WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
    expect(pipeline.rows).toEqual([{ id: crmIdempotentId(scope, 'system:crm', 'default-pipeline', 'v1'), name: 'Funil de vendas', is_default: true }]);
    const stages = await admin.query('SELECT id, name, kind, probability_bp FROM public.crm_stages WHERE tenant_id = $1 AND company_id = $2 ORDER BY "position"', [tenantId, companyA]);
    expect(stages.rows.map((row) => row.name)).toEqual(['Novo lead', 'Qualificado', 'Proposta', 'Fechado ganho', 'Perdido']);
    expect(stages.rows.map((row) => row.id)).toEqual([0, 1, 2, 3, 4].map((position) => crmIdempotentId(scope, 'system:crm', 'default-stage', String(position))));
    const opportunities = await admin.query(`SELECT o.id, s.name AS stage, o.status, o.lost_reason, o.value::text AS value, o.party_id, o.title, o.contact_name, o.owner_id
                                               FROM public.crm_opportunities o JOIN public.crm_stages s ON s.id = o.stage_id
                                              WHERE o.tenant_id = $1 AND o.company_id = $2`, [tenantId, companyA]);
    const byId = new Map(opportunities.rows.map((row) => [row.id as string, row]));
    expect(byId.get(A.dealNew)).toMatchObject({ stage: 'Novo lead', status: 'aberta', value: '1000.50', party_id: A.customer, title: 'Loja da Bia', contact_name: 'Beatriz', owner_id: creator });
    expect(byId.get(A.dealWon)).toMatchObject({ stage: 'Fechado ganho', status: 'ganha', party_id: null });
    expect(byId.get(A.dealLost)).toMatchObject({ stage: 'Perdido', status: 'perdida' });
    expect(byId.get(A.dealLost)!.lost_reason).toBeTruthy();
    expect(byId.get(A.dealProposal)).toMatchObject({ stage: 'Proposta', status: 'aberta', value: '0.00' });
  });

  it('comissão do PDV: vendedor por nome (sem duplicar "Ana"/"ana "), regra geral e por item em pontos-base', async () => {
    const people = await admin.query('SELECT id, name, legacy_source FROM public.salespeople WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
    expect(people.rows).toHaveLength(1);
    expect(people.rows[0]).toMatchObject({ name: 'Ana', legacy_source: 'workspace' });
    const rules = await admin.query('SELECT id, salesperson_id, scope, item_id, percent_bp, base FROM public.commission_rules WHERE tenant_id = $1 AND company_id = $2 ORDER BY percent_bp', [tenantId, companyA]);
    expect(rules.rows).toEqual([
      { id: A.ruleGeneral, salesperson_id: people.rows[0]!.id, scope: 'geral', item_id: null, percent_bp: 500, base: 'faturamento' },
      { id: A.ruleItem, salesperson_id: people.rows[0]!.id, scope: 'item', item_id: A.shirt, percent_bp: 750, base: 'faturamento' },
    ]);
  });

  it('orçamentos do PDV: origem pdv, número antigo preservado, renumeração acima do maior, totais e rateio que fecham', async () => {
    const docs = await admin.query(`SELECT id, kind, number::int AS number, status, origin, party_id, salesperson_id, items_total::text AS items_total, discount::text AS discount, total::text AS total, valid_until::text AS valid_until, internal_notes
                                      FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND legacy_source = 'workspace'`, [tenantId, companyA]);
    const byId = new Map(docs.rows.map((row) => [row.id as string, row]));
    const ana = (await admin.query('SELECT id FROM public.salespeople WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA])).rows[0]!.id;
    expect(byId.get(A.quote7)).toMatchObject({ kind: 'orcamento', number: 7, status: 'enviado', origin: 'pdv', party_id: A.customer, salesperson_id: ana, items_total: '269.00', discount: '10.00', total: '259.00', valid_until: '2026-12-31' });
    expect(byId.get(A.quoteRenumber)).toMatchObject({ number: 8, status: 'enviado', items_total: '99.99', discount: '0.01', total: '99.98' });
    expect(byId.get(A.quoteRenumber)!.internal_notes).toContain('0003');
    const lines = await admin.query(`SELECT "position", item_id, quantity::text AS quantity, unit_price::text AS unit_price, discount::text AS discount, line_total::text AS line_total, allocated_discount::text AS allocated
                                       FROM public.sales_document_items WHERE tenant_id = $1 AND company_id = $2 AND document_id = $3 ORDER BY "position"`, [tenantId, companyA, A.quote7]);
    expect(lines.rows).toEqual([
      { position: 1, item_id: A.shirt, quantity: '2.0000', unit_price: '59.90', discount: '0.80', line_total: '119.00', allocated: '4.42' },
      { position: 2, item_id: A.service, quantity: '1.0000', unit_price: '150.00', discount: '0.00', line_total: '150.00', allocated: '5.58' },
    ]);
    const sequences = await admin.query('SELECT kind, next_value::int AS next FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 ORDER BY kind', [tenantId, companyA]);
    expect(sequences.rows).toEqual([{ kind: 'contrato', next: 2 }, { kind: 'orcamento', next: 9 }]);
  });

  it('contrato antigo: rascunho, número da sequência, termos com seções, versões e eventos', async () => {
    const contracts = await admin.query('SELECT id, number, status, party_id, start_date::text AS start_date, end_mode, end_date::text AS end_date, billing_day, terms, notes, billings_generated FROM public.sales_contracts WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
    expect(contracts.rows).toHaveLength(1);
    const [contract] = contracts.rows;
    expect(contract).toMatchObject({ id: A.contract, number: 1, status: 'rascunho', party_id: A.supplier, start_date: '2026-01-01', end_mode: 'ate_data', end_date: '2026-12-31', billing_day: null, billings_generated: 0 });
    expect(contract.terms.secoes).toHaveLength(2);
    expect(contract.terms.versoes).toHaveLength(1);
    expect(contract.terms.eventos).toHaveLength(1);
    expect(contract.terms.statusAntigo).toBe('Assinado');
    expect(contract.notes).toContain('Contrato anual de serviço');
  });

  it('nada de venda, pedido, conta a receber, comissão ou cobrança nasce da migração', async () => {
    expect(await count('sales_documents', companyA, "kind <> 'orcamento'")).toBe(0);
    expect(await count('sales_receivable_links', companyA)).toBe(0);
    expect(await count('commission_entries', companyA)).toBe(0);
    expect(await count('sales_contract_billings', companyA)).toBe(0);
    expect(await count('sales_document_installments', companyA)).toBe(0);
    expect(await count('workspace_records', companyA, "resource = 'finance'")).toBe(0);
  });

  it('registros antigos: nada apagado; migrados marcados com __migratedTo; os não migrados ficam sem marca', async () => {
    const rows = await admin.query('SELECT id, resource, deleted_at, data -> \'__migratedTo\' AS marker FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA]);
    const byId = new Map(rows.rows.map((row) => [row.id as string, row]));
    expect(rows.rows).toHaveLength(22);
    expect(byId.get(A.supplier)!.marker).toEqual({ table: 'parties', id: A.supplier });
    expect(byId.get(A.kit)!.marker).toEqual({ table: 'catalog_items', id: A.kit });
    expect(byId.get(A.dealWon)!.marker).toEqual({ table: 'crm_opportunities', id: A.dealWon });
    expect(byId.get(A.quote7)!.marker).toEqual({ table: 'sales_documents', id: A.quote7 });
    expect(byId.get(A.contract)!.marker).toEqual({ table: 'sales_contracts', id: A.contract });
    expect(byId.get(A.ruleItem)!.marker).toEqual({ table: 'commission_rules', id: A.ruleItem });
    for (const id of [A.quoteNoClient, A.quoteMissingItem, A.contractNoClient, A.ruleServiceScope, A.deleted]) expect(byId.get(id)!.marker, id).toBeNull();
    expect(byId.get(A.deleted)!.deleted_at).not.toBeNull();
  });

  it('B não recebe nada da A', async () => {
    for (const table of TARGET_TABLES) expect(await count(table, companyB), table).toBe(0);
    expect(await count('document_sequences', companyB)).toBe(0);
  });

  it('rodar de novo não duplica nem altera nada', async () => {
    const before = await snapshot(companyA);
    const report = await sync(companyA);
    for (const [resource, counts] of Object.entries(report.counts).filter(([, value]) => 'source' in value)) {
      expect(counts.inserted, resource).toBe(0);
      expect(counts.updated, resource).toBe(0);
      expect(counts.keptNewer, resource).toBe(0);
    }
    expect(report.counts.contacts).toMatchObject({ source: 5, unchanged: 5 });
    expect(report.counts['pos-quotes']).toMatchObject({ source: 4, unchanged: 2, skipped: 2 });
    expect(report.counts.salespeople).toEqual({ inserted: 0 });
    expect(await snapshot(companyA)).toBe(before);
  });

  it('empresa B na sua vez: copia só o que é dela, sem tocar na A (mesmo SKU nas duas empresas)', async () => {
    const before = await snapshot(companyA);
    const report = await sync(companyB);
    expect(report.counts.contacts).toMatchObject({ source: 1, inserted: 1 });
    expect(report.counts.products).toMatchObject({ source: 1, inserted: 1 });
    expect(report.counts.deals).toMatchObject({ source: 0, inserted: 0 });
    expect(await count('parties', companyB, 'id = $3', [B.contact])).toBe(1);
    expect(await count('catalog_items', companyB, "sku = 'CAM-1'")).toBe(1);
    expect(await count('crm_pipelines', companyB)).toBe(0);
    expect(await snapshot(companyA)).toBe(before);
  });

  it('nova execução sincroniza edição feita no legado, mas preserva o que já foi editado no domínio novo', async () => {
    await admin.query(`UPDATE public.workspace_records SET data = data || '{"name": "Beatriz Cliente Silva"}'::jsonb WHERE id = $1`, [A.customer]);
    await admin.query(`UPDATE public.workspace_records SET data = data || '{"name": "Fornecedora Alfa Ltda"}'::jsonb WHERE id = $1`, [A.supplier]);
    await admin.query("UPDATE public.parties SET name = 'Fornecedora Alfa (editada no novo)', updated_by = 'user-e3-editor' WHERE id = $1", [A.supplier]);
    const report = await sync(companyA);
    expect(report.counts.contacts).toEqual({ source: 5, inserted: 0, updated: 1, unchanged: 3, keptNewer: 1, skipped: 0 });
    const names = await admin.query('SELECT id, name, updated_by FROM public.parties WHERE id = ANY($1::uuid[])', [[A.customer, A.supplier]]);
    const byId = new Map(names.rows.map((row) => [row.id as string, row]));
    expect(byId.get(A.customer)).toMatchObject({ name: 'Beatriz Cliente Silva', updated_by: ACTOR });
    expect(byId.get(A.supplier)).toMatchObject({ name: 'Fornecedora Alfa (editada no novo)', updated_by: 'user-e3-editor' });
  });
});
