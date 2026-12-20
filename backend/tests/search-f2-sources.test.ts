import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { SEARCH_CURRENT_PHASE, SEARCH_TYPES, SEARCH_TYPE_AVAILABLE_FROM, availableSearchTypes, parseSearchTypes } from '../api/src/search/search-text.js';
import { buildSearchQuery } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';

import type { SearchCandidate, SearchRepository, SearchRepositoryInput } from '../api/src/search/search.repository.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { SearchType } from '../api/src/search/search-text.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/*
 * F2-I1: a busca global lê o domínio novo (sem banco; o SQL de verdade, o RLS entre empresas e a
 * LGPD no Postgres estão em search-f2.integration.test.ts):
 *   - cliente e fornecedor saem de `parties` por papel; produto de `catalog_items`; venda de
 *     `sales_documents` ("Orçamento nº 12 · Cliente"); contrato de `sales_contracts`; oportunidade
 *     de `crm_opportunities` — nenhum deles de `workspace_records`;
 *   - fornecedor e oportunidade são da F2 (`availableFrom: 'F2'`): antes da virada não aparecem;
 *   - acesso por registro: vendedor ("só os seus" em vendas) não acha orçamento nem oportunidade de
 *     colega; fornecedor exige `suppliers.view`; CPF de quem não se pode editar sai mascarado.
 */
const TENANT = 'tenant-i1';
const COMPANY = 'company-a';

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

const ACCESS: Record<string, EffectiveAccess> = {
  'u-dono': accessFor('dono'),
  'u-vendedor': accessFor('vendedor'),
  'u-contador': accessFor('contador'),
  // Só vê clientes, sem editar: CPF mascarado e sem casar pelo CPF.
  'u-consulta': accessFor('somente_leitura', [{ resource: 'customers', actions: ['view'], ownOnly: false }]),
};

const port: SearchAccessPort = { effectiveFor: async ({ userId }) => ACCESS[userId] ?? null };

const candidate = (type: SearchType, id: string, data: Record<string, unknown>): SearchCandidate => ({ type, id, data, createdBy: null });

const ROWS: SearchCandidate[] = [
  candidate('customer', 'p-joao', { name: 'João da Silva', tradeName: null, email: 'joao@exemplo.com', documentKind: 'cpf', documentValue: '52998224725', ownerId: 'u-dono', roles: ['customer'] }),
  candidate('customer', 'p-padaria', { name: 'Padaria Pão Quente', documentKind: 'cnpj', documentValue: '12345678000190', ownerId: 'u-dono', roles: ['customer'] }),
  candidate('supplier', 'p-forn', { name: 'Distribuidora Joia', documentKind: 'cnpj', documentValue: '11222333000181', ownerId: 'u-dono', roles: ['supplier'] }),
  candidate('product', 'i-1', { name: 'Parafuso', sku: 'PAR-01', itemType: 'produto' }),
  candidate('product', 'i-2', { name: 'Instalação', sku: 'SRV-01', itemType: 'servico', __demo: true }),
  candidate('sale', 'd-proprio', { kind: 'orcamento', number: 12, partyName: 'João da Silva', status: 'rascunho', ownerId: 'u-vendedor' }),
  candidate('sale', 'd-colega', { kind: 'orcamento', number: 13, partyName: 'João da Silva', status: 'enviado', ownerId: 'u-colega' }),
  candidate('sale', 'd-venda', { kind: 'venda', number: 4, partyName: 'Padaria Pão Quente', status: 'confirmada', ownerId: 'u-dono' }),
  candidate('contract', 'k-1', { number: 3, partyName: 'João da Silva', status: 'ativo', ownerId: 'u-dono' }),
  candidate('opportunity', 'o-proprio', { title: 'Reforma da loja', partyName: 'João da Silva', ownerId: 'u-vendedor' }),
  candidate('opportunity', 'o-colega', { title: 'Reforma do galpão', partyName: 'João da Silva', ownerId: 'u-colega' }),
];

class MemoryRepository implements SearchRepository {
  readonly calls: SearchRepositoryInput[] = [];

  constructor(private readonly rows: SearchCandidate[] = ROWS) {}

  async search(input: SearchRepositoryInput): Promise<SearchCandidate[]> {
    this.calls.push(input);
    const asked = new Set(input.types.map((filter) => filter.type));
    return this.rows.filter((row) => asked.has(row.type));
  }
}

function setup(phase: 'F1' | 'F2' = 'F2', rows?: SearchCandidate[]) {
  const repository = new MemoryRepository(rows);
  return { repository, search: new SearchService({ repository, access: port, phase }) };
}

const input = (actorId: string, types?: SearchType[], query = 'jo') => ({
  tenantId: TENANT, companyId: COMPANY, actorId, query, businessUnitIds: [] as string[], ...(types ? { types } : {}),
});
const ids = (results: Array<{ id: string }>) => results.map((result) => result.id).sort();

/** Tipos da busca até a F4: todos, menos a ordem de serviço (F5-H3). */
const TYPES_BEFORE_F5 = [...SEARCH_TYPES].filter((type) => type !== 'service_order');

describe('tipos da F2 e "nada anunciado sem funcionar" (F2-I1)', () => {
  it('cliente e fornecedor separados; oportunidade nova; fornecedor e oportunidade só a partir da F2', () => {
    expect(SEARCH_TYPES).toContain('supplier');
    expect(SEARCH_TYPES).toContain('opportunity');
    expect(SEARCH_TYPE_AVAILABLE_FROM.supplier).toBe('F2');
    expect(SEARCH_TYPE_AVAILABLE_FROM.opportunity).toBe('F2');
    for (const type of ['customer', 'product', 'sale', 'contract'] as const) expect(SEARCH_TYPE_AVAILABLE_FROM[type], type).toBe('F1');
    expect(availableSearchTypes('F1')).not.toContain('supplier');
    expect(availableSearchTypes('F1')).not.toContain('opportunity');
    // F5-H3: a ordem de serviço só entra na F5; até a F4 os tipos disponíveis são os de antes. H-20 (O9): o esperado é a
    // lista fixa (não deriva do mesmo mapa que o código usa), então reclassificar um tipo antigo para F5 por engano falha aqui.
    expect(SEARCH_TYPE_AVAILABLE_FROM.service_order).toBe('F5');
    expect(availableSearchTypes('F2')).toEqual(TYPES_BEFORE_F5);
    expect(parseSearchTypes('supplier,opportunity')).toEqual(['supplier', 'opportunity']);
  });

  it('F5-J1: a fase atual da busca é F5, a mesma das missões (fornecedor e oportunidade, da F2, continuam valendo; a ordem de serviço entra)', () => {
    expect(SEARCH_CURRENT_PHASE).toBe('F5');
    expect(availableSearchTypes()).toEqual([...SEARCH_TYPES]);
    expect(availableSearchTypes()).toContain('service_order');
    expect(availableSearchTypes('F4')).toEqual(TYPES_BEFORE_F5);
  });

  it('na F1 o banco nem é consultado para fornecedor e oportunidade (nem pedindo explicitamente)', async () => {
    const { repository, search } = setup('F1');
    const response = await search.search(input('u-dono'));
    expect(response.results.some((result) => result.type === 'supplier' || result.type === 'opportunity')).toBe(false);
    expect(repository.calls[0]!.types.map((filter) => filter.type)).not.toContain('supplier');
    expect(await search.search(input('u-dono', ['opportunity', 'supplier']))).toMatchObject({ results: [] });
    expect(repository.calls).toHaveLength(1);
  });
});

describe('títulos e destinos no domínio novo (F2-I1)', () => {
  it('cada tipo leva à tela nova: clientes/fornecedores/produtos por ?registro=, vendas por ?documento=, contrato por ?contrato=, funil por ?registro=', async () => {
    const { search } = setup();
    const hrefs = Object.fromEntries((await search.search(input('u-dono'))).results.map((result) => [result.id, result.href]));
    expect(hrefs).toMatchObject({
      'p-joao': '/dashboard/contatos?registro=p-joao',
      'p-forn': '/dashboard/fornecedores?registro=p-forn',
      'i-1': '/dashboard/produtos?registro=i-1',
      'd-proprio': '/dashboard/vendas?documento=d-proprio',
      'k-1': '/dashboard/vendas?contrato=k-1',
      'o-proprio': '/dashboard/funil?registro=o-proprio',
    });
  });

  it('venda: "Orçamento nº 12 · João da Silva"; contrato: "Contrato nº 3 · João da Silva"; oportunidade pelo título', async () => {
    const { search } = setup();
    const byId = Object.fromEntries((await search.search(input('u-dono'))).results.map((result) => [result.id, result]));
    expect(byId['d-proprio']).toMatchObject({ type: 'sale', title: 'Orçamento nº 12 · João da Silva', subtitle: 'Rascunho' });
    expect(byId['d-venda']).toMatchObject({ title: 'Venda nº 4 · Padaria Pão Quente', subtitle: 'Confirmada' });
    expect(byId['k-1']).toMatchObject({ type: 'contract', title: 'Contrato nº 3 · João da Silva', subtitle: 'Ativo' });
    expect(byId['o-proprio']).toMatchObject({ type: 'opportunity', title: 'Reforma da loja', subtitle: 'João da Silva' });
    expect(byId['i-2']).toMatchObject({ title: 'Instalação', subtitle: 'SRV-01 · Serviço', isDemo: true });
    expect(byId['i-1']).not.toHaveProperty('isDemo');
  });

  it('documento no subtítulo: CNPJ formatado; CPF por inteiro para quem edita, mascarado para quem só vê', async () => {
    const { search } = setup();
    const dono = Object.fromEntries((await search.search(input('u-dono', ['customer']))).results.map((result) => [result.id, result]));
    expect(dono['p-padaria']).toMatchObject({ subtitle: '12.345.678/0001-90' });
    expect(dono['p-joao']).toMatchObject({ subtitle: 'joao@exemplo.com' });
    const onlyDoc = setup('F2', [candidate('customer', 'p-cpf', { name: 'Maria', documentKind: 'cpf', documentValue: '52998224725', ownerId: 'u-dono', roles: ['customer'] })]);
    expect((await onlyDoc.search.search(input('u-dono', ['customer']))).results[0]).toMatchObject({ subtitle: '529.982.247-25' });
    expect((await onlyDoc.search.search(input('u-consulta', ['customer']))).results[0]).toMatchObject({ subtitle: '***.982.247-**' });
  });
});

describe('acesso por registro no domínio novo (F2-I1)', () => {
  it('vendedor ("só os seus" em vendas) não acha orçamento nem oportunidade de colega; o banco recebe o dono', async () => {
    const { repository, search } = setup();
    const results = (await search.search(input('u-vendedor'))).results;
    expect(ids(results.filter((result) => result.type === 'sale'))).toEqual(['d-proprio']);
    expect(ids(results.filter((result) => result.type === 'opportunity'))).toEqual(['o-proprio']);
    const filters = repository.calls[0]!.types;
    expect(filters.find((filter) => filter.type === 'sale')).toMatchObject({ ownerId: 'u-vendedor' });
    expect(filters.find((filter) => filter.type === 'opportunity')).toMatchObject({ ownerId: 'u-vendedor' });
    // Vendedor não tem fornecedores nem contratos: nem consulta.
    expect(filters.map((filter) => filter.type)).not.toContain('supplier');
    expect(filters.map((filter) => filter.type)).not.toContain('contract');
  });

  it('fornecedor exige suppliers.view: contador vê, vendedor não', async () => {
    const { search } = setup();
    expect(ids((await search.search(input('u-contador', ['supplier']))).results)).toEqual(['p-forn']);
    expect(await search.search(input('u-vendedor', ['supplier']))).toMatchObject({ results: [] });
  });

  it('cliente e fornecedor levam a política de CPF ao banco (quem não edita não acha pelo CPF)', async () => {
    const { repository, search } = setup();
    await search.search(input('u-consulta', ['customer']));
    expect(repository.calls[0]!.types[0]).toMatchObject({ type: 'customer', documentSearch: { actorId: 'u-consulta', customers: 'none' } });
    await search.search(input('u-dono', ['customer']));
    expect(repository.calls[1]!.types[0]).toMatchObject({ documentSearch: { customers: 'all', suppliers: 'all' } });
  });
});

describe('SQL da busca no domínio novo (F2-I1)', () => {
  const dialect = new PgDialect();
  const render = (types: SearchRepositoryInput['types']) => dialect.sqlToQuery(buildSearchQuery({
    tenantId: TENANT, companyId: COMPANY, term: 'jo', compact: null, types, perTypeLimit: 5,
  }, { term: '%jo%', compact: null }, 20)).sql;

  it.each([
    ['customer', 'public.parties'],
    ['supplier', 'public.parties'],
    ['product', 'public.catalog_items'],
    ['sale', 'public.sales_documents'],
    ['contract', 'public.sales_contracts'],
    ['opportunity', 'public.crm_opportunities'],
  ] as const)('%s lê %s e nunca workspace_records', (type, table) => {
    const text = render([{ type }]);
    expect(text).toContain(table);
    expect(text).not.toContain('workspace_records');
    expect(text).toContain('deleted_at IS NULL');
  });

  it('cliente pelo papel customer; fornecedor pelos papéis supplier e carrier', () => {
    expect(render([{ type: 'customer' }])).toMatch(/'customer' = ANY\(p\.roles\)/u);
    expect(render([{ type: 'supplier' }])).toMatch(/p\.roles && ARRAY\['supplier', 'carrier'\]/u);
  });

  it('venda e contrato de pessoa anonimizada casam só por tipo, número e nome atual (nada do texto antigo)', () => {
    for (const type of ['sale', 'contract'] as const) {
      const text = render([{ type }]);
      expect(text, type).toContain('anonymized_at IS NULL');
      expect(text, type).toContain('dz23_private.search_normalize');
    }
  });

  it('"só os seus" vira filtro de dono no banco; tipos de workspace continuam em workspace_records', () => {
    expect(render([{ type: 'sale', ownerId: 'u-1' }])).toContain('d.owner_id = $');
    expect(render([{ type: 'opportunity', ownerId: 'u-1' }])).toContain('o.owner_id = $');
    expect(render([{ type: 'task' }])).toContain('workspace_records');
  });
});
