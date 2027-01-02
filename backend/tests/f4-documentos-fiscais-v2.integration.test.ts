import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import {
  FakeFiscalProvider,
  authorizedOutcome,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  outcome,
  syntheticAccessKey,
} from './helpers/fiscal-issuance-fakes.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { FiscalActorContext, FiscalAuditEventInput, FiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-D4 no Postgres real (banco descartável dz23_f4_d4, migrações até a 20261210000550; a C2 e a D6 da mesma onda NÃO
 * entram no banco desta tarefa):
 *   - serviço v2 com o repositório Postgres e provedor falso: emite, consulta, lista, linha do tempo e fiscal_audit_events;
 *   - RLS: a empresa B não lê nota nem evento da A;
 *   - concorrência: duas emissões da mesma origem ao mesmo tempo → uma nota viva, a outra 409 com o id;
 *   - gatilho/CHECK: produção com simulador recusada; autorizada sem protocolo recusada; transição proibida recusada;
 *     caminho antigo não altera nota v2; nota v2 não se apaga; identidade não muda;
 *   - fiscal_document_events recusa UPDATE e DELETE;
 *   - caminho antigo (model_version 1, linhas de antes do corte da F4-L1): recebe o estado canônico pelo mapeamento (autorizado com prova →
 *     autorizada; sem prova → situacao_incerta; cancelado sem protocolo do evento → cancelamento_pendente).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-D4: documentos fiscais v2 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string; hint?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-D4', 'active')",
      [companyId, tenantId, `company-f4d4-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-d4') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  /** dz23_app no escopo da empresa, numa transação desfeita no fim (ou confirmada com `commit`). */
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

  function setup(scope: Scope, owners: Record<string, string> = {}) {
    const provider = new FakeFiscalProvider();
    const composer = fakeComposer();
    const audits: FiscalAuditEventInput[] = [];
    const service = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(owners), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date() },
    });
    const actor = (actorId = 'financeiro-1', ownOnly = false): FiscalActorContext => ({
      tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly, audit: async (event) => { audits.push(event); },
    });
    let seq = 0;
    const issue = (originId: string, overrides: { idempotencyKey?: string; type?: 'nfe' | 'cte' } = {}) => service.issue(actor(), {
      // F4-L1: o banco confere a origem do modelo (CT-e nasce de uma prestação de transporte).
      origin: { kind: overrides.type === 'cte' ? 'prestacao_transporte' : 'manual', id: originId }, type: overrides.type ?? 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
      idempotencyKey: overrides.idempotencyKey ?? `chave-d4-integracao-${randomUUID()}-${++seq}`,
    });
    return { provider, composer, service, actor, issue, audits };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-D4', 'active')", [tenantId, `tenant-f4d4-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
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

  it('emite pelo serviço com o repositório Postgres: autorizada com prova, linha do tempo e chamada registrada', async () => {
    const env = setup(companyA);
    const { document, replayed } = await env.issue(randomUUID(), { type: 'cte' });
    expect(replayed).toBe(false);
    expect(document).toMatchObject({ status: 'autorizada', type: 'cte', environment: 'simulacao', authority: 'simulador', attempt: 1, legallyValid: false });
    expect(document.accessKey!.slice(20, 22)).toBe('57');
    const detail = await env.service.get(env.actor(), document.id);
    expect(detail.timeline.map((event) => [event.kind, event.result, event.sequence])).toEqual([['emissao', 'sucesso', 1]]);
    const calls = await asApp(companyA, () => app.query("SELECT operation, outcome, type FROM fiscal_audit_events WHERE document_id = $1", [document.id]));
    expect(calls.rows).toEqual([{ operation: 'issue', outcome: 'success', type: 'cte' }]);
    const list = await env.service.list(env.actor(), { type: 'cte' });
    expect(list.items.map((item) => item.id)).toContain(document.id);
  });

  it('R27: o que o cliente paga, com CBS e IBS por fora, é gravado e lido; sem cobrança por fora a coluna fica nula e o campo não aparece', async () => {
    const env = setup(companyA);
    const totals = { documentCents: 92_072, payableCents: 100_000, withheldCents: 0, expectedNetCents: 100_000 };
    const composer: FiscalDocumentComposer = { compose: async (tx, input) => ({ ...await env.composer.compose(tx, input), totals }) };
    const service = new FiscalIssuanceService({ releaseGates: gatesBeforeReform, backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(env.provider), quota: fakeQuota(), clock: { now: () => new Date() } });
    const issued = await service.issue(env.actor(), { origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: companyA.establishmentId, previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-r27-b2-${randomUUID()}` });
    expect(issued.document.totals).toEqual(totals);
    expect((await service.get(env.actor(), issued.document.id)).totals).toEqual(totals);
    const plain = await env.issue(randomUUID());
    expect((await env.service.get(env.actor(), plain.document.id)).totals).not.toHaveProperty('payableCents');
    const saved = await asApp(companyA, () => app.query('SELECT id::text AS id, payable_cents::int AS paga FROM fiscal_documents WHERE id = ANY ($1::uuid[])', [[issued.document.id, plain.document.id]]));
    expect(Object.fromEntries(saved.rows.map((row: { id: string; paga: number | null }) => [row.id, row.paga]))).toEqual({ [issued.document.id]: 100_000, [plain.document.id]: null });
  });

  it('situação incerta → reconsulta no Postgres resolve sem reemitir; agenda limpa', async () => {
    const env = setup(companyA);
    env.provider.issueScript = () => outcome('situacao_incerta');
    const { document } = await env.issue(randomUUID());
    expect(document.status).toBe('situacao_incerta');
    expect(document.recheck.nextCheckAt).not.toBeNull();
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type, 11);
    const refreshed = await env.service.refresh(env.actor('contador-1'), document.id);
    expect(refreshed).toMatchObject({ status: 'autorizada', recheck: { nextCheckAt: null } });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('empresa B não lê nota nem evento da A', async () => {
    const env = setup(companyA);
    const { document } = await env.issue(randomUUID());
    const fromB = setup(companyB);
    const error = await fromB.service.get(fromB.actor(), document.id).then(() => null, (failure: { code?: string }) => failure.code);
    expect(error).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    const rows = await asApp(companyB, async () => ({
      documents: (await app.query('SELECT count(*)::int AS n FROM fiscal_documents WHERE id = $1', [document.id])).rows[0].n,
      events: (await app.query('SELECT count(*)::int AS n FROM fiscal_document_events WHERE document_id = $1', [document.id])).rows[0].n,
    }));
    expect(rows).toEqual({ documents: 0, events: 0 });
  });

  it('duas emissões concorrentes da mesma origem → uma viva; a outra 409 com o id', async () => {
    const env = setup(companyA);
    const origin = randomUUID();
    env.provider.issueScript = () => outcome('processando');
    const results = await Promise.allSettled([env.issue(origin), env.issue(origin), env.issue(origin)]);
    const fulfilled = results.filter((item) => item.status === 'fulfilled');
    const rejected = results.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected.map((item) => (item.reason as { code?: string }).code)).toEqual(['FISCAL_DOCUMENT_ALREADY_ISSUED', 'FISCAL_DOCUMENT_ALREADY_ISSUED']);
    const live = await asApp(companyA, () => app.query(
      "SELECT count(*)::int AS n FROM fiscal_documents WHERE origin_id = $1 AND canonical_status = ANY (ARRAY['enviando','processando','autorizada','situacao_incerta'])", [origin]));
    expect(live.rows[0].n).toBe(1);
    expect(env.provider.issued).toHaveLength(1);
  });

  it('banco recusa: produção com simulador, autorizada sem protocolo, transição proibida, caminho antigo, apagar e mudar identidade', async () => {
    const env = setup(companyA);
    env.provider.issueScript = () => outcome('processando');
    const { document } = await env.issue(randomUUID());
    const update = (set: string, values: unknown[] = []) => asApp(companyA, () => app.query(`UPDATE fiscal_documents SET ${set} WHERE id = $1`, [document.id, ...values]));

    expect(await pgFailure(update("environment = 'producao', row_version = row_version + 1"))).toMatchObject({ code: '42501' });
    const insertProductionSimulator = await pgFailure(asApp(companyA, () => app.query(
      `INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status, provider_http_status,
         created_by, created_at, updated_at, provider_id, model_version, establishment_id, environment, authority, purpose, origin_kind, origin_id, origin_owner_id,
         attempt, canonical_status, fact_date, calculation_id, document_cents, withheld_cents, expected_net_cents, preview_hash)
       SELECT gen_random_uuid(), tenant_id, company_id, 'nfe', 'ref' || substr(md5(random()::text), 1, 20), repeat('a', 63) || '1', repeat('b', 64), 'enviando', 0,
         'teste', now(), now(), 'open_notas_br', 2, establishment_id, 'producao', 'simulador', 'normal', 'manual', $2, 'teste', 1, 'enviando', fact_date,
         calculation_id, 1, 0, 1, repeat('c', 64)
         FROM fiscal_documents WHERE id = $1`, [document.id, randomUUID()])));
    expect(insertProductionSimulator).toMatchObject({ code: '23514', constraint: 'fiscal_documents_environment_check' });

    const noProof = await pgFailure(update("canonical_status = 'autorizada', row_version = row_version + 1, access_key = $2", [syntheticAccessKey('55', 3)]));
    expect(noProof?.message).toContain('FISCAL_AUTHORIZATION_PROOF_MISSING');
    const legacyWrite = await pgFailure(update("provider_status = 'autorizado'"));
    expect(legacyWrite?.message).toContain('FISCAL_DOCUMENT_V2_LEGACY_WRITE');
    const identity = await pgFailure(update("origin_id = 'outra-origem', row_version = row_version + 1"));
    expect(identity?.message).toContain('FISCAL_DOCUMENT_IMMUTABLE');
    const removal = await pgFailure(asApp(companyA, () => app.query('DELETE FROM fiscal_documents WHERE id = $1', [document.id])));
    expect(removal?.message).toContain('FISCAL_DOCUMENT_V2_IMMUTABLE');

    // Autorizada com prova (pela máquina) e depois a volta para rejeitada é recusada pelo gatilho.
    const proof = authorizedOutcome('nfe', 21);
    await asApp(companyA, () => app.query(
      "UPDATE fiscal_documents SET canonical_status = 'autorizada', row_version = row_version + 1, access_key = $2, protocol = $3, authority_status_code = '100' WHERE id = $1",
      [document.id, proof.accessKey, proof.protocol]), true);
    const back = await pgFailure(update("canonical_status = 'rejeitada', row_version = row_version + 1, access_key = NULL, protocol = NULL, authority_status_code = NULL"));
    expect(back?.message).toContain('FISCAL_TRANSITION_FORBIDDEN');
    const changeProof = await pgFailure(update("protocol = '900000000000099', row_version = row_version + 1"));
    expect(changeProof?.message).toContain('FISCAL_AUTHORIZATION_PROOF_IMMUTABLE');
  });

  it('fiscal_document_events recusa UPDATE e DELETE (só-inserção), até para o migrador', async () => {
    const env = setup(companyA);
    const { document } = await env.issue(randomUUID());
    const asAppUpdate = await pgFailure(asApp(companyA, () => app.query("UPDATE fiscal_document_events SET message = 'x' WHERE document_id = $1", [document.id])));
    expect(asAppUpdate?.code).toBe('42501');
    const asAppDelete = await pgFailure(asApp(companyA, () => app.query('DELETE FROM fiscal_document_events WHERE document_id = $1', [document.id])));
    expect(asAppDelete?.code).toBe('42501');
    const asMigrator = await pgFailure(admin.query("UPDATE fiscal_document_events SET message = 'x' WHERE document_id = $1", [document.id]));
    expect(asMigrator?.message).toContain('DZ23_FISCAL_APPEND_ONLY');
  });

  it('vendedor "só os seus" lista só as notas das próprias vendas (dono da origem) no Postgres', async () => {
    const own = randomUUID();
    const other = randomUUID();
    const env = setup(companyA, { [own]: 'vendedor-1', [other]: 'vendedor-2' });
    const mine = await env.issue(own);
    await env.issue(other);
    const list = await env.service.list(env.actor('vendedor-1', true), {});
    expect(list.items.map((item) => item.id)).toEqual([mine.document.id]);
    expect(list.total).toBe(1);
  });

  it('nota do caminho antigo (gravada antes do corte da F4-L1, model_version 1) recebe o estado canônico pelo mapeamento', async () => {
    const key = syntheticAccessKey('55', 31);
    // F4-L1: o banco recusa inserir pelo caminho antigo; a linha "de antes do corte" entra pelo migrador com só o gatilho do
    // corte desligado na transação (o gatilho de guarda, que faz o mapeamento, roda normalmente).
    const legacy = (status: string, response: Record<string, unknown>) => asPreCutLegacy(admin, async () => {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status,
           provider_http_status, provider_response, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, 'nfe', $4, $5, repeat('b', 64), $6, 200, $7::jsonb, 'usuario-legado', now(), now())`,
        [id, companyA.tenantId, companyA.companyId, `legado${id.replace(/-/gu, '').slice(0, 20)}`, id.replace(/-/gu, '').padEnd(64, '0'), status, JSON.stringify(response)]);
      const row = await admin.query(`SELECT model_version, canonical_status, origin_kind, origin_id, origin_owner_id, establishment_id::text AS establishment_id,
           access_key, protocol FROM fiscal_documents WHERE id = $1`, [id]);
      return row.rows[0];
    });
    expect(await legacy('autorizado', { status: 'autorizado', chave_nfe: `NFe${key}`, protocolo: '135260000000031', status_sefaz: '100' })).toMatchObject({
      model_version: 1, canonical_status: 'autorizada', origin_kind: 'manual', origin_owner_id: 'usuario-legado', establishment_id: companyA.establishmentId,
      access_key: key, protocol: '135260000000031',
    });
    expect(await legacy('autorizado', { status: 'autorizado', chave_nfe: `NFe${key}` })).toMatchObject({ canonical_status: 'situacao_incerta', access_key: null });
    expect(await legacy('accepted', {})).toMatchObject({ canonical_status: 'situacao_incerta' });
    expect(await legacy('cancelado', { status: 'cancelado', chave_nfe: `NFe${key}`, protocolo: '135260000000031' }))
      .toMatchObject({ canonical_status: 'cancelamento_pendente' });
    expect(await legacy('erro_autorizacao', { status: 'erro_autorizacao', status_sefaz: '539' })).toMatchObject({ canonical_status: 'situacao_incerta' });
    expect(await legacy('erro_autorizacao', { status: 'erro_autorizacao', status_sefaz: '225' })).toMatchObject({ canonical_status: 'rejeitada' });
    expect(await legacy('submitting', {})).toMatchObject({ canonical_status: 'enviando' });
  });
});
