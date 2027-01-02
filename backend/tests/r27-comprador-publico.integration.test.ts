import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { issueBuyers, readIssueBuyer } from '../api/src/fiscal/issuance/issue-buyer.js';
import { cnpjNatureLookup, postgresBuyerNature } from '../api/src/fiscal/origins/buyer-nature.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { CnpjNatureLookup } from '../api/src/fiscal/origins/buyer-nature.js';
import type { FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';

/* R27-B6 (P9) no Postgres real: o tipo de comprador é gravado, trocado e limpo como dz23_app; a venda e a nota leem o mesmo valor; o banco
 * recusa tipo desconhecido e pessoa física; a volta da migração recusa com resposta gravada. Dados SINTETICOS. */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const downSql = readFileSync(new URL('../api/src/database/migration/scripts/down/20261228000320_r27_tipo_de_comprador.sql', import.meta.url), 'utf8');
const scope = { tenantId: `tenant-p9-${randomUUID()}`, companyId: `empresa-p9-${randomUUID()}` };
const outra = { tenantId: scope.tenantId, companyId: `empresa-p9-${randomUUID()}` };

describeWithDatabase('R27 (P9): tipo de comprador no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let parties: DrizzlePartiesRepository;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    parties = new DrizzlePartiesRepository(database);
  });
  afterAll(async () => {
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [scope.tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const nota = (partyId: string | null, factDate: string) => ({ factDate, recipientPartyId: partyId }) as unknown as FiscalOriginSnapshot;

  it('grava, a venda e a nota leem o mesmo valor, troca e limpa', async () => {
    const criada = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pj', roles: ['customer'], name: 'Prefeitura SINTETICO', buyerType: 'municipio' }, 'dono'));
    expect(criada.buyerType).toBe('municipio');
    const sources = postgresFiscalOriginSources(database);
    expect(await database.withTenantScope(scope, (tx) => sources.party(tx, scope, criada.id, '2027-01-04'))).toMatchObject({ buyerType: 'municipio' });
    const lido = (dia: string, id: string | null = criada.id) => database.withTenantScope(scope, (tx) => readIssueBuyer(issueBuyers, '2027-01-01', tx, scope, nota(id, dia), 'nfe'));
    expect(await lido('2027-01-04')).toMatchObject({ kind: 'pj', buyerType: 'municipio' });
    expect(await lido('2026-12-31')).toBeNull();
    expect(await lido('2027-01-04', null)).toBeNull();
    // De outra empresa, a mesma pessoa não é lida.
    expect(await database.withTenantScope(outra, (tx) => readIssueBuyer(issueBuyers, '2027-01-01', tx, outra, nota(criada.id, '2027-01-04'), 'nfe'))).toBeNull();
    await database.withTenantScope(scope, (tx) => parties.update(tx, scope, criada.id, { buyerType: 'particular' }, 'dono'));
    expect(await lido('2027-01-04')).toMatchObject({ buyerType: 'particular' });
    await database.withTenantScope(scope, (tx) => parties.update(tx, scope, criada.id, { buyerType: null }, 'dono'));
    expect((await admin.query('SELECT buyer_type FROM public.parties WHERE id = $1', [criada.id])).rows).toEqual([{ buyer_type: null }]);
  });

  it('o banco recusa tipo desconhecido e tipo em pessoa física', async () => {
    const pj = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pj', roles: ['customer'], name: 'Empresa SINTETICO' }, 'dono'));
    const pf = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pf', roles: ['customer'], name: 'Pessoa SINTETICO' }, 'dono'));
    for (const [id, tipo] of [[pj.id, 'outro'], [pf.id, 'uniao']]) {
      await expect(admin.query('UPDATE public.parties SET buyer_type = $2 WHERE id = $1', [id, tipo]), tipo).rejects.toMatchObject({ code: '23514', constraint: 'parties_buyer_type_check' });
    }
  });

  it('a natureza jurídica do CNPJ preenche o cadastro só onde ninguém respondeu, com trilha; base fora do ar ou natureza que não decide não grava', async () => {
    const eventos: AuditEvent[] = [];
    const trilha = { record: async () => { throw new Error('fora da transação'); }, recordInTransaction: async (_request: unknown, event: AuditEvent) => { eventos.push(event); } };
    const consultas: string[] = [];
    const natureza = (resposta: string | Error, durante?: () => Promise<unknown>) => postgresBuyerNature(database, (): CnpjNatureLookup => async (cnpj) => {
      consultas.push(cnpj);
      await durante?.();
      if (resposta instanceof Error) throw resposta;
      return { legalNature: resposta, address: { state: 'SP' } };
    }, trilha as never);
    const criar = (name: string, value: string, extra: Record<string, unknown> = {}) => database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pj', roles: ['customer'], name, document: { kind: 'cnpj', value }, ...extra } as never, 'dono'));
    const tipo = async (id: string) => (await admin.query('SELECT buyer_type, updated_by FROM public.parties WHERE id = $1', [id])).rows[0];

    const hospital = await criar('Hospital SINTETICO', '11222333000181');
    expect(await natureza(new Error('fora do ar')).learn(scope, hospital.id)).toBeNull();
    expect(await natureza('Natureza Nova').learn(scope, hospital.id)).toBeNull();
    // De outra empresa a pessoa não existe: nem consulta, nem grava.
    expect(await natureza('Autarquia Municipal').learn(outra, hospital.id)).toBeNull();
    expect(consultas).toHaveLength(2);
    expect(await tipo(hospital.id)).toEqual({ buyer_type: null, updated_by: 'dono' });
    expect(await natureza('Autarquia Municipal').learn(scope, hospital.id)).toBe('municipio');
    expect(await tipo(hospital.id)).toEqual({ buyer_type: 'municipio', updated_by: 'sistema:comprador' });
    expect(eventos).toEqual([expect.objectContaining({ action: 'party.update', recordId: hospital.id, actorKind: 'system', after: { buyerType: 'municipio' } })]);
    // Já respondido: não consulta de novo.
    expect(await natureza('Sociedade Empresária Limitada').learn(scope, hospital.id)).toBe('municipio');
    expect(consultas).toHaveLength(3);

    // A pessoa respondeu enquanto a base respondia: vale a resposta dela.
    const escola = await criar('Escola SINTETICO', '11444777000161');
    const corrida = natureza('Autarquia Municipal', () => database.withTenantScope(scope, (tx) => parties.update(tx, scope, escola.id, { buyerType: 'particular' }, 'dono')));
    expect(await corrida.learn(scope, escola.id)).toBe('particular');
    expect(await tipo(escola.id)).toEqual({ buyer_type: 'particular', updated_by: 'dono' });
    expect(eventos).toHaveLength(1);

    const semCnpj = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pj', roles: ['customer'], name: 'Sem CNPJ SINTETICO' }, 'dono'));
    expect(await natureza('Autarquia Municipal').learn(scope, semCnpj.id)).toBeNull();
    // Em teste não há consulta pela internet.
    expect(cnpjNatureLookup({ NODE_ENV: 'test', CNPJ_LOOKUP_BASE_URL: 'https://exemplo.invalid/cnpj', CNPJ_LOOKUP_ALLOW_LOOPBACK: false }, { now: () => new Date() })).toBeNull();
  });

  it('com resposta gravada, a volta da migração recusa e nada muda', async () => {
    await database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pj', roles: ['customer'], name: 'Autarquia SINTETICO', buyerType: 'uniao' }, 'dono'));
    await admin.query('BEGIN');
    try {
      await expect(admin.query(downSql)).rejects.toThrow('DZ23_R27_TIPO_DE_COMPRADOR_DOWN_COM_DADOS');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'parties' AND column_name = 'buyer_type'")).rows).toEqual([{ n: 1 }]);
  });
});
