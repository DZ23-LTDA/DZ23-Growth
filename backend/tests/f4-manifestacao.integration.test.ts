import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import {
  FiscalManifestationService,
  FiscalReceivedService,
  RECEIVED_MIN_INTERVAL_MS,
  postgresFiscalManifestationBackend,
  postgresFiscalReceivedBackend,
} from '../api/src/fiscal/received/index.js';
import { validEnv } from './helpers/env.js';
import { MemoryArchiveStorage, sha256 } from './helpers/fiscal-archive-fakes.js';
import { FakeManifestSender, manifestationEventXml } from './helpers/fiscal-manifestation-fakes.js';
import { FakeReceivedClient, fakeReceivedSource, receivedItem, supplierKey } from './helpers/fiscal-received-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ManifestKind } from '../api/src/fiscal/providers/index.js';
import type { ReceivedActorContext } from '../api/src/fiscal/received/index.js';

/*
 * F4-F2 no Postgres real (banco descartável dz23_f4_f2, todas as migrações até a 20261210000800):
 *   - a manifestação registrada grava a linha só-inserção com o protocolo, muda a nota recebida e guarda o XML do evento
 *     em fiscal_document_files (xml_evento + received_id + event_id), carimbado pelo recebido;
 *   - o banco recusa: UPDATE/DELETE na manifestação; conclusiva por "sistema"; "registrado" sem protocolo; a mesma
 *     sequência registrada duas vezes; o XML de evento apontando para manifestação de outra nota;
 *   - alerta de prazo uma vez cada (UNIQUE); ciência automática padrão desligada;
 *   - RLS: a empresa B não lê a manifestação nem os alertas da A.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; matriz: string };

describeWithDatabase('F4-F2: manifestação do destinatário no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-F2', 'active')",
      [companyId, tenantId, `company-f4f2-${companyId}`]);
    const matriz = (await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-f2') RETURNING id::text AS id`, [tenantId, companyId, cnpj])).rows[0]!.id;
    return { tenantId, companyId, matriz };
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query('ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  function setup(scope: Scope) {
    const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
    const receivedBackend = postgresFiscalReceivedBackend(database);
    const storage = new MemoryArchiveStorage(clock);
    const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage, clock, received: receivedBackend.archivePort });
    const client = new FakeReceivedClient();
    const capture = new FiscalReceivedService({ backend: receivedBackend, source: fakeReceivedSource(client), archive, clock, storage });
    const sender = new FakeManifestSender();
    const service = new FiscalManifestationService({ backend: postgresFiscalManifestationBackend(database), sender, clock, storage });
    const ctx = (actorKind: 'pessoa' | 'sistema' = 'pessoa'): ReceivedActorContext => ({
      tenantId: scope.tenantId, companyId: scope.companyId, actorId: actorKind === 'pessoa' ? 'comprador-1' : 'sistema:prazos-manifestacao', actorKind, audit: async () => undefined,
    });
    async function receive(seq: number): Promise<string> {
      client.page(null, { items: [receivedItem(seq)] });
      await capture.capture(ctx(), scope.matriz);
      clock.at = new Date(clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS);
      return (await capture.list(ctx(), { search: supplierKey(seq) })).items[0]!.id;
    }
    async function manifest(receivedId: string, kind: ManifestKind, justification?: string) {
      const preview = await service.preview(ctx(), receivedId, kind);
      return service.manifest(ctx(), receivedId, { kind, previewHash: preview.previewHash, idempotencyKey: `chave-SINTETICA-${randomUUID()}`, ...(justification ? { justification } : {}) });
    }
    return { clock, storage, client, capture, sender, service, ctx, receive, manifest };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-F2', 'active')", [tenantId, `tenant-f4f2-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    const tables = ['fiscal_document_files', 'fiscal_received_manifestation_alerts', 'fiscal_received_manifestations', 'fiscal_received_settings',
      'fiscal_received_cursors', 'fiscal_received_documents'];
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

  it('manifestação registrada: linha com protocolo, nota recebida atualizada e XML do evento no arquivo fiscal', async () => {
    const env = setup(companyA);
    const id = await env.receive(51);
    const result = await env.manifest(id, 'confirmacao');
    expect(result.manifestation).toMatchObject({ kind: 'confirmacao', eventType: '210200', sequence: 1, result: 'registrado' });
    expect(result.received.manifestationStatus).toBe('confirmacao');

    const rows = await asApp(companyA, () => app.query(`SELECT kind, event_type, sequence, result, protocol, actor_kind, automatic
      FROM public.fiscal_received_manifestations WHERE received_id = $1`, [id]));
    expect(rows.rows).toEqual([{ kind: 'confirmacao', event_type: '210200', sequence: 1, result: 'registrado', protocol: result.manifestation.protocol,
      actor_kind: 'pessoa', automatic: false }]);
    const xml = manifestationEventXml({ key: supplierKey(51), kind: 'confirmacao', protocol: result.manifestation.protocol! });
    const files = await asApp(companyA, () => app.query(`SELECT kind, sha256, event_id::text AS event_id, document_id, establishment_id::text AS establishment_id,
      access_key, environment, retention_class FROM public.fiscal_document_files WHERE received_id = $1 AND kind = 'xml_evento'`, [id]));
    expect(files.rows).toEqual([{ kind: 'xml_evento', sha256: sha256(xml), event_id: result.manifestation.id, document_id: null, establishment_id: companyA.matriz,
      access_key: supplierKey(51), environment: 'simulacao', retention_class: 'nota_fiscal' }]);
    const detail = await env.capture.get(env.ctx(), id);
    expect(detail.files.map((file) => file.kind)).toEqual(['xml_evento']);

    // Só-inserção: nem o app nem o dono mudam ou apagam a manifestação.
    const update = await asApp(companyA, () => pgFailure(app.query("UPDATE public.fiscal_received_manifestations SET result = 'rejeitado' WHERE received_id = $1", [id])));
    expect(update?.code).toBe('42501');
    const remove = await asApp(companyA, () => pgFailure(app.query('DELETE FROM public.fiscal_received_manifestations WHERE received_id = $1', [id])));
    expect(remove?.code).toBe('42501');
    const ownerUpdate = await pgFailure(admin.query("UPDATE public.fiscal_received_manifestations SET result = 'rejeitado' WHERE received_id = $1", [id]));
    expect(ownerUpdate?.message).toBeTruthy();
  });

  it('FIX-DS-B (B-10): a resposta de manifestar traz o vínculo com a importação de produtos (productImportId) lido do banco', async () => {
    const scope = await company('12345678000195');
    const env = setup(scope);
    const id = await env.receive(57);
    const importId = randomUUID();
    // A tabela da importação (baseline) tem RLS forçada sem política do migrador: grava no escopo da empresa.
    const scoped = async (statement: string, values: unknown[]) => {
      await admin.query('BEGIN');
      try {
        await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
        await admin.query(statement, values);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    };
    await scoped(`INSERT INTO public.fiscal_received_product_imports (id, tenant_id, company_id, access_key, provider_id, result, created_by, created_at)
      VALUES ($1, $2, $3, $4, 'open_notas_br', '{}'::jsonb, 'teste:fix-ds-b', now())`, [importId, scope.tenantId, scope.companyId, supplierKey(57)]);
    try {
      const result = await env.manifest(id, 'confirmacao');
      expect(result.received).toMatchObject({ id, productImportId: importId, manifestationStatus: 'confirmacao' });
    } finally {
      await scoped('DELETE FROM public.fiscal_received_product_imports WHERE id = $1', [importId]);
    }
  });

  it('o banco recusa conclusiva por sistema, registrado sem protocolo, sequência repetida e XML de evento de outra nota', async () => {
    // Empresa nova por teste: o cursor das recebidas é por estabelecimento (intervalo mínimo da fonte).
    const companyA = await company('12345678000195');
    const env = setup(companyA);
    const id = await env.receive(52);
    const other = await env.receive(53);
    const done = await env.manifest(other, 'ciencia');
    const insert = (values: { kind: string; type: string; seq: number; result: string; protocol: string | null; actor: string; automatic: boolean; receivedId?: string }) =>
      asApp(companyA, () => pgFailure(app.query(`INSERT INTO public.fiscal_received_manifestations (id, tenant_id, company_id, received_id, kind, event_type, sequence,
        result, protocol, registered_at, provider_id, environment, idempotency_key_hash, request_hash, actor_id, actor_kind, automatic)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NULL THEN NULL ELSE now() END, 'open_notas_br', 'simulacao', $9, $9, 'teste', $10, $11)`,
      [companyA.tenantId, companyA.companyId, values.receivedId ?? id, values.kind, values.type, values.seq, values.result, values.protocol, 'f'.repeat(64), values.actor, values.automatic])));
    expect((await insert({ kind: 'confirmacao', type: '210200', seq: 1, result: 'registrado', protocol: '912345678901234', actor: 'sistema', automatic: false }))?.code).toBe('23514');
    expect((await insert({ kind: 'confirmacao', type: '210200', seq: 1, result: 'registrado', protocol: null, actor: 'pessoa', automatic: false }))?.code).toBe('23514');
    expect((await insert({ kind: 'confirmacao', type: '210210', seq: 1, result: 'registrado', protocol: '912345678901234', actor: 'pessoa', automatic: false }))?.code).toBe('23514');
    expect((await insert({ kind: 'ciencia', type: '210210', seq: 2, result: 'registrado', protocol: '912345678901234', actor: 'pessoa', automatic: false }))?.code).toBe('23514');
    const duplicated = await insert({ kind: 'ciencia', type: '210210', seq: 1, result: 'registrado', protocol: '912345678901235', actor: 'pessoa', automatic: false, receivedId: other });
    expect(duplicated).toMatchObject({ code: '23505' });

    // XML de evento apontando para a manifestação de OUTRA nota → FK composta recusa.
    const wrongFile = await asApp(companyA, () => pgFailure(app.query(`INSERT INTO public.fiscal_document_files
      (id, tenant_id, company_id, received_id, event_id, kind, source, environment, establishment_id, competence, object_key, content_type, size_bytes, sha256, created_by)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, 'xml_evento', 'open_notas_br', 'simulacao', $5, '2026-12', $6, 'application/xml', 10, $7, 'teste')`,
      [companyA.tenantId, companyA.companyId, id, done.manifestation.id, companyA.matriz,
        `fiscal/${companyA.tenantId}/${companyA.companyId}/2026-12/${randomUUID()}.xml`, sha256(new Uint8Array([4, 5, 6]))])));
    expect(wrongFile?.code).toBe('23503');
  });

  it('alertas de prazo uma vez cada; ciência automática padrão desligada; B não lê nada da A', async () => {
    const companyA = await company('12345678000195');
    const env = setup(companyA);
    const id = await env.receive(54);
    env.clock.at = new Date('2027-03-01T15:00:00.000Z');
    expect((await env.service.scanAlerts({ tenantId: companyA.tenantId, companyId: companyA.companyId })).created).toBeGreaterThanOrEqual(1);
    expect((await env.service.scanAlerts({ tenantId: companyA.tenantId, companyId: companyA.companyId })).created).toBe(0);
    const alerts = await env.service.alerts({ tenantId: companyA.tenantId, companyId: companyA.companyId });
    expect(alerts.filter((alert) => alert.receivedId === id).map((alert) => [alert.thresholdDays, alert.dueDate])).toEqual([[7, '2027-03-08']]);
    const repeat = await asApp(companyA, () => pgFailure(app.query(`INSERT INTO public.fiscal_received_manifestation_alerts (id, tenant_id, company_id, received_id,
      threshold_days, due_date, created_by) VALUES (gen_random_uuid(), $1, $2, $3, 7, '2027-03-08', 'teste')`, [companyA.tenantId, companyA.companyId, id])));
    expect(repeat?.code).toBe('23505');

    expect(await env.service.settings(env.ctx(), companyA.matriz)).toMatchObject({ autoAcknowledge: false });

    const fromB = setup(companyB);
    const seen = await fromB.service.history(fromB.ctx(), id).then(() => 'visivel', (error: { code: string }) => error.code);
    expect(seen).toBe('FISCAL_RECEIVED_NOT_FOUND');
    const sql = await asApp(companyB, async () => ({
      manifestations: (await app.query('SELECT count(*)::int AS n FROM public.fiscal_received_manifestations WHERE tenant_id = $1 AND company_id = $2', [companyA.tenantId, companyA.companyId])).rows[0].n,
      alerts: (await app.query('SELECT count(*)::int AS n FROM public.fiscal_received_manifestation_alerts WHERE received_id = $1', [id])).rows[0].n,
    }));
    expect(sql).toEqual({ manifestations: 0, alerts: 0 });
    expect(await fromB.service.alerts({ tenantId: companyB.tenantId, companyId: companyB.companyId })).toEqual([]);
  });

  it('FIX-O8 item 2: sino no SQL — só nota a manifestar e no prazo (fuso do estabelecimento, relógio do serviço), mais urgente primeiro, limit e count', async () => {
    const scope = await company('12345678000195');
    const env = setup(scope);
    const tenantScope = { tenantId: scope.tenantId, companyId: scope.companyId };
    const first = await env.receive(61);
    const second = await env.receive(62);
    const confirmed = await env.receive(63);
    env.clock.at = new Date('2027-03-01T15:00:00.000Z'); // 7 dias do prazo de 08/03/2027
    expect((await env.service.scanAlerts(tenantScope)).created).toBe(3);
    env.clock.at = new Date('2027-03-05T15:00:00.000Z'); // 3 dias
    expect((await env.service.scanAlerts(tenantScope)).created).toBe(3);
    await env.manifest(confirmed, 'confirmacao');

    const all = await env.service.bellAlerts(tenantScope, { limit: 50 });
    expect(all.count).toBe(4);
    // Mesmo prazo: o limiar menor (mais urgente) vem antes; no mesmo limiar, o mais recente.
    expect(all.alerts.map((alert) => [alert.thresholdDays, alert.dueDate])).toEqual([[3, '2027-03-08'], [3, '2027-03-08'], [7, '2027-03-08'], [7, '2027-03-08']]);
    expect(new Set(all.alerts.map((alert) => alert.receivedId))).toEqual(new Set([first, second]));
    expect(all.alerts[0]).toMatchObject({ title: 'NF-e pendente de manifestação', accessKey: expect.stringMatching(/^\d{44}$/u) });
    const limited = await env.service.bellAlerts(tenantScope, { limit: 1 });
    expect(limited.count).toBe(4);
    expect(limited.alerts).toHaveLength(1);
    // A rotina continua vendo todos (dedupe): os 6 gravados, inclusive os da nota confirmada.
    expect((await env.service.alerts(tenantScope)).length).toBe(6);

    env.clock.at = new Date('2027-03-09T02:59:00.000Z'); // 08/03 23:59 em São Paulo: vence hoje, ainda aparece
    expect((await env.service.bellAlerts(tenantScope, { limit: 50 })).count).toBe(4);
    env.clock.at = new Date('2027-03-09T03:00:00.000Z'); // 09/03 00:00 em São Paulo: vencido
    expect(await env.service.bellAlerts(tenantScope, { limit: 50 })).toEqual({ count: 0, alerts: [] });
  });
});
