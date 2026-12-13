import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { FiscalReceivedService, RECEIVED_MIN_INTERVAL_MS, postgresFiscalReceivedBackend } from '../api/src/fiscal/received/index.js';
import { validEnv } from './helpers/env.js';
import { MemoryArchiveStorage, sha256 } from './helpers/fiscal-archive-fakes.js';
import { FakeReceivedClient, FILIAL_CNPJ, fakeReceivedSource, receivedItem, receivedXml, supplierKey } from './helpers/fiscal-received-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ReceivedActorContext } from '../api/src/fiscal/received/index.js';

/*
 * F4-F1 no Postgres real (banco descartável dz23_f4_f1, todas as migrações até a 20261210000750):
 *   - a captura grava as notas recebidas pela RLS da empresa, sem duplicar no replay, e o cursor por estabelecimento;
 *   - o XML completo vai para fiscal_document_files (G1) com received_id; o gatilho carimba pelo recebido;
 *   - RLS: a empresa B não lê recebida da A (serviço e SQL direto) nem grava na A;
 *   - chave repetida recusada (UNIQUE tenant, empresa, chave); a chave, o modelo e o estabelecimento não mudam; sem DELETE;
 *   - nota de outro CNPJ do grupo fica no estabelecimento certo.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; matriz: string; filial: string | null };

describeWithDatabase('F4-F1: documentos recebidos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message }));

  async function company(cnpj: string, filialCnpj: string | null): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-F1', 'active')",
      [companyId, tenantId, `company-f4f1-${companyId}`]);
    const establishment = async (value: string, head: boolean) => (await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, $3, $4, $5, 'America/Sao_Paulo', 'teste:f4-f1') RETURNING id::text AS id`,
      [tenantId, companyId, head, head ? 'Matriz SINTETICO' : 'Filial SINTETICO', value])).rows[0]!.id;
    return { tenantId, companyId, matriz: await establishment(cnpj, true), filial: filialCnpj ? await establishment(filialCnpj, false) : null };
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
    const clock = { at: new Date(), now() { return new Date(this.at.getTime()); } };
    const backend = postgresFiscalReceivedBackend(database);
    const storage = new MemoryArchiveStorage(clock);
    const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage, clock, received: backend.archivePort });
    const client = new FakeReceivedClient();
    const service = new FiscalReceivedService({ backend, source: fakeReceivedSource(client), archive, clock });
    const ctx = (): ReceivedActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'comprador-1', actorKind: 'pessoa', audit: async () => undefined });
    return { clock, backend, storage, archive, client, service, ctx };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-F1', 'active')", [tenantId, `tenant-f4f1-${tenantId}`]);
    companyA = await company('12345678000195', FILIAL_CNPJ);
    companyB = await company('11222333000181', null);
  });

  afterAll(async () => {
    const tables = ['fiscal_document_files', 'fiscal_received_cursors', 'fiscal_received_documents'];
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

  it('captura grava sem duplicar, guarda o cursor e o XML completo (carimbado pelo recebido)', async () => {
    const env = setup(companyA);
    const complete = receivedItem(11, { payloadKind: 'completo' });
    env.client.page(null, { items: [complete, receivedItem(12), receivedItem(13, { recipientCnpj: FILIAL_CNPJ })], nextCursor: 'c1', complete: false })
      .page('c1', { items: [receivedItem(14)] });
    const xml = receivedXml(complete);
    env.client.xml.set(complete.accessKey, xml);
    const first = await env.service.capture(env.ctx(), companyA.matriz);
    expect(first).toMatchObject({ inserted: 3, ignoredOtherEstablishment: 1, xmlStored: 1, pages: 2, complete: true });
    expect((await env.service.cursor(env.ctx(), companyA.matriz))?.cursor).toBe('c1');

    env.clock.at = new Date(env.clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS);
    const replay = await env.service.capture(env.ctx(), companyA.matriz);
    expect(replay).toMatchObject({ inserted: 0 });
    const rows = await asApp(companyA, () => app.query(`SELECT access_key, establishment_id::text AS establishment_id, model, total_cents::int AS total_cents,
      xml_downloaded FROM public.fiscal_received_documents WHERE tenant_id = $1 AND company_id = $2 ORDER BY access_key`, [companyA.tenantId, companyA.companyId]));
    expect(rows.rows.map((row) => row.access_key)).toEqual([supplierKey(11), supplierKey(12), supplierKey(14)]);
    expect(rows.rows.every((row) => row.establishment_id === companyA.matriz)).toBe(true);
    expect(rows.rows.find((row) => row.access_key === complete.accessKey)).toMatchObject({ xml_downloaded: true, total_cents: 110_000 });

    const files = await asApp(companyA, () => app.query(`SELECT f.kind, f.sha256, f.establishment_id::text AS establishment_id, f.environment, f.access_key, f.document_id,
      f.retention_class, f.source, f.competence FROM public.fiscal_document_files AS f JOIN public.fiscal_received_documents AS r
      ON r.tenant_id = f.tenant_id AND r.company_id = f.company_id AND r.id = f.received_id WHERE r.access_key = $1`, [complete.accessKey]));
    expect(files.rows).toEqual([{ kind: 'xml_recebido', sha256: sha256(xml), establishment_id: companyA.matriz, environment: 'simulacao', access_key: complete.accessKey,
      document_id: null, retention_class: 'nota_fiscal', source: 'open_notas_br', competence: '2026-12' }]);

    // A filial captura a nota dela pelo próprio cursor.
    const filial = await env.service.capture(env.ctx(), companyA.filial!);
    expect(filial).toMatchObject({ inserted: 1 });
  });

  it('FIX-DS-B (B-11): o banco carimba a competência do XML recebido no fuso do estabelecimento (Rio Branco), igual ao caminho do objeto', async () => {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-DS-B', 'active')",
      [companyId, tenantId, `company-fixdsb-${companyId}`]);
    const matriz = (await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO Acre', '12345678000195', 'America/Rio_Branco', 'teste:fix-ds-b') RETURNING id::text AS id`, [tenantId, companyId])).rows[0]!.id;
    const scope: Scope = { tenantId, companyId, matriz, filial: null };
    const env = setup(scope);
    // 01/12 00:30 em São Paulo = 30/11 22:30 em Rio Branco: a nota é de novembro para este estabelecimento.
    const complete = receivedItem(21, { payloadKind: 'completo', issuedAt: '2026-12-01T03:30:00.000Z' });
    env.client.page(null, { items: [complete] });
    env.client.xml.set(complete.accessKey, receivedXml(complete));
    expect(await env.service.capture(env.ctx(), matriz)).toMatchObject({ inserted: 1, xmlStored: 1 });
    const files = await asApp(scope, () => app.query(`SELECT f.competence, f.object_key FROM public.fiscal_document_files AS f
      JOIN public.fiscal_received_documents AS r ON r.tenant_id = f.tenant_id AND r.company_id = f.company_id AND r.id = f.received_id WHERE r.access_key = $1`, [complete.accessKey]));
    expect(files.rows).toHaveLength(1);
    expect(files.rows[0].competence).toBe('2026-11');
    expect(files.rows[0].object_key).toContain('/2026-11/');
  });

  it('B não lê recebida da A (serviço e SQL direto) nem grava na A', async () => {
    const companyA = await company('12345678000195', null);
    const env = setup(companyA);
    env.client.page(null, { items: [receivedItem(21)] });
    await env.service.capture(env.ctx(), companyA.matriz);
    const id = (await env.service.list(env.ctx(), { search: supplierKey(21) })).items[0]!.id;
    const fromB = setup(companyB);
    const failure = await fromB.service.get(fromB.ctx(), id).then(() => null, (error: { code: string }) => error.code);
    expect(failure).toBe('FISCAL_RECEIVED_NOT_FOUND');
    expect((await fromB.service.list(fromB.ctx(), {})).items.map((item) => item.id)).not.toContain(id);
    // FIX-DS-B (B-32): filtrar pelo estabelecimento da A não abre nada para B.
    expect(await fromB.service.list(fromB.ctx(), { establishmentId: companyA.matriz })).toMatchObject({ items: [], total: 0 });
    const visible = await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS n FROM public.fiscal_received_documents WHERE id = $1', [id])).rows[0].n);
    expect(visible).toBe(0);
    const insertIntoA = await asApp(companyB, () => pgFailure(app.query(`INSERT INTO public.fiscal_received_documents
      (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, provider_status, payload_kind, created_by)
      VALUES (gen_random_uuid(), $1, $2, $3, 'open_notas_br', 'simulacao', 'nfe', $4, '11444777000161', 'autorizada', 'resumo', 'teste')`,
      [companyA.tenantId, companyA.companyId, companyA.matriz, supplierKey(22)])));
    expect(insertIntoA?.code).toMatch(/^(42501|23503)$/u);
    // E a captura de B no estabelecimento da A não acha o estabelecimento (RLS).
    const crossCapture = await fromB.service.capture(fromB.ctx(), companyA.matriz).then(() => null, (error: { code: string }) => error.code);
    expect(crossCapture).toBe('FISCAL_RECEIVED_ESTABLISHMENT_NOT_FOUND');
  });

  it('chave repetida recusada; chave/modelo/estabelecimento imutáveis; sem DELETE para o app', async () => {
    const companyA = await company('12345678000195', FILIAL_CNPJ);
    const env = setup(companyA);
    env.client.page(null, { items: [receivedItem(31)] });
    await env.service.capture(env.ctx(), companyA.matriz);
    const insert = () => asApp(companyA, () => pgFailure(app.query(`INSERT INTO public.fiscal_received_documents
      (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, provider_status, payload_kind, created_by)
      VALUES (gen_random_uuid(), $1, $2, $3, 'open_notas_br', 'simulacao', 'nfe', $4, '11444777000161', 'autorizada', 'resumo', 'teste')`,
      [companyA.tenantId, companyA.companyId, companyA.matriz, supplierKey(31)])));
    expect(await insert()).toMatchObject({ code: '23505', constraint: 'fiscal_received_documents_access_key_key' });
    const update = (column: string, value: string) => asApp(companyA, () => pgFailure(app.query(
      `UPDATE public.fiscal_received_documents SET ${column} = $1 WHERE access_key = $2`, [value, supplierKey(31)])));
    expect((await update('access_key', supplierKey(32)))?.code).toBe('42501');
    expect((await update('model', 'cte'))?.code).toBe('42501');
    expect((await update('establishment_id', companyA.filial!))?.code).toBe('42501');
    const remove = await asApp(companyA, () => pgFailure(app.query('DELETE FROM public.fiscal_received_documents WHERE access_key = $1', [supplierKey(31)])));
    expect(remove?.code).toBe('42501');
    // XML baixado não "desbaixa".
    await admin.query('UPDATE public.fiscal_received_documents SET xml_downloaded = true WHERE tenant_id = $1 AND access_key = $2', [tenantId, supplierKey(31)]);
    const undo = await asApp(companyA, () => pgFailure(app.query('UPDATE public.fiscal_received_documents SET xml_downloaded = false WHERE access_key = $1', [supplierKey(31)])));
    expect(undo?.message).toContain('FISCAL_RECEIVED_IMMUTABLE');
    const removeCursor = await asApp(companyA, () => pgFailure(app.query('DELETE FROM public.fiscal_received_cursors WHERE establishment_id = $1', [companyA.matriz])));
    expect(removeCursor?.code).toBe('42501');
  });

  it('arquivo do recebido: emissor diferente do recebido e recebido inexistente recusados pelo banco', async () => {
    const companyA = await company('12345678000195', null);
    const env = setup(companyA);
    env.client.page(null, { items: [receivedItem(41)] });
    await env.service.capture(env.ctx(), companyA.matriz);
    const id = (await env.service.list(env.ctx(), { search: supplierKey(41) })).items[0]!.id;
    const insert = (receivedId: string, source: string) => asApp(companyA, () => pgFailure(app.query(`INSERT INTO public.fiscal_document_files
      (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type, size_bytes, sha256, created_by)
      VALUES (gen_random_uuid(), $1, $2, $3, 'xml_recebido', $4, 'producao', $5, '2026-12', $6, 'application/xml', 10, $7, 'teste')`,
      [companyA.tenantId, companyA.companyId, receivedId, source, companyA.matriz, `fiscal/${companyA.tenantId}/${companyA.companyId}/2026-12/${randomUUID()}.xml`, sha256(new Uint8Array([1, 2, 3]))])));
    expect((await insert(id, 'focus_nfe'))?.message).toContain('FISCAL_FILE_SOURCE_MISMATCH');
    expect((await insert(randomUUID(), 'open_notas_br'))?.message).toContain('FISCAL_FILE_RECEIVED_NOT_FOUND');
  });
});
