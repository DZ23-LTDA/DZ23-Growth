import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFiscalDocumentRepository, FiscalFocusService } from '../api/src/fiscal-focus/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { modelsWithEngine } from '../shared/src/fiscal-document-models.js';
import { validEnv } from './helpers/env.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { FakeFiscalProvider, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, syntheticAccessKey } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';

/*
 * F4-L1 no Postgres real (banco descartável dz23_f4_l1, todas as migrações até a 20261210001430):
 *   - o gatilho do corte recusa a nota do caminho antigo (model_version 1, sem origem nem cálculo);
 *   - nota v2 sem origem ou sem cálculo é recusada, inclusive MDF-e e DC-e (que gravam o cálculo sem imposto do motor);
 *   - regra explícita por modelo: cada um dos 11 modelos com motor aceita só as origens dele;
 *   - o caminho novo (serviço v2) continua emitindo;
 *   - as notas antigas (gravadas antes do corte) continuam listadas e baixáveis pela leitura antiga (FIX-O16: só elas; a
 *     reconsulta antiga saiu).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

/** Origens aceitas por modelo (a mesma tabela do gatilho; o teste estático confere o texto da migração). */
const ORIGINS: Record<string, string[]> = {
  nfe: ['venda', 'contrato_ciclo', 'pdv', 'manual', 'devolucao', 'complementar'],
  nfce: ['venda', 'contrato_ciclo', 'pdv', 'manual'],
  nfse: ['venda', 'contrato_ciclo', 'pdv', 'manual'],
  nfse_nacional: ['venda', 'contrato_ciclo', 'pdv', 'manual'],
  cte: ['prestacao_transporte'],
  cteos: ['prestacao_transporte'],
  cte_simplificado: ['prestacao_transporte'],
  mdfe: ['manifesto'],
  dce: ['declaracao_conteudo'],
  nfcom: ['contrato_ciclo'],
  nfgas: ['contrato_ciclo'],
};
const ALL_ORIGINS = ['venda', 'contrato_ciclo', 'pdv', 'manual', 'devolucao', 'complementar', 'prestacao_transporte', 'manifesto', 'declaracao_conteudo'];

describeWithDatabase('F4-L1: corte do caminho antigo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let calculationSource: string;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; message?: string; hint?: string }) => ({ code: failure.code, message: failure.message, hint: failure.hint }));

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  function issuance(scope: Scope) {
    const provider = new FakeFiscalProvider();
    const composer = fakeComposer();
    const service = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date() },
    });
    const actor: FiscalActorContext = { tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    return { provider, composer, service, actor };
  }

  /** Nota v2 copiada de uma nota real (mesmo estabelecimento e cálculo), com o modelo e a origem pedidos. */
  const insertV2 = (type: string, originKind: string | null, calculation: 'mesmo' | 'nenhum' = 'mesmo') => asApp(companyA, () => app.query(
    `INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status, provider_http_status,
       created_by, created_at, updated_at, provider_id, model_version, establishment_id, environment, authority, purpose, origin_kind, origin_id, origin_owner_id,
       attempt, canonical_status, fact_date, calculation_id, document_cents, withheld_cents, expected_net_cents, preview_hash)
     SELECT gen_random_uuid(), tenant_id, company_id, $2, 'refl1' || substr(md5(random()::text), 1, 20), md5(random()::text) || md5(random()::text), repeat('b', 64),
       'enviando', 0, 'teste', now(), now(), 'open_notas_br', 2, establishment_id, 'simulacao', 'simulador', 'normal', $3, $4, 'teste', 1, 'enviando', fact_date,
       CASE WHEN $5 THEN calculation_id END, 1, 0, 1, repeat('c', 64)
       FROM fiscal_documents WHERE id = $1`, [calculationSource, type, originKind, `l1-${randomUUID()}`, calculation === 'mesmo']));

  const legacyInsert = (client: { query: Client['query'] }, id: string, status: string, response: Record<string, unknown>) => client.query(
    `INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status,
       provider_http_status, provider_response, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, 'nfe', $4, $5, repeat('b', 64), $6, 200, $7::jsonb, 'usuario-legado', now(), now())`,
    [id, companyA.tenantId, companyA.companyId, `legado${id.replace(/-/gu, '').slice(0, 20)}`, id.replace(/-/gu, '').padEnd(64, '0'), status, JSON.stringify(response)]);

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-L1', 'active')", [tenantId, `tenant-f4l1-${tenantId}`]);
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-L1', 'active')",
      [companyId, tenantId, `company-f4l1-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:f4-l1') RETURNING id::text AS id`, [tenantId, companyId]);
    companyA = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    const env = issuance(companyA);
    const { document } = await env.service.issue(env.actor, {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: companyA.establishmentId, previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-l1-integracao-${randomUUID()}`,
    });
    calculationSource = document.id;
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) {
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('o gatilho do corte está ligado em fiscal_documents (BEFORE INSERT) e o de guarda continua ligado', async () => {
    const triggers = await admin.query<{ tgname: string; tgenabled: string }>(
      `SELECT tgname, tgenabled FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.fiscal_documents'::pg_catalog.regclass AND NOT tgisinternal
         AND tgname IN ('trg_fiscal_documents_l1_cut', 'trg_fiscal_documents_v2_guard') ORDER BY tgname`);
    expect(triggers.rows).toEqual([{ tgname: 'trg_fiscal_documents_l1_cut', tgenabled: 'O' }, { tgname: 'trg_fiscal_documents_v2_guard', tgenabled: 'O' }]);
  });

  it('recusa a nota do caminho antigo (model_version 1, sem origem nem cálculo), como dz23_app e como o migrador', async () => {
    const asAppFailure = await pgFailure(asApp(companyA, () => legacyInsert(app, randomUUID(), 'processando_autorizacao', {})));
    expect(asAppFailure).toMatchObject({ code: '42501', hint: 'DZ23_FISCAL_LEGACY_WRITE_CLOSED' });
    const asMigrator = await pgFailure(legacyInsert(admin, randomUUID(), 'processando_autorizacao', {}));
    expect(asMigrator).toMatchObject({ code: '42501', hint: 'DZ23_FISCAL_LEGACY_WRITE_CLOSED' });
  });

  it('recusa nota v2 sem origem ou sem cálculo — inclusive MDF-e e DC-e (gravam o cálculo sem imposto do motor)', async () => {
    expect(await pgFailure(insertV2('nfe', null))).toMatchObject({ code: '23514', hint: 'DZ23_FISCAL_DOCUMENT_ORIGIN_REQUIRED' });
    for (const [type, origin] of [['nfe', 'venda'], ['mdfe', 'manifesto'], ['dce', 'declaracao_conteudo']] as const) {
      expect(await pgFailure(insertV2(type, origin, 'nenhum')), type).toMatchObject({ code: '23514', hint: 'DZ23_FISCAL_DOCUMENT_ORIGIN_REQUIRED' });
    }
  });

  it.each(modelsWithEngine())('regra por modelo — %s: as origens do modelo passam pelo gatilho; as dos outros são recusadas', async (model) => {
    const accepted = ORIGINS[model]!;
    for (const origin of accepted) {
      expect(await pgFailure(insertV2(model, origin)), `${model} ← ${origin}`).toBeNull();
    }
    for (const origin of ALL_ORIGINS.filter((item) => !accepted.includes(item))) {
      expect(await pgFailure(insertV2(model, origin)), `${model} ← ${origin}`).toMatchObject({ code: '23514', hint: 'DZ23_FISCAL_DOCUMENT_ORIGIN_MISMATCH' });
    }
  });

  it('o caminho novo continua: o serviço v2 emite e grava a nota com origem e cálculo', async () => {
    const env = issuance(companyA);
    const { document } = await env.service.issue(env.actor, {
      origin: { kind: 'prestacao_transporte', id: randomUUID() }, type: 'cte', establishmentId: companyA.establishmentId, previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-l1-cte-${randomUUID()}`,
    });
    expect(document).toMatchObject({ status: 'autorizada', type: 'cte', origin: { kind: 'prestacao_transporte' } });
  });

  it('nota antiga (gravada antes do corte) continua listada e baixável pela leitura antiga; fica marcada legacy; a v2 não aparece', async () => {
    const id = randomUUID();
    const key = syntheticAccessKey('55', 77);
    const row = await asPreCutLegacy(admin, async () => {
      await legacyInsert(admin, id, 'autorizado', { status: 'autorizado', chave_nfe: `NFe${key}`, protocolo: '135260000000077', status_sefaz: '100', numero: '77', serie: '1' });
      return (await admin.query('SELECT model_version, origin_kind, origin_id, canonical_status FROM fiscal_documents WHERE id = $1', [id])).rows[0];
    });
    expect(row).toEqual({ model_version: 1, origin_kind: 'manual', origin_id: `legado:${id}`, canonical_status: 'autorizada' });

    const downloadArtifact = async () => ({ contentType: 'application/xml' as const, filename: 'nota.xml', body: new Uint8Array([60, 47, 62]) });
    const service = new FiscalFocusService({
      repository: new DrizzleFiscalDocumentRepository(database),
      integrations: { resolveRuntimeCredential: async () => ({ apiKey: 'token-SINTETICO', baseUrl: 'https://homologacao.focusnfe.com.br' }) } as unknown as IntegrationConnectionService,
      client: { downloadArtifact } as unknown as FocusNfeClient,
    });
    const context = { tenantId: companyA.tenantId, companyId: companyA.companyId, actorId: 'usuario-legado', requestId: 'l1' };

    const listed = await service.list(context, 200);
    expect(listed.find((item) => item.id === id)).toMatchObject({ reference: `legado${id.replace(/-/gu, '').slice(0, 20)}`, status: 'autorizado', type: 'nfe' });
    expect(await service.get(context, id)).toMatchObject({ id, status: 'autorizado' });
    const artifact = await service.downloadArtifact(context, id, 'xml');
    expect(Buffer.from(artifact.body).toString('utf8')).toBe('</>');
    // FIX-O16 (I-2): a reconsulta antiga saiu (a rota responde 410) — a linha antiga não é regravada por aqui; e a nota v2
    // (a de `beforeAll`) não existe para a leitura antiga: fora da lista e 404 no detalhe e no download.
    expect(listed.some((item) => item.id === calculationSource)).toBe(false);
    for (const read of [() => service.get(context, calculationSource), () => service.downloadArtifact(context, calculationSource, 'xml')]) {
      await expect(read()).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND', statusCode: 404 });
    }
    const after = await asApp(companyA, () => app.query('SELECT model_version, canonical_status FROM fiscal_documents WHERE id = $1', [id]));
    expect(after.rows[0]).toEqual({ model_version: 1, canonical_status: 'autorizada' });
  });
});
