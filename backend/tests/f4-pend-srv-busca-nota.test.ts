import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { buildSearchQuery } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';

import type { SearchCandidate, SearchRepository, SearchRepositoryInput } from '../api/src/search/search.repository.js';
import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';

/*
 * F4-PEND-SRV item 4 (I7): busca global acha a nota v2 por número, chave (inteira ou o fim) e nome do cliente, com o título
 * certo, "só os seus" pelo dono da operação de origem (como a lista v2) e isolamento por empresa. O Postgres (índice, guarda da
 * nota imutável, empresa B) está em f4-pend-srv.integration.test.ts.
 */
const dialect = new PgDialect();
const render = (types: SearchRepositoryInput['types']) => dialect.sqlToQuery(buildSearchQuery({
  tenantId: 'tenant-SINTETICO', companyId: 'company-SINTETICO', term: '0010', compact: null, types, perTypeLimit: 5,
}, { term: '%0010%', compact: null }, 20)).sql;

function accessFor(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `perfil-${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

class Memory implements SearchRepository {
  readonly calls: SearchRepositoryInput[] = [];
  constructor(private readonly rows: SearchCandidate[]) {}
  async search(input: SearchRepositoryInput): Promise<SearchCandidate[]> {
    this.calls.push(input);
    return this.rows.filter((row) => input.types.some((filter) => filter.type === row.type));
  }
}

describe('F4-PEND-SRV item 4: SQL da busca de nota fiscal', () => {
  const text = render([{ type: 'fiscal_document' }]);

  it('casa número, série e chave das colunas próprias da nota v2 (além do texto de busca antigo)', () => {
    expect(text).toContain('f.search_text LIKE');
    expect(text).toContain("pg_catalog.lower(COALESCE(f.number, '') || ' ' || COALESCE(f.series, '') || ' ' || COALESCE(f.access_key, '')) LIKE");
  });

  it('casa o NOME do cliente da nota (vivo e não anonimizado; nunca o documento) da mesma empresa', () => {
    expect(text).toMatch(/f\.recipient_party_id IN \(SELECT p\.id FROM public\.parties AS p/u);
    expect(text).toContain('p.anonymized_at IS NULL');
    expect(text).toContain('p.deleted_at IS NULL');
    expect(text).toContain("dz23_private.search_normalize(pg_catalog.concat_ws(' ', p.name, p.trade_name)) LIKE");
  });

  it('projeta número, série, chave e cliente das colunas da v2; o cliente anonimizado não aparece', () => {
    expect(text).toContain("'number', COALESCE(f.number, f.provider_response->>'numero')");
    expect(text).toContain("'series', COALESCE(f.series, f.provider_response->>'serie')");
    expect(text).toContain("'key', COALESCE(f.access_key, f.provider_response->>'chave_nfe'");
    expect(text).toMatch(/CASE WHEN pp\.anonymized_at IS NULL AND pp\.deleted_at IS NULL THEN pp\.name END/u);
  });

  it('"só os seus": dono da operação de origem (nota v2) ou quem emitiu (nota antiga)', () => {
    const own = render([{ type: 'fiscal_document', ownerId: 'u-vendedor' }]);
    expect(own).toContain('COALESCE(f.origin_owner_id, f.created_by) = $');
    expect(text).toContain("'ownerId', COALESCE(f.origin_owner_id, f.created_by)");
  });
});

describe('F4-PEND-SRV item 4: título da nota no resultado', () => {
  it('modelo, número e série; sem número, o modelo e "sem número" (nunca a referência técnica da v2)', async () => {
    const repository = new Memory([
      { type: 'fiscal_document', id: 'nf-v2', data: { number: '1001', series: '1', documentType: 'nfe', modelVersion: 2, key: '3526', recipient: 'Maria SINTETICA', ownerId: 'u-dono' }, createdBy: 'u-dono' },
      { type: 'fiscal_document', id: 'nfse', data: { number: '77', series: null, documentType: 'nfse_nacional', modelVersion: 2, recipient: null, key: 'X', ownerId: 'u-dono' }, createdBy: 'u-dono' },
      { type: 'fiscal_document', id: 'pendente', data: { number: null, documentType: 'nfce', modelVersion: 2, reference: 'a'.repeat(32), ownerId: 'u-dono' }, createdBy: 'u-dono' },
      { type: 'fiscal_document', id: 'v1', data: { number: '123', reference: 'REF1', documentType: 'nfe', modelVersion: 1 }, createdBy: 'u-dono' },
    ]);
    const search = new SearchService({ repository, access: { effectiveFor: async () => accessFor('dono') }, phase: 'F1' });
    const byId = Object.fromEntries((await search.search({
      tenantId: 't', companyId: 'c', actorId: 'u-dono', query: '1001', businessUnitIds: [], types: ['fiscal_document'],
    })).results.map((result) => [result.id, result]));
    expect(byId['nf-v2']).toMatchObject({ title: 'NF-e 1001 (série 1)', subtitle: 'Maria SINTETICA' });
    expect(byId.nfse).toMatchObject({ title: 'NFS-e 77' });
    expect(byId.pendente).toMatchObject({ title: 'NFC-e sem número' });
    expect(byId.v1).toMatchObject({ title: 'Nota 123' });
  });

  it('vendedor ("só os seus") pede só as notas dele e recebe só as dele', async () => {
    const repository = new Memory([
      { type: 'fiscal_document', id: 'minha', data: { number: '1', documentType: 'nfe', ownerId: 'u-vendedor' }, createdBy: 'sistema' },
      { type: 'fiscal_document', id: 'do-colega', data: { number: '2', documentType: 'nfe', ownerId: 'u-colega' }, createdBy: 'u-vendedor' },
    ]);
    const search = new SearchService({ repository, access: { effectiveFor: async () => accessFor('vendedor') }, phase: 'F1' });
    const result = await search.search({ tenantId: 't', companyId: 'c', actorId: 'u-vendedor', query: 'nota', businessUnitIds: [], types: ['fiscal_document'] });
    expect(repository.calls[0]!.types[0]).toMatchObject({ type: 'fiscal_document', ownerId: 'u-vendedor' });
    expect(result.results.map((item) => item.id)).toEqual(['minha']);
  });
});
