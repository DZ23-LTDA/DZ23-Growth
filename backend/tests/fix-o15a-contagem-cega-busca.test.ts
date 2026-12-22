import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';

import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { BlindCount } from '../api/src/inventory/counts/blind-counts.repository.js';
import type { SearchBlindCountsPort, SearchCandidate, SearchRepository, SearchRepositoryInput } from '../api/src/search/search.repository.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';

/**
 * FIX-O15A (R4-M-01 da revisão independente 4 da F5-J3): a busca global mostrava "Saldo N" do produto durante a contagem cega a
 * quem não aprova inventário. Agora o serviço da busca lê as contagens cegas ativas da empresa por uma porta (`blindCounts`) e,
 * para quem não aprova (o dono e quem aprova veem tudo), tira o saldo do produto em contagem e marca `blindCount: true`. Sem a
 * porta, quem não aprova não recebe saldo nenhum (falha fechada). A contagem em QUALQUER depósito esconde o saldo da empresa
 * (a soma da busca cobre vários depósitos). Dados SINTETICOS.
 */
const TENANT = 'tenant-o15a';
const COMPANY = 'company-o15a';
const LOC_A = 'a0000000-0000-4000-8000-00000000000a';
const P1 = 'b0000000-0000-4000-8000-000000000001';
const P2 = 'b0000000-0000-4000-8000-000000000002';
const P3 = 'b0000000-0000-4000-8000-000000000003';

function accessFor(key: PresetProfileKey, grants?: AccessGrant[]): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: grants ?? preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const catalog: AccessGrant = { resource: 'products', actions: ['view'], ownOnly: false };
const ACCESS: Record<string, EffectiveAccess> = {
  'u-dono': accessFor('dono'),
  // Estoquista (preset): estoque ver/criar/editar, produtos ver, sem aprovar.
  'u-estoquista': accessFor('estoquista'),
  'u-leitor': accessFor('somente_leitura', [catalog, { resource: 'inventory', actions: ['view'], ownOnly: false }]),
  'u-aprovador': accessFor('somente_leitura', [catalog, { resource: 'inventory', actions: ['view', 'approve'], ownOnly: false }]),
};
const port: SearchAccessPort = { effectiveFor: async ({ userId }) => ACCESS[userId] ?? null };

const ROWS: SearchCandidate[] = [
  { type: 'product', id: P1, data: { name: 'Farinha SINTETICO', sku: 'FAR-1', itemType: 'produto', ownerId: 'u-dono', onHandMilli: 37_000 }, createdBy: null },
  { type: 'product', id: P2, data: { name: 'Fermento SINTETICO', sku: 'FER-1', itemType: 'produto', ownerId: 'u-dono', onHandMilli: 4_250 }, createdBy: null },
  { type: 'product', id: P3, data: { name: 'Frete SINTETICO', sku: 'SRV-1', itemType: 'servico', ownerId: 'u-dono', onHandMilli: null }, createdBy: null },
];

class MemoryRepository implements SearchRepository {
  readonly calls: SearchRepositoryInput[] = [];
  async search(input: SearchRepositoryInput): Promise<SearchCandidate[]> {
    this.calls.push(input);
    return ROWS.filter((row) => input.types.some((filter) => filter.type === row.type));
  }
}

class MemoryBlindCounts implements SearchBlindCountsPort {
  readonly calls: Array<{ tenantId: string; companyId: string }> = [];
  constructor(private readonly counts: BlindCount[]) {}
  async companyBlindCounts(scope: { tenantId: string; companyId: string }): Promise<BlindCount[]> {
    this.calls.push(scope);
    return this.counts;
  }
}

function run(actorId: string, blindCounts: SearchBlindCountsPort | null) {
  const service = new SearchService({ repository: new MemoryRepository(), access: port, phase: 'F5', blindCounts });
  return service.search({ tenantId: TENANT, companyId: COMPANY, actorId, query: 'sintetico', types: ['product'], businessUnitIds: [] });
}
const byId = (results: Array<{ id: string }>, id: string) => results.find((result) => result.id === id);

describe('FIX-O15A (R4-M-01): saldo do produto na busca durante a contagem cega', () => {
  it('Estoquista (não aprova) com o produto em contagem cega: sem "Saldo", marcado como oculto; o produto fora da contagem segue com saldo', async () => {
    const counts = new MemoryBlindCounts([{ locationId: LOC_A, productIds: [P1] }]);
    const { results } = await run('u-estoquista', counts);
    expect(byId(results, P1)).toMatchObject({ title: 'Farinha SINTETICO', subtitle: 'FAR-1', blindCount: true });
    expect(JSON.stringify(byId(results, P1))).not.toMatch(/37|Saldo/u);
    expect(byId(results, P2)).toMatchObject({ subtitle: 'FER-1 · Saldo 4,250' });
    expect(byId(results, P2)).not.toHaveProperty('blindCount');
    // Serviço não tem saldo: nada a esconder, nada marcado.
    expect(byId(results, P3)).toMatchObject({ subtitle: 'SRV-1 · Serviço' });
    expect(byId(results, P3)).not.toHaveProperty('blindCount');
    expect(counts.calls).toEqual([{ tenantId: TENANT, companyId: COMPANY }]);
  });

  it('depósito inteiro em contagem cega: o saldo de TODO produto some para quem não aprova (a soma da empresa entregaria o contado)', async () => {
    const { results } = await run('u-leitor', new MemoryBlindCounts([{ locationId: LOC_A, productIds: null }]));
    expect(byId(results, P1)).toMatchObject({ subtitle: 'FAR-1', blindCount: true });
    expect(byId(results, P2)).toMatchObject({ subtitle: 'FER-1', blindCount: true });
    expect(byId(results, P3)).toMatchObject({ subtitle: 'SRV-1 · Serviço' });
  });

  it('o dono e quem aprova inventário veem o saldo (são quem confere a diferença) e a porta nem é lida', async () => {
    for (const actor of ['u-dono', 'u-aprovador']) {
      const counts = new MemoryBlindCounts([{ locationId: LOC_A, productIds: null }]);
      const { results } = await run(actor, counts);
      expect(byId(results, P1), actor).toMatchObject({ subtitle: 'FAR-1 · Saldo 37,000' });
      expect(byId(results, P1), actor).not.toHaveProperty('blindCount');
      expect(counts.calls, actor).toEqual([]);
    }
  });

  it('sem contagem cega ativa: quem não aprova vê o saldo normalmente', async () => {
    const { results } = await run('u-estoquista', new MemoryBlindCounts([]));
    expect(byId(results, P1)).toMatchObject({ subtitle: 'FAR-1 · Saldo 37,000' });
    expect(byId(results, P1)).not.toHaveProperty('blindCount');
  });

  it('falha FECHADA: sem a porta das contagens cegas, quem não aprova não recebe saldo nenhum (marcado como oculto); o dono recebe', async () => {
    const hidden = (await run('u-estoquista', null)).results;
    expect(byId(hidden, P1)).toMatchObject({ subtitle: 'FAR-1', blindCount: true });
    expect(byId(hidden, P2)).toMatchObject({ subtitle: 'FER-1', blindCount: true });
    const owner = (await run('u-dono', null)).results;
    expect(byId(owner, P1)).toMatchObject({ subtitle: 'FAR-1 · Saldo 37,000' });
  });

  it('quem não vê o estoque da empresa continua sem saldo e sem a marca (não há o que esconder) e a porta nem é lida', async () => {
    const counts = new MemoryBlindCounts([{ locationId: LOC_A, productIds: null }]);
    const service = new SearchService({ repository: new MemoryRepository(), access: { effectiveFor: async () => accessFor('somente_leitura', [catalog]) }, phase: 'F5', blindCounts: counts });
    const { results } = await service.search({ tenantId: TENANT, companyId: COMPANY, actorId: 'u-catalogo', query: 'sintetico', types: ['product'], businessUnitIds: [] });
    expect(byId(results, P1)).toEqual(expect.objectContaining({ subtitle: 'FAR-1' }));
    expect(byId(results, P1)).not.toHaveProperty('blindCount');
    expect(counts.calls).toEqual([]);
  });

  it('erro ao ler as contagens cegas sobe (nunca sai o saldo no lugar)', async () => {
    const failing: SearchBlindCountsPort = { companyBlindCounts: async () => { throw new Error('banco fora SINTETICO'); } };
    await expect(run('u-estoquista', failing)).rejects.toThrow(/banco fora SINTETICO/u);
  });

  it('o repositório do Postgres é a porta das contagens cegas (lê `postgresCompanyBlindCounts` sob a RLS da empresa) e o plugin a liga', () => {
    expect(typeof PostgresSearchRepository.prototype.companyBlindCounts).toBe('function');
    const repository = readFileSync(new URL('../api/src/search/search.repository.ts', import.meta.url), 'utf8');
    expect(repository).toMatch(/postgresCompanyBlindCounts\(/u);
    const plugin = readFileSync(new URL('../api/src/plugins/search.ts', import.meta.url), 'utf8');
    expect(plugin).toMatch(/blindCounts:/u);
  });
});
