import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalNumberVoidService, postgresNumberVoidBackend, seriesGapsFromProvider } from '../api/src/fiscal/events/void-numbers.index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { voidFakeProvider, voidProtocol, voidRegistered, voidRejected, voidWithoutProtocol } from './helpers/fiscal-number-void-fakes.js';
import { authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, syntheticAccessKey } from './helpers/fiscal-issuance-fakes.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { NumberVoidActorContext, NumberVoidAuditEvent } from '../api/src/fiscal/events/void-numbers.index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-E3 no Postgres real (banco descartável dz23_f4_e3, todas as migrações da pasta, inclusive a 20261210000700):
 *   - o fluxo grava a inutilização (faixa, série, modelo, provedor, ambiente, protocolo, prova resumida) e a trilha;
 *   - a faixa com nota viva é recusada pelo serviço E pelo gatilho do banco; faixa sobreposta também (inclusive duas chamadas
 *     ao mesmo tempo, sob trava); a recusada pela autoridade e a não enviada devolvem a faixa;
 *   - idempotência pelo banco (mesma chave = mesma inutilização; clique duplo = uma linha e uma chamada ao emissor… ou duas ao
 *     emissor idempotente, uma linha) e RLS (a empresa B não vê a inutilização da A nem usa o estabelecimento dela);
 *   - UPDATE recusado depois de homologada (e nos campos que não mudam), DELETE/TRUNCATE recusados, protocolo de 15 dígitos
 *     só na homologada.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const JUST = 'Numeração SINTETICA pulada por falha de energia no caixa';
type Scope = { tenantId: string; companyId: string; establishmentId: string };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

describeWithDatabase('F4-E3: inutilização de numeração no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string; hint?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message, hint: failure.hint }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-E3', 'active')",
      [companyId, tenantId, `company-f4e3-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-e3') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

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

  let docSeq = 0;
  let keySeq = 0;
  function setup(scope: Scope) {
    const clock = { now: () => new Date() };
    const provider = voidFakeProvider();
    const providers = fakeResolver(provider);
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers, quota: fakeQuota(), clock,
    });
    const audits: NumberVoidAuditEvent[] = [];
    const service = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers, clock, gaps: seriesGapsFromProvider });
    const actor = (actorId = 'dono-1'): NumberVoidActorContext => ({
      tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly: false, audit: async (event) => { audits.push(event); },
    });
    const issueNumber = async (number: number, type: 'nfe' | 'nfce' = 'nfe', series = '1') => {
      provider.issueScript = (_reference, kind) => authorizedOutcome(kind, number, { series });
      const ctx: FiscalActorContext = { tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
      return (await issuance.issue(ctx, {
        origin: { kind: 'manual', id: randomUUID() }, type, establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
        idempotencyKey: `chave-e3-integracao-${randomUUID()}-${++docSeq}`,
      })).document;
    };
    const request = (overrides: Record<string, unknown> = {}) => ({ establishmentId: scope.establishmentId, type: 'nfe' as const, series: '1', from: 10, to: 12, ...overrides });
    const voidIt = async (overrides: Record<string, unknown> = {}, idempotencyKey?: string) => {
      const base = request(overrides);
      const preview = await service.preview(actor(), base);
      return service.voidRange(actor(), { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: idempotencyKey ?? `chave-e3-inutilizacao-${randomUUID()}-${++keySeq}` });
    };
    return { provider, issuance, service, issueNumber, request, voidIt, actor, audits };
  }

  const voids = async (companyId: string) => (await admin.query(
    `SELECT model, series, number_from, number_to, state, protocol, origin, provider_id, environment, justification, proof, rejection_code, requested_by
       FROM fiscal_number_voids WHERE company_id = $1 ORDER BY number_from, created_at`, [companyId])).rows;

  /** INSERT direto (como o app, com a RLS da empresa) para exercitar o gatilho sem passar pelo serviço. */
  const insertRaw = (scope: Scope, overrides: Record<string, unknown> = {}, commit = false) => {
    const row = {
      model: '55', series: '1', from: 10, to: 12, state: 'pendente', environment: 'simulacao', key: randomUUID(), ...overrides,
    };
    return asApp(scope, () => app.query(
      `INSERT INTO fiscal_number_voids (tenant_id, company_id, establishment_id, model, series, number_from, number_to, justification, origin, provider_id, environment,
          idempotency_key_hash, request_hash, state, requested_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pedido_dono', 'open_notas_br', $9, $10, $10, $11, 'teste') RETURNING id::text AS id`,
      [scope.tenantId, scope.companyId, scope.establishmentId, row.model, row.series, row.from, row.to, JUST, row.environment, hash(String(row.key)), row.state]), commit);
  };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-E3', 'active')", [tenantId, `tenant-f4e3-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    const tables = ['fiscal_number_voids', 'fiscal_document_files', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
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

  it('fluxo: inutilização homologada grava faixa, série, modelo, provedor, ambiente, protocolo e a prova resumida; NFC-e usa o 65', async () => {
    const env = setup(companyA);
    const result = await env.voidIt({ from: 1, to: 3 });
    expect(result).toMatchObject({ state: 'homologada', protocol: voidProtocol(1), model: '55', type: 'nfe', series: '1', from: 1, to: 3, count: 3 });
    await env.voidIt({ type: 'nfce', series: '2', from: 5, to: 5 });
    const rows = await voids(companyA.companyId);
    expect(rows.map((row) => [row.model, row.series, row.number_from, row.number_to, row.state, row.origin, row.provider_id, row.environment, row.requested_by]))
      .toEqual([['55', '1', 1, 3, 'homologada', 'pedido_dono', 'open_notas_br', 'simulacao', 'dono-1'], ['65', '2', 5, 5, 'homologada', 'pedido_dono', 'open_notas_br', 'simulacao', 'dono-1']]);
    expect(rows[0].protocol).toBe(voidProtocol(1));
    expect(rows[0].proof).toMatchObject({ cStat: '102', nProt: voidProtocol(1) });
    expect(rows[0].justification).toBe(JUST);
    expect(env.audits.map((event) => event.action)).toEqual(['fiscal.void.request', 'fiscal.void.result', 'fiscal.void.request', 'fiscal.void.result']);
    // Sobrevive à leitura pela API do serviço (histórico).
    expect((await env.service.list(env.actor())).items.map((item) => item.from)).toEqual(expect.arrayContaining([1, 5]));
  });

  it('faixa com nota viva: o serviço recusa (409) e o gatilho do banco também; rejeitada não conta; outra série ou modelo não colidem', async () => {
    const env = setup(companyA);
    await env.issueNumber(111, 'nfe', '3');
    const preview = await env.service.preview(env.actor(), env.request({ series: '3', from: 110, to: 112 }));
    expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_VOID_RANGE_HAS_DOCUMENT', liveNumbers: [111] });
    const error = await env.voidIt({ series: '3', from: 110, to: 112 }).then(() => null, (failure: { code?: string }) => failure.code);
    expect(error).toBe('FISCAL_VOID_RANGE_HAS_DOCUMENT');
    expect(env.provider.voidCalls).toHaveLength(0);
    // O gatilho do banco recusa o INSERT direto, mesmo sem passar pelo serviço (e a faixa vizinha entra).
    const direct = await pgFailure(insertRaw(companyA, { series: '3', from: 111, to: 111 }));
    expect(direct?.hint).toBe('DZ23_VOID_RANGE_HAS_DOCUMENT');
    expect(await insertRaw(companyA, { series: '3', from: 112, to: 113 })).toBeDefined();
    expect(await pgFailure(insertRaw(companyA, { series: '3', model: '65', from: 111, to: 111 }))).toBeNull(); // NFC-e: outro modelo
    expect(await pgFailure(insertRaw(companyA, { series: '4', from: 111, to: 111 }))).toBeNull(); // outra série
    expect(await pgFailure(insertRaw(companyA, { series: '3', from: 111, to: 111, environment: 'producao' }))).toBeNull(); // outro ambiente
    // Série com zeros à esquerda é recusada pelo CHECK (a série é gravada normalizada).
    expect((await pgFailure(insertRaw(companyA, { series: '003', from: 300, to: 300 })))?.constraint).toBe('fiscal_number_voids_series_check');
  });

  it('FIX-DS-B (B-08): nota do caminho ANTIGO (model_version 1) com número na faixa também bloqueia — no serviço e no gatilho do banco', async () => {
    // Linha antiga autorizada em homologação: o carimbo da 000550 põe a matriz, o ambiente, o estado canônico, o número e a série.
    // F4-L1: nota de antes do corte (o banco recusa inserir pelo caminho antigo): o migrador grava com só o gatilho do corte
    // desligado na transação.
    const id = randomUUID();
    await asPreCutLegacy(admin, () => admin.query(
      `INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status,
         provider_http_status, provider_response, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'nfe', $4, $5, repeat('b', 64), 'autorizado', 200, $6::jsonb, 'usuario-legado', now(), now())`,
      [id, companyA.tenantId, companyA.companyId, `legado${id.replace(/-/gu, '').slice(0, 20)}`, id.replace(/-/gu, '').padEnd(64, '0'), JSON.stringify({
        status: 'autorizado', chave_nfe: `NFe${syntheticAccessKey('55', 61)}`, protocolo: '135260000000061', status_sefaz: '100', numero: '121', serie: '6',
        protocolo_nota_fiscal: { ambiente: '2' },
      })]));
    const legacy = (await admin.query('SELECT model_version, canonical_status, environment, number, series FROM fiscal_documents WHERE id = $1', [id])).rows[0];
    expect(legacy).toMatchObject({ model_version: 1, canonical_status: 'autorizada', environment: 'homologacao', number: '121', series: '6' });
    const provider = voidFakeProvider();
    const service = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers: fakeResolver(provider, 'homologacao'), clock: { now: () => new Date() } });
    const actor: NumberVoidActorContext = { tenantId: companyA.tenantId, companyId: companyA.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const preview = await service.preview(actor, { establishmentId: companyA.establishmentId, type: 'nfe', series: '6', from: 120, to: 122 });
    expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_VOID_RANGE_HAS_DOCUMENT', liveNumbers: [121] });
    expect((await pgFailure(insertRaw(companyA, { series: '6', from: 121, to: 121, environment: 'homologacao' })))?.hint).toBe('DZ23_VOID_RANGE_HAS_DOCUMENT');
    expect(await pgFailure(insertRaw(companyA, { series: '6', from: 122, to: 122, environment: 'homologacao' }))).toBeNull();
    expect(provider.voidCalls).toHaveLength(0);
  });

  it('FIX-DS-B (B-02): rotina inutilizacao-pendente no PostgreSQL — só a pendente parada há mais de 2 min; consulta, homologa e grava a trilha do sistema', async () => {
    const env = setup(companyA);
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const pending = await env.voidIt({ series: '11', from: 1, to: 2 });
    expect(pending.state).toBe('pendente');
    const consults: unknown[] = [];
    Object.assign(env.provider, {
      consultVoidNumbers: async (_ctx: unknown, req: { from: number }) => {
        consults.push(req);
        return req.from === 1 ? voidRegistered(21) : null;
      },
    });
    const audits: Array<{ action: string; recordId: string }> = [];
    const audit = async (_scope: unknown, event: NumberVoidAuditEvent) => { audits.push({ action: event.action, recordId: event.recordId }); };
    const scope = { tenantId: companyA.tenantId, companyId: companyA.companyId };
    // Logo depois do pedido: ainda não é da rotina.
    const now = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers: fakeResolver(env.provider), clock: { now: () => new Date() } });
    expect(await now.reconcilePending(scope, { audit })).toMatchObject({ processed: 0 });
    const later = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers: fakeResolver(env.provider), clock: { now: () => new Date(Date.now() + 5 * 60_000) } });
    const report = await later.reconcilePending(scope, { audit });
    expect(report).toMatchObject({ concluded: 1, failed: 0 });
    expect(consults).toHaveLength(1);
    const rows = (await voids(companyA.companyId)).filter((row) => row.series === '11');
    expect(rows.map((row) => [row.state, row.protocol])).toEqual([['homologada', voidProtocol(21)]]);
    expect(audits).toEqual([{ action: 'fiscal.void.result', recordId: pending.id }]);
    expect(env.provider.voidCalls).toHaveLength(1);
  });

  it('faixa sobreposta: serviço (409) e gatilho do banco; vizinha passa; duas chamadas ao mesmo tempo (chaves diferentes) → só uma entra', async () => {
    const env = setup(companyA);
    expect((await env.voidIt({ series: '5', from: 10, to: 20 })).state).toBe('homologada');
    for (const [from, to] of [[20, 25], [1, 10], [12, 14], [5, 30]] as const) {
      const code = await env.voidIt({ series: '5', from, to }).then(() => null, (failure: { code?: string }) => failure.code);
      expect(code, `${from}-${to}`).toBe('FISCAL_VOID_RANGE_OVERLAP');
    }
    expect((await pgFailure(insertRaw(companyA, { series: '5', from: 15, to: 16 })))?.hint).toBe('DZ23_VOID_RANGE_OVERLAP');
    expect(await insertRaw(companyA, { series: '5', from: 21, to: 22 })).toBeDefined();
    // Concorrência: a trava do gatilho serializa; só uma das duas passa (a outra vem como sobreposição ou prévia velha).
    const preview = await env.service.preview(env.actor(), env.request({ series: '6', from: 100, to: 110 }));
    const input = (key: string, from: number, to: number) => ({ ...env.request({ series: '6', from, to }), justification: JUST, previewHash: preview.previewHash!, idempotencyKey: key });
    const settled = await Promise.allSettled([
      env.service.voidRange(env.actor(), input(`chave-e3-concorrente-a-${randomUUID()}`, 100, 110)),
      env.service.voidRange(env.actor(), input(`chave-e3-concorrente-b-${randomUUID()}`, 100, 110)),
    ]);
    expect(settled.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((item) => item.status === 'rejected').map((item) => (item as PromiseRejectedResult).reason.code).every((code) => ['FISCAL_VOID_RANGE_OVERLAP', 'FISCAL_VOID_PREVIEW_STALE'].includes(code))).toBe(true);
    expect((await voids(companyA.companyId)).filter((row) => row.series === '6')).toHaveLength(1);
  });

  it('mesma chave = mesma inutilização (uma linha); clique duplo concorrente também; chave reusada com outro pedido = conflito', async () => {
    const env = setup(companyA);
    const key = `chave-e3-repetida-${randomUUID()}`;
    const first = await env.voidIt({ series: '7', from: 1, to: 2 }, key);
    const again = await env.voidIt({ series: '7', from: 1, to: 2 }, key);
    expect(again).toEqual(first);
    expect((await voids(companyA.companyId)).filter((row) => row.series === '7')).toHaveLength(1);
    const preview = await env.service.preview(env.actor(), env.request({ series: '7', from: 50, to: 51 }));
    const double = { ...env.request({ series: '7', from: 50, to: 51 }), justification: JUST, previewHash: preview.previewHash!, idempotencyKey: `chave-e3-duplo-${randomUUID()}` };
    const [a, b] = await Promise.all([env.service.voidRange(env.actor(), double), env.service.voidRange(env.actor(), double)]);
    expect(a.id).toBe(b.id);
    expect((await voids(companyA.companyId)).filter((row) => row.series === '7')).toHaveLength(2);
    const reused = await env.voidIt({ series: '7', from: 60, to: 61 }, key).then(() => null, (failure: { code?: string }) => failure.code);
    expect(reused).toBe('FISCAL_VOID_IDEMPOTENCY_CONFLICT');
  });

  it('sem protocolo = pendente (sem protocolo gravado, faixa ocupada); a mesma chave conclui; recusa e não enviada devolvem a faixa', async () => {
    const env = setup(companyA);
    env.provider.voidScript = () => voidWithoutProtocol();
    const key = `chave-e3-pendente-${randomUUID()}`;
    const pending = await env.voidIt({ series: '8', from: 1, to: 2 }, key);
    expect(pending).toMatchObject({ state: 'pendente', protocol: null });
    expect((await voids(companyA.companyId)).filter((row) => row.series === '8').map((row) => [row.state, row.protocol])).toEqual([['pendente', null]]);
    expect(await env.voidIt({ series: '8', from: 2, to: 3 }).then(() => null, (failure: { code?: string }) => failure.code)).toBe('FISCAL_VOID_RANGE_OVERLAP');
    env.provider.voidScript = () => undefined;
    expect((await env.voidIt({ series: '8', from: 1, to: 2 }, key))).toMatchObject({ id: pending.id, state: 'homologada' });
    // Recusa da autoridade.
    env.provider.voidScript = () => voidRejected('256', 'Rejeição SINTETICO: Numeração já inutilizada');
    expect(await env.voidIt({ series: '8', from: 10, to: 11 }).then(() => null, (failure: { code?: string }) => failure.code)).toBe('FISCAL_VOID_REJECTED');
    env.provider.voidScript = () => undefined;
    expect((await env.voidIt({ series: '8', from: 10, to: 12 })).state).toBe('homologada');
    expect((await voids(companyA.companyId)).filter((row) => row.series === '8').map((row) => [row.number_from, row.number_to, row.state, row.rejection_code]))
      .toEqual([[1, 2, 'homologada', null], [10, 11, 'rejeitada', '256'], [10, 12, 'homologada', null]]);
    // Não enviada: o pedido não saiu; a mesma chave tenta de novo.
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const retryKey = `chave-e3-nao-enviada-${randomUUID()}`;
    const failed = await env.voidIt({ series: '8', from: 20, to: 21 }, retryKey).then(() => null, (failure: { code?: string }) => failure.code);
    expect(failed).toBe('FISCAL_VOID_NOT_SENT');
    expect((await voids(companyA.companyId)).filter((row) => row.number_from === 20).map((row) => row.state)).toEqual(['nao_enviada']);
    env.provider.voidScript = () => undefined;
    expect(await env.voidIt({ series: '8', from: 20, to: 21 }, retryKey)).toMatchObject({ state: 'homologada' });
    expect((await voids(companyA.companyId)).filter((row) => row.number_from === 20).map((row) => row.state)).toEqual(['homologada']);
  });

  it('empresa B não vê a inutilização da A nem usa o estabelecimento dela; a RLS esconde a linha', async () => {
    const envA = setup(companyA);
    const envB = setup(companyB);
    await envA.voidIt({ series: '9', from: 1, to: 5 });
    expect((await envB.service.list(envB.actor())).total).toBe(0);
    expect(await envB.service.preview(envB.actor(), envB.request({ establishmentId: companyA.establishmentId })).then(() => null, (failure: { code?: string }) => failure.code))
      .toBe('FISCAL_VOID_ESTABLISHMENT_NOT_FOUND');
    // Mesma faixa na empresa B passa (a numeração de cada empresa é uma).
    expect((await envB.voidIt({ series: '9', from: 1, to: 5 })).state).toBe('homologada');
    const seenByB = await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS total FROM public.fiscal_number_voids WHERE series = $1', ['9'])).rows[0].total);
    expect(seenByB).toBe(1);
    const seenByA = await asApp(companyA, async () => (await app.query('SELECT count(*)::int AS total FROM public.fiscal_number_voids WHERE series = $1', ['9'])).rows[0].total);
    expect(seenByA).toBe(1);
    // INSERT de B com o estabelecimento da A: a FK composta recusa; INSERT com o escopo da A estando na sessão da B: a política recusa.
    const crossEstablishment = await pgFailure(asApp(companyB, () => app.query(
      `INSERT INTO fiscal_number_voids (tenant_id, company_id, establishment_id, model, series, number_from, number_to, justification, origin, provider_id, environment,
          idempotency_key_hash, request_hash, state, requested_by)
       VALUES ($1, $2, $3, '55', '1', 1, 1, $4, 'pedido_dono', 'open_notas_br', 'simulacao', $5, $5, 'pendente', 'teste')`,
      [companyB.tenantId, companyB.companyId, companyA.establishmentId, JUST, hash('cruzado')])));
    expect(crossEstablishment?.constraint).toBe('fiscal_number_voids_establishment_fkey');
    const crossCompany = await pgFailure(asApp(companyB, () => app.query(
      `INSERT INTO fiscal_number_voids (tenant_id, company_id, establishment_id, model, series, number_from, number_to, justification, origin, provider_id, environment,
          idempotency_key_hash, request_hash, state, requested_by)
       VALUES ($1, $2, $3, '55', '1', 1, 1, $4, 'pedido_dono', 'open_notas_br', 'simulacao', $5, $5, 'pendente', 'teste')`,
      [companyA.tenantId, companyA.companyId, companyA.establishmentId, JUST, hash('cruzado-2')])));
    expect(crossCompany).not.toBeNull();
  });

  it('gatilho do banco: UPDATE recusado depois de homologada e nos campos que não mudam; protocolo só na homologada; DELETE e TRUNCATE recusados', async () => {
    const env = setup(companyA);
    const done = await env.voidIt({ series: '10', from: 1, to: 1 });
    const update = (id: string, sets: string) => asApp(companyA, () => app.query(`UPDATE fiscal_number_voids SET ${sets} WHERE id = '${id}'`));
    // Depois de homologada a linha não muda mais.
    expect((await pgFailure(update(done.id, "state = 'rejeitada', protocol = NULL, registered_at = NULL, proof = NULL, rejection_code = '1'")))?.hint).toBe('DZ23_VOID_TRANSITION_FORBIDDEN');
    expect((await pgFailure(update(done.id, "protocol = '899999999999999'")))?.code).toBeDefined();
    expect((await pgFailure(update(done.id, 'number_to = 2')))?.hint).toBe('DZ23_VOID_KEY_IMMUTABLE');
    expect((await pgFailure(update(done.id, "justification = 'Outra justificativa SINTETICA qualquer'")))?.hint).toBe('DZ23_VOID_KEY_IMMUTABLE');
    expect((await pgFailure(update(done.id, "series = '11'")))?.hint).toBe('DZ23_VOID_KEY_IMMUTABLE');
    expect((await pgFailure(update(done.id, "requested_by = 'outra-pessoa'")))?.hint).toBe('DZ23_VOID_KEY_IMMUTABLE');
    expect((await pgFailure(asApp(companyA, () => app.query(`DELETE FROM fiscal_number_voids WHERE id = '${done.id}'`))))?.code).toBe('42501');
    expect((await pgFailure(admin.query('TRUNCATE public.fiscal_number_voids')))?.code).toBeDefined();
    // INSERT já homologada (sem passar pelo emissor) é recusado.
    expect((await pgFailure(insertRaw(companyA, { series: '12', from: 1, to: 1, state: 'homologada' })))?.hint).toBe('DZ23_VOID_STATE_INVALID');
    // Pendente: "homologada" sem protocolo de 15 dígitos viola a prova exigida; com protocolo malformado também.
    const pendingId = (await insertRaw(companyA, { series: '12', from: 5, to: 6 }, true)).rows[0].id as string;
    expect((await pgFailure(update(pendingId, "state = 'homologada', concluded_at = now()")))?.constraint).toBe('fiscal_number_voids_proof_check');
    expect((await pgFailure(update(pendingId, "state = 'homologada', protocol = '12345', registered_at = now(), concluded_at = now()")))?.constraint).toBe('fiscal_number_voids_proof_check');
    expect((await pgFailure(update(pendingId, "state = 'rejeitada', concluded_at = now()")))?.constraint).toBe('fiscal_number_voids_rejection_check');
    // Protocolo de 15 dígitos fora da homologada também é recusado.
    expect((await pgFailure(update(pendingId, "state = 'nao_enviada', protocol = '899999999999999', concluded_at = now()")))?.constraint).toBe('fiscal_number_voids_proof_check');
    // Faixa e justificativa fora dos limites da fonte.
    expect((await pgFailure(insertRaw(companyA, { series: '13', from: 5, to: 4 })))?.constraint).toBe('fiscal_number_voids_range_check');
    expect((await pgFailure(insertRaw(companyA, { series: '13', from: 1, to: 1_000_000_000 })))?.constraint).toBe('fiscal_number_voids_range_check');
    expect((await pgFailure(asApp(companyA, () => app.query(
      `INSERT INTO fiscal_number_voids (tenant_id, company_id, establishment_id, model, series, number_from, number_to, justification, origin, provider_id, environment,
          idempotency_key_hash, request_hash, state, requested_by)
       VALUES ($1, $2, $3, '55', '15', 1, 1, 'curta', 'pedido_dono', 'open_notas_br', 'simulacao', $4, $4, 'pendente', 'teste')`,
      [companyA.tenantId, companyA.companyId, companyA.establishmentId, hash('curta')]))))?.constraint).toBe('fiscal_number_voids_justification_check');
    expect((await pgFailure(insertRaw(companyA, { model: '57', series: '14' })))?.constraint).toBe('fiscal_number_voids_model_check');
    // Pendente → não enviada → pendente (a mesma chave tenta de novo) e a faixa continua protegida na volta.
    await asApp(companyA, () => app.query(`UPDATE fiscal_number_voids SET state = 'nao_enviada', concluded_at = now() WHERE id = '${pendingId}'`), true);
    expect(await insertRaw(companyA, { series: '12', from: 5, to: 6 })).toBeDefined(); // rolled back; a faixa estava livre na nao_enviada
    const taken = (await insertRaw(companyA, { series: '12', from: 6, to: 7 }, true)).rows[0].id as string;
    expect(taken).toBeDefined();
    expect((await pgFailure(asApp(companyA, () => app.query(`UPDATE fiscal_number_voids SET state = 'pendente', concluded_at = NULL WHERE id = '${pendingId}'`))))?.hint).toBe('DZ23_VOID_RANGE_OVERLAP');
  });
});
