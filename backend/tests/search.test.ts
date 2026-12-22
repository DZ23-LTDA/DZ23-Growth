import { existsSync, readFileSync } from 'node:fs';

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSearchRoutes } from '../api/src/plugins/search.js';
import {
  SEARCH_TYPES,
  SearchQueryError,
  availableSearchTypes,
  compactSearchTerm,
  escapeLikePattern,
  parseSearchQuery,
  parseSearchTypes,
} from '../api/src/search/search-text.js';
import { SearchService, failClosedSearchAccess, recordTarget, requestScopedSearchAccess } from '../api/src/search/search.service.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SearchCandidate, SearchRepository, SearchRepositoryInput } from '../api/src/search/search.repository.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { SearchType } from '../api/src/search/search-text.js';
import type { AccessScopes, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import '../api/src/plugins/auth.js';

/*
 * F1-G1: busca por registros no servidor, com permissão.
 * Aqui sem banco: repositório em memória e porta de acesso falsa. O SQL de verdade (gatilho de
 * search_text, unaccent, trigram, RLS entre empresas e a carga de 50 mil registros) está em
 * search.integration.test.ts.
 *
 * Risco 2 do plano: quem não pode ver um registro não o recebe da busca, nem por contagem.
 * A busca não devolve total; um tipo sem `view` nem chega a ser consultado.
 */

const TENANT = 'tenant-g1';
const COMPANY_A = 'company-a';
const ALL_SCOPES: AccessScopes = { bankAccountIds: 'all', costCenterIds: 'all' };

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

function portFor(byUser: Record<string, EffectiveAccess | null>): SearchAccessPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async effectiveFor({ tenantId, companyId, userId }) {
      calls.push(`${tenantId}/${companyId}/${userId}`);
      return Object.hasOwn(byUser, userId) ? byUser[userId]! : null;
    },
  };
}

function candidate(type: SearchType, id: string, data: Record<string, unknown>, createdBy: string | null = 'u-dono'): SearchCandidate {
  return { type, id, data, createdBy };
}

/** Devolve os candidatos dos tipos pedidos, como o Postgres faria (o filtro de acesso fica no serviço). */
class MemorySearchRepository implements SearchRepository {
  readonly calls: SearchRepositoryInput[] = [];

  constructor(private readonly rows: SearchCandidate[]) {}

  async search(input: SearchRepositoryInput): Promise<SearchCandidate[]> {
    this.calls.push(input);
    const asked = new Set(input.types.map((filter) => filter.type));
    return this.rows.filter((row) => asked.has(row.type));
  }
}

const ROWS: SearchCandidate[] = [
  candidate('customer', 'c1', { name: 'João da Silva', email: 'joao@exemplo.com', document: '12.345.678/0001-90' }),
  candidate('customer', 'c-demo', { name: 'Cliente Exemplo 1', __demo: true, __demoBatchId: 'lote-1' }),
  candidate('product', 'p1', { name: 'Parafuso', sku: 'PAR-01' }),
  candidate('sale', 'deal-proprio', { title: 'Oportunidade do vendedor', ownerId: 'u-vendedor' }, 'u-vendedor'),
  candidate('sale', 'deal-colega', { title: 'Oportunidade do colega', ownerId: 'u-colega' }, 'u-colega'),
  candidate('sale', 'deal-sem-dono', { title: 'Oportunidade antiga' }, 'u-colega'),
  // F3-C4: títulos do razão (documento): direção, dono do documento e das parcelas e centros do rateio.
  candidate('finance', 'f-ba1', { description: 'Aluguel', direction: 'receber', ownerId: 'u-dono', installmentOwnerIds: ['u-dono'], costCenterIds: ['cc1'], allocationWithoutCenter: false }),
  candidate('finance', 'f-ba2', { description: 'Aluguel filial', direction: 'receber', ownerId: 'u-dono', installmentOwnerIds: ['u-dono'], costCenterIds: ['cc2'], allocationWithoutCenter: false }),
  candidate('finance', 'f-sem-conta', { description: 'Aluguel antigo', direction: 'receber', ownerId: 'u-dono', installmentOwnerIds: ['u-dono'], costCenterIds: [], allocationWithoutCenter: true }),
  candidate('finance', 'f-pagar-ba1', { description: 'Fornecedor', direction: 'pagar', ownerId: 'u-dono', installmentOwnerIds: ['u-dono'], costCenterIds: ['cc1'], allocationWithoutCenter: false }),
  // FIX-O7 (P-a): o pedido de compra da F5 sempre traz a unidade (null = da empresa); sem a chave, a busca fecha.
  candidate('purchase', 'pc1', { number: 'PC-10', supplier: 'Fornecedor X', businessUnitId: null }),
  candidate('contract', 'ct1', { title: 'Contrato de manutenção' }),
  candidate('document', 'd1', { title: 'Procuração' }),
  candidate('task', 't1', { title: 'Ligar para o João' }),
  candidate('fiscal_document', 'nf1', { number: '123', key: '3526', reference: 'REF1' }),
  candidate('conversation', 'cv1', { name: 'João WhatsApp', phone: '+55 11 98888-7777' }, null),
];

function service(rows: SearchCandidate[] = ROWS, access: SearchAccessPort = portFor({
  'u-dono': accessFor('dono'),
  'u-vendedor': accessFor('vendedor'),
  'u-financeiro': accessFor('financeiro'),
  'u-financeiro-ba1': accessFor('financeiro', { bankAccountIds: ['ba1'], costCenterIds: 'all' }),
  'u-financeiro-cc1': accessFor('financeiro', { bankAccountIds: 'all', costCenterIds: ['cc1'] }),
  'u-contador': accessFor('contador'),
  'u-leitura': accessFor('somente_leitura'),
})) {
  const repository = new MemorySearchRepository(rows);
  // F2-J1: este arquivo prova o acesso da F1-G1 com os tipos da F1; fornecedor e oportunidade (F2)
  // têm o seu próprio arquivo (search-f2-sources.test.ts), com a fase explícita.
  return { repository, search: new SearchService({ repository, access, phase: 'F1' }) };
}

function input(actorId: string, query = 'jo', extra: { types?: SearchType[]; businessUnitIds?: string[] } = {}) {
  return { tenantId: TENANT, companyId: COMPANY_A, actorId, query, businessUnitIds: extra.businessUnitIds ?? [], ...(extra.types ? { types: extra.types } : {}) };
}

const ids = (results: Array<{ id: string }>) => results.map((result) => result.id).sort();

describe('consulta e tipos (F1-G1)', () => {
  it('exige de 2 a 80 caracteres depois de aparar os espaços', () => {
    expect(parseSearchQuery('  jo  ')).toEqual({ term: 'jo', compact: null });
    for (const raw of ['', ' ', 'a', ' a ']) {
      expect(() => parseSearchQuery(raw)).toThrow(SearchQueryError);
      try { parseSearchQuery(raw); } catch (error) {
        expect(error).toMatchObject({ statusCode: 400, code: 'SEARCH_QUERY_TOO_SHORT' });
      }
    }
    expect(parseSearchQuery('x'.repeat(80)).term).toHaveLength(80);
    expect(() => parseSearchQuery('x'.repeat(81))).toThrow(expect.objectContaining({ statusCode: 400, code: 'SEARCH_QUERY_TOO_LONG' }));
    expect(() => parseSearchQuery(undefined)).toThrow(expect.objectContaining({ code: 'SEARCH_QUERY_TOO_SHORT' }));
    expect(() => parseSearchQuery(['jo', 'ao'])).toThrow(expect.objectContaining({ statusCode: 400 }));
    // Espaços internos repetidos viram um só (a coluna search_text também é assim).
    expect(parseSearchQuery('joão   da  silva').term).toBe('joão da silva');
  });

  it('documento e telefone com ou sem máscara viram a forma compacta (CNPJ alfanumérico incluso)', () => {
    expect(compactSearchTerm('12.345.678/0001-90')).toBe('12345678000190');
    expect(compactSearchTerm('12345678000190')).toBeNull(); // já compacto: a busca normal cobre
    expect(compactSearchTerm('(11) 98888-7777')).toBe('11988887777');
    expect(compactSearchTerm('12.ABC.345/01DE-35')).toBe('12abc34501de35');
    expect(compactSearchTerm('123.456.789-09')).toBe('12345678909');
    // Sem dígito não é documento: nome com espaço continua só na busca normal.
    expect(compactSearchTerm('joão da silva')).toBeNull();
    expect(compactSearchTerm('maria-clara')).toBeNull();
    // Compacto com menos de 2 caracteres não serve para buscar.
    expect(compactSearchTerm('1.')).toBeNull();
    expect(parseSearchQuery('12.345.678/0001-90')).toEqual({ term: '12.345.678/0001-90', compact: '12345678000190' });
  });

  it('escapa os curingas do LIKE (%, _ e a barra) para a busca ser literal', () => {
    expect(escapeLikePattern('50%_off\\x')).toBe('50\\%\\_off\\\\x');
    expect(escapeLikePattern('joão')).toBe('joão');
  });

  it('tipos: lista fechada, vírgula, sem repetição; vazio quer dizer todos; desconhecido é 400', () => {
    expect(SEARCH_TYPES).toEqual([
      'customer', 'product', 'sale', 'finance', 'purchase', 'contract', 'document', 'task', 'fiscal_document', 'conversation',
      // F2-I1: fornecedor e oportunidade (consultados só a partir da F2; ver search-f2-sources.test.ts).
      'supplier', 'opportunity',
      // F5-H3: ordem de serviço (consultada só a partir da F5; ver f5-h3-busca.test.ts).
      'service_order',
    ]);
    expect(parseSearchTypes(undefined)).toEqual([...SEARCH_TYPES]);
    expect(parseSearchTypes('')).toEqual([...SEARCH_TYPES]);
    expect(parseSearchTypes('customer, product,customer')).toEqual(['customer', 'product']);
    expect(() => parseSearchTypes('customer,xpto')).toThrow(expect.objectContaining({ statusCode: 400, code: 'SEARCH_TYPE_INVALID' }));
    expect(() => parseSearchTypes(['customer'])).toThrow(expect.objectContaining({ statusCode: 400, code: 'SEARCH_TYPE_INVALID' }));
  });
});

describe('SearchService: acesso efetivo e falha fechada (F1-G1)', () => {
  it('a porta padrão (antes da C3) falha FECHADA: nenhum resultado e o banco nem é consultado', async () => {
    const { repository, search } = service(ROWS, failClosedSearchAccess);
    const response = await search.search(input('u-dono'));
    expect(response.results).toEqual([]);
    expect(repository.calls).toEqual([]);
    expect(await failClosedSearchAccess.effectiveFor({ tenantId: TENANT, companyId: COMPANY_A, userId: 'u-dono' })).toBeNull();
  });

  it('usuário sem acesso efetivo (porta devolve null) não recebe nada', async () => {
    const { repository, search } = service();
    expect((await search.search(input('u-desconhecido'))).results).toEqual([]);
    expect(repository.calls).toEqual([]);
  });

  it('erro na porta de acesso propaga (vira 500), nunca libera', async () => {
    const broken: SearchAccessPort = { effectiveFor: async () => { throw new Error('banco fora'); } };
    const { repository, search } = service(ROWS, broken);
    await expect(search.search(input('u-dono'))).rejects.toThrow('banco fora');
    expect(repository.calls).toEqual([]);
  });

  it('acesso malformado (sem grants) também não libera nada', async () => {
    const malformed = { profileId: 'x', profileName: 'x', isOwner: false, scopes: ALL_SCOPES } as unknown as EffectiveAccess;
    const { repository, search } = service(ROWS, portFor({ 'u-x': malformed }));
    expect((await search.search(input('u-x'))).results).toEqual([]);
    expect(repository.calls).toEqual([]);
  });

  it('pede o acesso do próprio ator, na empresa da sessão', async () => {
    const port = portFor({ 'u-dono': accessFor('dono') });
    const { search } = service(ROWS, port);
    await search.search(input('u-dono'));
    expect(port.calls).toEqual([`${TENANT}/${COMPANY_A}/u-dono`]);
  });

  it('dono recebe todos os tipos, no formato { type, id, title, subtitle, href }', async () => {
    const { search } = service();
    const response = await search.search(input('u-dono'));
    // F2-I1: "todos" = os tipos que já valem na fase atual (fornecedor e oportunidade só na F2).
    expect(new Set(response.results.map((result) => result.type))).toEqual(new Set(availableSearchTypes('F1')));
    expect(response.results.find((result) => result.id === 'c1')).toEqual({
      type: 'customer', id: 'c1', title: 'João da Silva', subtitle: 'joao@exemplo.com', href: '/dashboard/contatos?registro=c1',
    });
    expect(typeof response.tookMs).toBe('number');
    expect(response.tookMs).toBeGreaterThanOrEqual(0);
  });

  it('cada tipo leva à tela do seu módulo, com o id do registro', async () => {
    const { search } = service();
    const hrefs = Object.fromEntries((await search.search(input('u-dono'))).results.map((result) => [result.id, result.href]));
    expect(hrefs).toMatchObject({
      p1: '/dashboard/produtos?registro=p1',
      // F2-I1: venda abre o documento na página Vendas; contrato abre dentro de Vendas.
      'deal-proprio': '/dashboard/vendas?documento=deal-proprio',
      'f-ba1': '/dashboard/financeiro?registro=f-ba1',
      pc1: '/dashboard/compras?registro=pc1',
      ct1: '/dashboard/vendas?contrato=ct1',
      d1: '/dashboard/documentos?registro=d1',
      t1: '/dashboard/tarefas?registro=t1',
      nf1: '/dashboard/fiscal?registro=nf1',
      cv1: '/dashboard/mensagens?registro=cv1',
    });
    // id com caractere especial sai codificado (nunca quebra a URL).
    const odd = service([candidate('customer', 'a b&c', { name: 'Ímpar' })]);
    expect((await odd.search.search(input('u-dono'))).results[0]!.href).toBe('/dashboard/contatos?registro=a%20b%26c');
  });

  it('registro de demonstração vem com isDemo: true; os outros sem o campo', async () => {
    const { search } = service();
    const results = (await search.search(input('u-dono', 'jo', { types: ['customer'] }))).results;
    expect(results.find((result) => result.id === 'c-demo')).toMatchObject({ isDemo: true });
    expect(results.find((result) => result.id === 'c1')).not.toHaveProperty('isDemo');
  });

  it('busca respeita escopo: vendedor não recebe oportunidade de colega nem lançamento financeiro', async () => {
    const { repository, search } = service();
    const results = (await search.search(input('u-vendedor'))).results;
    expect(ids(results.filter((result) => result.type === 'sale'))).toEqual(['deal-proprio']);
    expect(results.filter((result) => result.type === 'finance')).toEqual([]);
    // Tipos sem `view` nem chegam ao banco: nada de contagem nem de tempo que entregue a existência.
    // F3-A1: o vendedor vê contas a receber "só as suas" — o financeiro vai ao banco já filtrado pelo dono.
    // F4-A1: o vendedor vê notas fiscais "só as suas" — vai ao banco já filtrado pelo dono.
    const asked = repository.calls[0]!.types.map((filter) => filter.type).sort();
    expect(asked).toEqual(['conversation', 'customer', 'finance', 'fiscal_document', 'product', 'sale', 'task'].sort());
    expect(repository.calls[0]!.types.find((filter) => filter.type === 'fiscal_document')).toMatchObject({ ownerId: 'u-vendedor' });
    // F3-C4: por direção (regra da API de títulos): só a receber, dele.
    expect(repository.calls[0]!.types.find((filter) => filter.type === 'finance')).toMatchObject({ financeDirections: [{ direction: 'receber', ownerId: 'u-vendedor' }] });
    // ownOnly vai também como filtro do banco (os 5 por tipo saem só do que ele pode ver).
    expect(repository.calls[0]!.types.find((filter) => filter.type === 'sale')).toMatchObject({ ownerId: 'u-vendedor' });
    expect(repository.calls[0]!.types.find((filter) => filter.type === 'customer')).not.toHaveProperty('ownerId');
  });

  it('busca respeita escopo (F3-C4, regra da B5): centro restrito não recebe título de outro centro nem sem centro; conta não esconde título', async () => {
    const { repository, search } = service();
    const results = (await search.search(input('u-financeiro-cc1'))).results;
    expect(ids(results.filter((result) => result.type === 'finance'))).toEqual(['f-ba1', 'f-pagar-ba1']);
    // F3-FIX5: o escopo de centro vai POR DIREÇÃO (a regra da B5 de cada direção), não o de uma direção para as duas.
    const financeFilter = repository.calls[0]!.types.find((filter) => filter.type === 'finance')!;
    expect(financeFilter.financeDirections).toEqual([{ direction: 'receber', costCenterIds: ['cc1'] }, { direction: 'pagar', costCenterIds: ['cc1'] }]);
    expect(financeFilter).not.toHaveProperty('costCenterIds');
    // Escopo de conta: o título aparece (a conta só some do detalhe, como na API de títulos).
    const byAccount = (await search.search(input('u-financeiro-ba1'))).results;
    expect(ids(byAccount.filter((result) => result.type === 'finance'))).toEqual(['f-ba1', 'f-ba2', 'f-pagar-ba1', 'f-sem-conta']);
    // Sem restrição, vê todos.
    const free = (await search.search(input('u-financeiro'))).results;
    expect(ids(free.filter((result) => result.type === 'finance'))).toEqual(['f-ba1', 'f-ba2', 'f-pagar-ba1', 'f-sem-conta']);
  });

  it('lançamento: a pagar e a receber decidem por recurso diferente (comprador só vê a pagar)', async () => {
    const { search } = service(ROWS, portFor({ 'u-comprador': accessFor('comprador') }));
    const results = (await search.search(input('u-comprador', 'jo', { types: ['finance'] }))).results;
    expect(ids(results)).toEqual(['f-pagar-ba1']);
  });

  it('contador não vê vendas, tarefas nem conversas; somente leitura vê tudo, menos o que não tem view', async () => {
    const { search } = service();
    const contador = new Set((await search.search(input('u-contador'))).results.map((result) => result.type));
    expect(contador).toEqual(new Set(['customer', 'finance', 'purchase', 'fiscal_document']));
    const leitura = new Set((await search.search(input('u-leitura'))).results.map((result) => result.type));
    expect(leitura).toEqual(new Set(availableSearchTypes('F1')));
  });

  it('o serviço confere cada registro mesmo que o banco devolva algo fora do filtro (defesa em profundidade)', async () => {
    // Repositório "mentiroso": ignora ownerId/bankAccountIds e devolve tudo do tipo.
    const { search } = service();
    const vendedor = (await search.search(input('u-vendedor', 'jo', { types: ['sale'] }))).results;
    expect(ids(vendedor)).toEqual(['deal-proprio']);
  });

  it('no máximo 5 por tipo, na ordem que o banco devolveu', async () => {
    const many = Array.from({ length: 9 }, (_, index) => candidate('customer', `c${index}`, { name: `Cliente ${index}` }));
    const { repository, search } = service(many);
    const results = (await search.search(input('u-dono', 'cli', { types: ['customer'] }))).results;
    expect(results.map((result) => result.id)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
    expect(repository.calls[0]!.perTypeLimit).toBe(5);
  });

  it('só consulta os tipos pedidos; tarefa e compra levam a unidade de negócio do usuário', async () => {
    const { repository, search } = service();
    await search.search(input('u-dono', 'jo', { types: ['task', 'purchase', 'customer'], businessUnitIds: ['bu-2', 'bu-1'] }));
    const filters = repository.calls[0]!.types;
    expect(filters.map((filter) => filter.type).sort()).toEqual(['customer', 'purchase', 'task']);
    expect(filters.find((filter) => filter.type === 'task')).toMatchObject({ businessUnitIds: ['bu-1', 'bu-2'] });
    // FIX-O7 (P-a): o pedido de compra da F5 segue a lista de pedidos — o DONO vê todas as unidades (sem recorte); os outros
    // levam a lista (search-f5-compras.test.ts: membro com unidade, sem unidade = lista vazia).
    expect(filters.find((filter) => filter.type === 'purchase')).not.toHaveProperty('businessUnitIds');
    expect(filters.find((filter) => filter.type === 'customer')).not.toHaveProperty('businessUnitIds');
    expect(repository.calls[0]).toMatchObject({ tenantId: TENANT, companyId: COMPANY_A, term: 'jo', compact: null });
  });

  it('dono do registro é só data.ownerId (mesma regra da listagem da C3); conta e centro só texto', () => {
    expect(recordTarget({ data: { ownerId: 'u-1', bankAccountId: 'ba1', costCenterId: 'cc1' } }))
      .toEqual({ ownerId: 'u-1', bankAccountId: 'ba1', costCenterId: 'cc1' });
    // Sem ownerId não há dono (quem tem ownOnly não vê): nada de cair para created_by.
    expect(recordTarget({ data: {} })).toEqual({ bankAccountId: null, costCenterId: null });
    expect(recordTarget({ data: { ownerId: '', bankAccountId: 7, costCenterId: { id: 'cc1' } } }))
      .toEqual({ bankAccountId: null, costCenterId: null });
  });

  it('oportunidade sem ownerId não aparece para quem tem ownOnly, nem se foi ele que criou (igual à lista)', async () => {
    const { search } = service([
      candidate('sale', 'deal-criado-sem-dono', { title: 'Criada pelo vendedor, sem ownerId' }, 'u-vendedor'),
      candidate('sale', 'deal-dele', { title: 'Dele', ownerId: 'u-vendedor' }, 'u-colega'),
    ]);
    expect(ids((await search.search(input('u-vendedor', 'jo', { types: ['sale'] }))).results)).toEqual(['deal-dele']);
  });

  it('passa o termo escapado e a forma compacta ao banco', async () => {
    const { repository, search } = service();
    await search.search(input('u-dono', '12.345.678/0001-90'));
    expect(repository.calls[0]).toMatchObject({ term: '12.345.678/0001-90', compact: '12345678000190' });
    await search.search(input('u-dono', '50%_x'));
    expect(repository.calls[1]).toMatchObject({ term: '50\\%\\_x' });
  });

  it('título e subtítulo nunca vazios por tipo; título cai para um rótulo quando o registro não tem nome', async () => {
    const { search } = service([
      candidate('finance', 'f1', { description: 'Aluguel', direction: 'receber', amount: 100 }),
      candidate('fiscal_document', 'nf1', { number: '123', reference: 'REF1', documentType: 'nfe' }),
      candidate('conversation', 'cv1', { name: 'Maria', phone: '+55 11 98888-7777' }, null),
      candidate('customer', 'c-sem-nome', {}),
    ]);
    const byId = Object.fromEntries((await search.search(input('u-dono'))).results.map((result) => [result.id, result]));
    expect(byId.f1).toMatchObject({ title: 'Aluguel' });
    expect(byId.nf1).toMatchObject({ title: 'Nota 123' });
    expect(byId.cv1).toMatchObject({ title: 'Maria', subtitle: '+55 11 98888-7777' });
    expect(byId['c-sem-nome']).toMatchObject({ title: 'Cliente sem nome' });
  });
});

describe('requestScopedSearchAccess: porta da C3 por requisição (F1-G1)', () => {
  function fakeRequest(overrides: Record<string, unknown> = {}): FastifyRequest {
    return {
      authenticated: true,
      actor: { id: 'u-dono' },
      membershipContext: { tenantId: TENANT, companyId: COMPANY_A },
      ...overrides,
    } as unknown as FastifyRequest;
  }
  const query = { tenantId: TENANT, companyId: COMPANY_A, userId: 'u-dono' };

  it('usa AccessService.forRequest quando a requisição é do mesmo usuário e da mesma empresa', async () => {
    const seen: FastifyRequest[] = [];
    const port = requestScopedSearchAccess({ forRequest: async (request) => { seen.push(request); return accessFor('dono'); } });
    const request = fakeRequest();
    expect(await port.effectiveFor({ ...query, request })).toMatchObject({ isOwner: true });
    expect(seen).toEqual([request]);
  });

  it('sem requisição, sem sessão, outro usuário ou outra empresa: null (falha fechada), sem chamar a C3', async () => {
    let calls = 0;
    const port = requestScopedSearchAccess({ forRequest: async () => { calls += 1; return accessFor('dono'); } });
    expect(await port.effectiveFor(query)).toBeNull();
    expect(await port.effectiveFor({ ...query, request: fakeRequest({ authenticated: false }) })).toBeNull();
    expect(await port.effectiveFor({ ...query, request: fakeRequest({ actor: { id: 'u-outro' } }) })).toBeNull();
    expect(await port.effectiveFor({ ...query, request: fakeRequest({ membershipContext: { tenantId: TENANT, companyId: 'company-b' } }) })).toBeNull();
    expect(await port.effectiveFor({ ...query, request: fakeRequest({ membershipContext: { tenantId: 'outro', companyId: COMPANY_A } }) })).toBeNull();
    expect(calls).toBe(0);
  });

  it('erro da C3 propaga (500), nunca libera', async () => {
    const port = requestScopedSearchAccess({ forRequest: async () => { throw new Error('perfil ilegível'); } });
    await expect(port.effectiveFor({ ...query, request: fakeRequest() })).rejects.toThrow('perfil ilegível');
  });

  it('o serviço repassa a requisição à porta', async () => {
    const seen: unknown[] = [];
    const { search } = service(ROWS, { effectiveFor: async (accessQuery) => { seen.push(accessQuery.request); return accessFor('dono'); } });
    const request = fakeRequest();
    await search.search({ ...input('u-dono'), request });
    expect(seen).toEqual([request]);
  });
});

// --- Rota -----------------------------------------------------------------------------------

type TestActor = { id: string; companyRole: string };
const actors: Record<string, TestActor> = {
  dono: { id: 'u-dono', companyRole: 'company_owner' },
  // Papel de membro do RBAC (primeira barreira); o perfil "vendedor" vem da porta de acesso.
  vendedor: { id: 'u-vendedor', companyRole: 'operator' },
};

async function buildApp(search: SearchService): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: 'manager', tenantId: TENANT, companyId: COMPANY_A, companyIds: [COMPANY_A] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: TENANT,
      companyId: COMPANY_A,
      tenantRole: actor.companyRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [COMPANY_A],
      roles: [actor.companyRole],
    } as FastifyRequest['membershipContext'];
    request.authContext = { businessUnitIds: ['bu-9'] } as unknown as FastifyRequest['authContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerSearchRoutes(app, { service: search });
  await app.ready();
  return app;
}

type Body = { data: { results: Array<Record<string, unknown>>; tookMs: number } | null; error: { code: string } | null };

async function get(app: FastifyInstance, actor: string | null, url: string) {
  const response = await app.inject({ method: 'GET', url, headers: actor ? { 'x-test-actor': actor } : {} });
  return { status: response.statusCode, body: response.json() as Body };
}

describe('GET /api/search (F1-G1)', () => {
  it('sem sessão: 401', async () => {
    const app = await buildApp(service().search);
    expect((await get(app, null, '/api/search?q=joao')).status).toBe(401);
    await app.close();
  });

  it('consulta curta: 400 SEARCH_QUERY_TOO_SHORT; longa: 400 SEARCH_QUERY_TOO_LONG; tipo inválido: 400', async () => {
    const app = await buildApp(service().search);
    const short = await get(app, 'dono', '/api/search?q=j');
    expect(short.status).toBe(400);
    expect(short.body.error?.code).toBe('SEARCH_QUERY_TOO_SHORT');
    expect((await get(app, 'dono', '/api/search')).body.error?.code).toBe('SEARCH_QUERY_TOO_SHORT');
    const long = await get(app, 'dono', `/api/search?q=${'x'.repeat(81)}`);
    expect(long.status).toBe(400);
    expect(long.body.error?.code).toBe('SEARCH_QUERY_TOO_LONG');
    const type = await get(app, 'dono', '/api/search?q=joao&types=xpto');
    expect(type.status).toBe(400);
    expect(type.body.error?.code).toBe('SEARCH_TYPE_INVALID');
    await app.close();
  });

  it('devolve { results, tookMs } com o escopo do ator da sessão, filtrando por tipo', async () => {
    const built = service();
    const app = await buildApp(built.search);
    const response = await get(app, 'vendedor', '/api/search?q=jo&types=sale,finance,task');
    expect(response.status).toBe(200);
    expect(ids(response.body.data!.results as Array<{ id: string }>)).toEqual(['deal-proprio', 't1']);
    expect(typeof response.body.data!.tookMs).toBe('number');
    const call = built.repository.calls[0]!;
    expect(call).toMatchObject({ tenantId: TENANT, companyId: COMPANY_A });
    expect(call.types.find((filter) => filter.type === 'task')).toMatchObject({ businessUnitIds: ['bu-9'] });
    await app.close();
  });

  it('a empresa vem da sessão: ?companyId diferente dela é recusado (403), igual é aceito', async () => {
    const built = service();
    const app = await buildApp(built.search);
    const response = await get(app, 'dono', '/api/search?q=joao&companyId=company-b');
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('SEARCH_COMPANY_NOT_IN_SESSION');
    expect(built.repository.calls).toEqual([]);
    expect((await get(app, 'dono', `/api/search?q=joao&companyId=${COMPANY_A}`)).status).toBe(200);
    await app.close();
  });

  it('a rota repassa a requisição à porta de acesso (a C3 usa forRequest)', async () => {
    const seen: Array<FastifyRequest | undefined> = [];
    const repository = new MemorySearchRepository(ROWS);
    const app = await buildApp(new SearchService({
      repository,
      access: { effectiveFor: async (query) => { seen.push(query.request); return accessFor('dono'); } },
    }));
    expect((await get(app, 'dono', '/api/search?q=joao')).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.actor?.id).toBe('u-dono');
    await app.close();
  });

  it('sem porta de acesso ligada (padrão até a C3) a rota responde 200 vazio, nunca libera', async () => {
    const app = Fastify();
    app.decorateRequest('authenticated', false);
    app.decorateRequest('actor', undefined);
    app.decorateRequest('membershipContext', undefined);
    await registerErrorHandlerPlugin(app);
    const repository = new MemorySearchRepository(ROWS);
    await registerSearchRoutes(app, { repository });
    app.addHook('onRequest', async (request) => {
      request.authenticated = true;
      request.actor = { id: 'u-dono', role: 'manager', tenantId: TENANT, companyId: COMPANY_A, companyIds: [COMPANY_A] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: 'u-dono', tenantId: TENANT, companyId: COMPANY_A, tenantRole: 'company_owner', companyRole: 'company_owner',
        status: 'active', allowedCompanyIds: [COMPANY_A], roles: ['company_owner'],
      } as FastifyRequest['membershipContext'];
    });
    await app.ready();
    const response = await get(app, null, '/api/search?q=joao');
    expect(response.status).toBe(200);
    expect(response.body.data!.results).toEqual([]);
    expect(repository.calls).toEqual([]);
    await app.close();
  });
});

// --- Migração ------------------------------------------------------------------------------

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const migrationName = '20261201140000_workspace_search.sql';
const read = (url: URL) => (existsSync(url) ? readFileSync(url, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(migrationName, scriptsDir));
const down = read(new URL(`down/${migrationName}`, scriptsDir));

describe(`migração ${migrationName} (F1-G1)`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    expect(sql).not.toMatch(/\bCASCADE\b/u);
    expect(sql).not.toMatch(/^\s*(DELETE|TRUNCATE|DROP)\b/imu);
  });

  it('extensões pg_trgm e unaccent só se faltarem, no schema public, conferidas depois', () => {
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;');
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;');
    expect(sql).not.toMatch(/CREATE EXTENSION (?!IF NOT EXISTS)/u);
    expect(sql).toContain('DZ23_SEARCH_EXTENSION_SCHEMA');
  });

  it('coluna search_text nas três tabelas, com índice GIN trigram', () => {
    for (const table of ['workspace_records', 'fiscal_documents', 'inbox_conversations']) {
      expect(sql).toContain(`ALTER TABLE public.${table} ADD COLUMN search_text text;`);
      expect(sql).toMatch(new RegExp(`CREATE INDEX idx_${table}_search_text ON public\\.${table} USING gin \\(search_text public\\.gin_trgm_ops\\)`, 'u'));
    }
  });

  it('normalização única: lower(unaccent) com dicionário qualificado; campos do contrato em data', () => {
    expect(sql).toContain("public.unaccent('public.unaccent'::regdictionary,");
    expect(sql).toContain('CREATE FUNCTION dz23_private.search_normalize(value text) RETURNS text');
    for (const field of ['name', 'company', 'email', 'phone', 'document', 'cnpj', 'cpf', 'sku', 'title', 'description', 'number']) {
      expect(sql).toContain(`record_data->>'${field}'`);
    }
    expect(sql).toContain("provider_response->>'numero'");
    expect(sql).toContain('customer_name');
  });

  it('gatilhos BEFORE INSERT OR UPDATE (qualquer coluna: ninguém grava search_text à mão) e SECURITY DEFINER com search_path fixo', () => {
    expect(sql).toContain('CREATE TRIGGER trg_workspace_records_search_text BEFORE INSERT OR UPDATE ON public.workspace_records FOR EACH ROW');
    expect(sql).toContain('CREATE TRIGGER trg_fiscal_documents_search_text BEFORE INSERT OR UPDATE ON public.fiscal_documents FOR EACH ROW');
    expect(sql).toContain('CREATE TRIGGER trg_inbox_conversations_search_text BEFORE INSERT OR UPDATE ON public.inbox_conversations FOR EACH ROW');
    expect(sql).toContain('CREATE TRIGGER trg_inbox_contacts_search_text AFTER UPDATE OF phone, display_name ON public.inbox_contacts FOR EACH ROW');
    const definers = [...sql.matchAll(/SECURITY DEFINER/gu)].length;
    expect(definers).toBeGreaterThanOrEqual(4);
    expect([...sql.matchAll(/SET search_path TO 'pg_catalog'/gu)].length).toBeGreaterThanOrEqual(definers);
  });

  it('privilégio mínimo: funções sem PUBLIC; o app só executa a normalização da consulta', () => {
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION dz23_private\.search_normalize\(text\) FROM PUBLIC;/u);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION dz23_private\.search_normalize\(text\) TO dz23_app;/u);
    const grants = [...sql.matchAll(/^GRANT [^;]*;/gmu)].map((match) => match[0]);
    expect(grants).toEqual([
      'GRANT EXECUTE ON FUNCTION dz23_private.search_normalize(text) TO dz23_app;',
      'GRANT EXECUTE ON FUNCTION dz23_private.search_compact(text) TO dz23_app;',
    ]);
  });

  it('preenche as linhas existentes sem disparar o gatilho de atividade (desliga e religa na mesma transação)', () => {
    const disable = sql.indexOf('ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;');
    const backfill = sql.indexOf('UPDATE public.workspace_records SET search_text');
    const enable = sql.indexOf('ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;');
    expect(disable).toBeGreaterThan(0);
    expect(backfill).toBeGreaterThan(disable);
    expect(enable).toBeGreaterThan(backfill);
  });

  // F1-FIX3 item 2 (guarda de linha da F0-E1b): sob FORCE RLS o dz23_migrator pode não ver todas as
  // linhas; o preenchimento e a conferência "nenhuma linha sem search_text" precisam enxergar tudo.
  it('FIX3: preenchimento e conferência com trava exclusiva, NO FORCE e row_security off, e FORCE restaurado antes da conferência de RLS', () => {
    const lock = sql.indexOf('LOCK TABLE public.workspace_records, public.fiscal_documents IN ACCESS EXCLUSIVE MODE;');
    const noForce = [
      sql.indexOf('ALTER TABLE public.workspace_records NO FORCE ROW LEVEL SECURITY;'),
      sql.indexOf('ALTER TABLE public.fiscal_documents NO FORCE ROW LEVEL SECURITY;'),
    ];
    const rowSecurityOff = sql.indexOf("SELECT pg_catalog.set_config('row_security', 'off', true);");
    const backfill = sql.indexOf('UPDATE public.workspace_records SET search_text');
    const fiscalBackfill = sql.indexOf('UPDATE public.fiscal_documents SET search_text');
    const exists = [
      sql.indexOf('IF EXISTS (SELECT 1 FROM public.workspace_records WHERE search_text IS NULL)'),
      sql.indexOf('IF EXISTS (SELECT 1 FROM public.fiscal_documents WHERE search_text IS NULL)'),
    ];
    const rowSecurityDefault = sql.indexOf('SET LOCAL row_security TO DEFAULT;');
    const force = [
      sql.indexOf('ALTER TABLE public.workspace_records FORCE ROW LEVEL SECURITY;'),
      sql.indexOf('ALTER TABLE public.fiscal_documents FORCE ROW LEVEL SECURITY;'),
    ];
    const inboxBackfill = sql.indexOf('DO $workspace_search_inbox_backfill$');
    const finalCheck = sql.indexOf('DO $workspace_search_check$');
    for (const position of [lock, ...noForce, rowSecurityOff, backfill, fiscalBackfill, ...exists, rowSecurityDefault, ...force, inboxBackfill, finalCheck]) {
      expect(position).toBeGreaterThan(-1);
    }
    for (const position of noForce) expect(position).toBeGreaterThan(lock);
    expect(rowSecurityOff).toBeGreaterThan(Math.max(...noForce));
    expect(backfill).toBeGreaterThan(rowSecurityOff);
    expect(fiscalBackfill).toBeGreaterThan(rowSecurityOff);
    for (const position of exists) {
      expect(position).toBeGreaterThan(Math.max(backfill, fiscalBackfill));
      expect(position).toBeLessThan(rowSecurityDefault);
    }
    for (const position of force) expect(position).toBeGreaterThan(rowSecurityDefault);
    // A conversa preenche empresa a empresa COM RLS (a política dela vale): depois do DEFAULT.
    expect(inboxBackfill).toBeGreaterThan(rowSecurityDefault);
    expect(finalCheck).toBeGreaterThan(Math.max(...force));
    expect(sql).not.toMatch(/SET (LOCAL )?row_security\s*(=|TO)\s*'?on/iu);
  });

  it('RLS continua forçado nas três tabelas e a conferência final falha fechada', () => {
    const check = sql.slice(sql.indexOf('DO $workspace_search_check$'));
    expect(sql.indexOf('DO $workspace_search_check$')).toBeGreaterThan(sql.indexOf('ENABLE TRIGGER trg_workspace_activity'));
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_SEARCH_RLS_MISSING:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_SEARCH_TRIGGER_MISSING'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_SEARCH_FUNCTION_PUBLIC'");
    expect(check).toContain('trg_workspace_activity');
  });

  it('down/ desfaz gatilhos, índices, colunas e funções, sem tirar as extensões (podem ter outros usos)', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    for (const table of ['workspace_records', 'fiscal_documents', 'inbox_conversations']) {
      expect(down).toContain(`ALTER TABLE public.${table} DROP COLUMN search_text;`);
    }
    expect(down).toContain('DROP TRIGGER trg_inbox_contacts_search_text ON public.inbox_contacts;');
    expect(down).toContain('DROP FUNCTION dz23_private.search_normalize(text);');
    expect(down).not.toMatch(/DROP EXTENSION/u);
    expect(down).not.toMatch(/\bCASCADE\b/u);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
