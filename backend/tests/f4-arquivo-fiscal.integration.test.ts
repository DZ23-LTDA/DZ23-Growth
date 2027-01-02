import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { FiscalNumberVoidService, postgresNumberVoidBackend } from '../api/src/fiscal/events/void-numbers.index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { ArchiveFakeProvider, MemoryArchiveStorage, archiveResolver, bytes, eventXml, openNotasSimulatorXml, sha256, syntheticPdf } from './helpers/fiscal-archive-fakes.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, rejectedOutcome, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { voidFakeProvider, voidProtocol } from './helpers/fiscal-number-void-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalArchiveContext, FiscalArchiveError } from '../api/src/fiscal/archive/index.js';
import type { FiscalActorContext, FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-G1 no Postgres real (banco descartável dz23_f4_g1, todas as migrações até a 20261210000600):
 *   - o serviço grava o XML autorizado, o XML do evento e o PDF; o gatilho carimba estabelecimento, ambiente, chave,
 *     origem, competência, tipo do PDF e a versão da política `nota_fiscal`; replay devolve a mesma linha;
 *   - RLS: a empresa B não lê nem grava arquivo da A;
 *   - só-inserção: UPDATE, DELETE e TRUNCATE recusados (app e migrador);
 *   - gatilho/FK: arquivo autorizado em nota rejeitada, emissor diferente e evento de outra nota recusados;
 *   - guarda: conteúdo de arquivo fiscal fica sob guarda (política a validar → nunca expurga);
 *   - rotina: baixa do provedor falso o XML que faltou.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-G1: arquivo fiscal no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-G1', 'active')",
      [companyId, tenantId, `company-f4g1-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-g1') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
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

  let keySeq = 0;
  function setup(scope: Scope) {
    const issuingProvider = new FakeFiscalProvider();
    // Uma chave (e um protocolo) por nota, como na SEFAZ.
    issuingProvider.issueScript = (_reference, type) => authorizedOutcome(type, ++keySeq);
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(issuingProvider), quota: fakeQuota(), clock: emissionClock,
    });
    const actor = (): FiscalActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
    let seq = 0;
    const issue = async (): Promise<FiscalDocumentV2> => (await issuance.issue(actor(), {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
      idempotencyKey: `chave-g1-integracao-${randomUUID()}-${++seq}`,
    })).document;
    const storage = new MemoryArchiveStorage({ now: () => new Date() });
    const downloader = new ArchiveFakeProvider();
    const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage, clock: { now: () => new Date() }, providers: archiveResolver(downloader) });
    const ctx = (): FiscalArchiveContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'sistema:arquivo-fiscal', actorKind: 'sistema', ownOnly: false, audit: async () => undefined });
    const xmlOf = (document: FiscalDocumentV2) => bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }));
    return { issuingProvider, issuance, issue, archive, storage, downloader, ctx, xmlOf, actor };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-G1', 'active')", [tenantId, `tenant-f4g1-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    const tables = ['fiscal_archive_attempts', 'fiscal_document_files', 'fiscal_number_voids', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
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

  it('guarda XML autorizado, XML do evento e PDF; o banco carimba pela nota; replay devolve a mesma linha', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    const body = env.xmlOf(document);
    const stored = await env.archive.storeNow(env.ctx(), { documentId: document.id, kind: 'xml_autorizado', body, source: 'open_notas_br' });
    expect(stored).toMatchObject({ sha256: sha256(body), replay: false });
    expect(await env.archive.storeNow(env.ctx(), { documentId: document.id, kind: 'xml_autorizado', body, source: 'open_notas_br' }))
      .toEqual({ ...stored, replay: true });
    const eventId = (await env.issuance.get(env.actor(), document.id)).timeline[0]!.id;
    await env.archive.storeNow(env.ctx(), { documentId: document.id, kind: 'xml_evento', eventId, body: bytes(eventXml({ key: document.accessKey!, simulated: true })), source: 'open_notas_br' });
    await env.archive.storeNow(env.ctx(), { documentId: document.id, kind: 'pdf', body: syntheticPdf(), source: 'open_notas_br' });

    const rows = await asApp(companyA, () => app.query(`SELECT kind, pdf_kind, establishment_id::text AS establishment_id, environment, access_key, origin_kind, origin_id,
      competence, retention_class, retention_policy_version, source, size_bytes FROM public.fiscal_document_files WHERE document_id = $1 ORDER BY kind`, [document.id]));
    expect(rows.rows).toHaveLength(3);
    for (const row of rows.rows) {
      expect(row).toMatchObject({ establishment_id: companyA.establishmentId, environment: 'simulacao', access_key: document.accessKey, origin_kind: 'manual',
        origin_id: document.origin.id, competence: document.factDate.slice(0, 7), retention_class: 'nota_fiscal', retention_policy_version: 1, source: 'open_notas_br' });
    }
    expect(rows.rows.map((row) => [row.kind, row.pdf_kind])).toEqual([['pdf', 'danfe'], ['xml_autorizado', null], ['xml_evento', null]]);
    expect(env.storage.puts).toHaveLength(3);
    expect((await env.archive.listFiles(env.ctx(), document.id)).map((file) => file.kind).sort()).toEqual(['pdf', 'xml_autorizado', 'xml_evento']);
  });

  it('B não lê arquivo da A (serviço e SQL direto) nem grava na nota da A', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    const stored = await env.archive.storeNow(env.ctx(), { documentId: document.id, kind: 'xml_autorizado', body: env.xmlOf(document), source: 'open_notas_br' });
    const fromB = setup(companyB);
    const failure = await fromB.archive.downloadUrl(fromB.ctx(), { fileId: stored.fileId }).then(() => null, (error: FiscalArchiveError) => error.code);
    expect(failure).toBe('FISCAL_FILE_NOT_FOUND');
    const listFailure = await fromB.archive.listFiles(fromB.ctx(), document.id).then(() => null, (error: FiscalArchiveError) => error.code);
    expect(listFailure).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    const visible = await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS n FROM public.fiscal_document_files WHERE id = $1', [stored.fileId])).rows[0].n);
    expect(visible).toBe(0);
    const insertIntoA = await asApp(companyB, () => pgFailure(app.query(`INSERT INTO public.fiscal_document_files
      (id, tenant_id, company_id, document_id, kind, source, object_key, content_type, size_bytes, sha256, created_by)
      VALUES (gen_random_uuid(), $1, $2, $3, 'pdf', 'open_notas_br', $4, 'application/pdf', 10, repeat('a', 64), 'teste')`,
      [companyA.tenantId, companyA.companyId, document.id, `fiscal/${companyA.tenantId}/${companyA.companyId}/2026-12/${randomUUID()}.pdf`])));
    // Pela RLS de B o gatilho nem acha a nota da A (23503); se achasse, o WITH CHECK recusaria (42501).
    expect(insertIntoA?.code).toMatch(/^(42501|23503)$/u);
  });

  it('UPDATE, DELETE e TRUNCATE em fiscal_document_files recusados (app e migrador)', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    const stored = await env.archive.storeNow(env.ctx(), { documentId: document.id, kind: 'xml_autorizado', body: env.xmlOf(document), source: 'open_notas_br' });
    const update = await asApp(companyA, () => pgFailure(app.query("UPDATE public.fiscal_document_files SET sha256 = repeat('b', 64) WHERE id = $1", [stored.fileId])));
    const remove = await asApp(companyA, () => pgFailure(app.query('DELETE FROM public.fiscal_document_files WHERE id = $1', [stored.fileId])));
    expect(update?.code).toBe('42501');
    expect(remove?.code).toBe('42501');
    const adminUpdate = await pgFailure(admin.query("UPDATE public.fiscal_document_files SET object_key = 'outro' WHERE id = $1", [stored.fileId]));
    const adminDelete = await pgFailure(admin.query('DELETE FROM public.fiscal_document_files WHERE id = $1', [stored.fileId]));
    const adminTruncate = await pgFailure(admin.query('TRUNCATE public.fiscal_document_files'));
    expect(adminUpdate?.message).toMatch(/somente|só|append|imut|FISCAL/iu);
    expect(adminDelete).not.toBeNull();
    expect(adminTruncate).not.toBeNull();
    const still = await asApp(companyA, async () => (await app.query('SELECT sha256 FROM public.fiscal_document_files WHERE id = $1', [stored.fileId])).rows[0]);
    expect(still.sha256).toBe(stored.sha256);
  });

  it('gatilho e FK: arquivo autorizado em nota rejeitada, emissor diferente e evento de outra nota recusados', async () => {
    const env = setup(companyA);
    env.issuingProvider.issueScript = () => rejectedOutcome();
    const rejected = await env.issue();
    const insert = (documentId: string, overrides: { kind?: string; source?: string; eventId?: string | null } = {}) => asApp(companyA, () => pgFailure(app.query(`INSERT INTO public.fiscal_document_files
      (id, tenant_id, company_id, document_id, event_id, kind, source, object_key, content_type, size_bytes, sha256, created_by)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, 10, $9, 'teste')`,
      [companyA.tenantId, companyA.companyId, documentId, overrides.eventId ?? null, overrides.kind ?? 'xml_autorizado', overrides.source ?? 'open_notas_br',
        `fiscal/${companyA.tenantId}/${companyA.companyId}/2026-12/${randomUUID()}.${overrides.kind === 'pdf' ? 'pdf' : 'xml'}`, overrides.kind === 'pdf' ? 'application/pdf' : 'application/xml', sha256(bytes(randomUUID()))])));
    expect((await insert(rejected.id))?.message).toContain('FISCAL_FILE_DOCUMENT_NOT_AUTHORIZED');
    expect((await insert(rejected.id, { kind: 'pdf' }))?.message).toContain('FISCAL_FILE_DOCUMENT_NOT_AUTHORIZED');

    const fresh = setup(companyA);
    const authorized = await fresh.issue();
    const other = await fresh.issue();
    expect((await insert(authorized.id, { source: 'focus_nfe' }))?.message).toContain('FISCAL_FILE_SOURCE_MISMATCH');
    const otherEvent = (await fresh.issuance.get(fresh.actor(), other.id)).timeline[0]!.id;
    expect((await insert(authorized.id, { kind: 'xml_evento', eventId: otherEvent }))?.code).toBe('23503');
    expect((await insert(randomUUID()))?.message).toContain('FISCAL_FILE_DOCUMENT_NOT_FOUND');
  });

  it('guarda: o conteúdo de um arquivo fiscal fica sob guarda (política a validar, PEND-32 → nunca expurga)', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    const pdf = syntheticPdf(`DANFE SINTETICO ${randomUUID()}`);
    await env.archive.storeNow(env.ctx(), { documentId: document.id, kind: 'pdf', body: pdf, source: 'open_notas_br' });
    const guard = env.archive.documentRetentionGuard();
    expect(await guard.isUnderLegalRetention(companyA, { objectKey: 'documents/qualquer.pdf', sha256: sha256(pdf) })).toBe(true);
    expect(await guard.isUnderLegalRetention(companyB, { objectKey: 'documents/qualquer.pdf', sha256: sha256(pdf) })).toBe(false);
    expect(await guard.isUnderLegalRetention(companyA, { objectKey: 'documents/qualquer.pdf', sha256: sha256(bytes('outro')) })).toBe(false);
  });

  it('rotina baixa o XML que faltou (Postgres + provedor falso)', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    // Só a referência desta nota tem XML no provedor falso; as notas dos outros testes sem arquivo falham (e ficam para a próxima rodada).
    env.downloader.xmlScript = (reference) => (reference === document.reference ? env.xmlOf(document) : new Error('sem XML SINTETICO para esta referência'));
    const report = await env.archive.archivePending(companyA, { audit: async () => undefined, limit: 50 });
    expect(report.processed).toBeGreaterThanOrEqual(1);
    expect((await env.archive.listFiles(env.ctx(), document.id)).map((file) => file.kind)).toContain('xml_autorizado');
  });

  it('FIX-DS-B (B-01): PDF que falhou fica em fiscal_archive_attempts com recuo; volta depois do recuo e é guardado; a RLS esconde a tentativa de outra empresa', async () => {
    const companyC = await company('33444555000181');
    const env = setup(companyC);
    const document = await env.issue();
    env.downloader.xmlScript = () => bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol!, cnpj: '33444555000181' }));
    env.downloader.pdfScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const audit = async () => undefined;
    const at = (offsetMs: number) => new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage: env.storage, clock: { now: () => new Date(Date.now() + offsetMs) }, providers: archiveResolver(env.downloader) });
    expect(await at(0).archivePending(companyC, { audit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    const attempts = (await admin.query('SELECT file_kind, attempts, unavailable, last_error_code, next_attempt_at > now() AS later FROM fiscal_archive_attempts WHERE document_id = $1', [document.id])).rows;
    expect(attempts).toEqual([{ file_kind: 'pdf', attempts: 1, unavailable: false, last_error_code: 'FISCAL_PROVIDER_UNREACHABLE', later: true }]);
    expect(await at(0).archivePending(companyC, { audit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    env.downloader.pdfScript = () => syntheticPdf();
    expect(await at(6 * 60_000).archivePending(companyC, { audit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    const kinds = (await admin.query('SELECT kind FROM fiscal_document_files WHERE document_id = $1 ORDER BY kind', [document.id])).rows.map((row) => row.kind);
    expect(kinds).toEqual(['pdf', 'xml_autorizado']);
    expect(env.downloader.pdfCalls).toHaveLength(2);
    expect((await asApp(companyB, () => app.query('SELECT count(*)::int AS total FROM fiscal_archive_attempts'))).rows[0].total).toBe(0);
  });

  it('FIX-DS-B (item 3): XML da inutilização homologada guardado; o banco carimba pela inutilização; só homologada e só do emissor dela', async () => {
    const companyD = await company('44555666000181');
    const authority = voidFakeProvider();
    const voids = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers: fakeResolver(authority), clock: { now: () => new Date() } });
    const actor = { tenantId: companyD.tenantId, companyId: companyD.companyId, actorId: 'dono-1', actorKind: 'pessoa' as const, ownOnly: false, audit: async () => undefined };
    const voidRange = async (from: number, to: number) => {
      const base = { establishmentId: companyD.establishmentId, type: 'nfe' as const, series: '1', from, to };
      const preview = await voids.preview(actor, base);
      return voids.voidRange(actor, { ...base, justification: 'Numeração SINTETICA pulada no teste do arquivo', previewHash: preview.previewHash!, idempotencyKey: `chave-g1-inut-${randomUUID()}` });
    };
    const done = await voidRange(1, 3);
    expect(done.state).toBe('homologada');
    const xml = (protocol: string, simulated = true) => bytes(`<?xml version="1.0" encoding="UTF-8"?><retInutNFe versao="4.00"><infInut><tpAmb>2</tpAmb><cStat>102</cStat>`
      + `<xMotivo>Inutilizacao de numero homologado</xMotivo><CNPJ>44555666000181</CNPJ><mod>55</mod><serie>1</serie><nNFIni>1</nNFIni><nNFFin>3</nNFFin>`
      + `<nProt>${protocol}</nProt>${simulated ? '<xObs>SIMULADOR-DZ23</xObs>' : ''}</infInut></retInutNFe>`);
    const downloader = new ArchiveFakeProvider();
    Object.assign(downloader, { downloadVoidXml: async () => xml(voidProtocol(1)) });
    const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage: new MemoryArchiveStorage({ now: () => new Date() }), clock: { now: () => new Date() }, providers: archiveResolver(downloader) });
    expect(await archive.archivePending(companyD, { audit: async () => undefined })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    const rows = (await admin.query(`SELECT kind, document_id, received_id, event_id, number_void_id::text AS number_void_id, environment, establishment_id::text AS establishment_id,
      competence, source, access_key, origin_kind, retention_class FROM fiscal_document_files WHERE company_id = $1`, [companyD.companyId])).rows;
    expect(rows).toEqual([{
      kind: 'xml_inutilizacao', document_id: null, received_id: null, event_id: null, number_void_id: done.id, environment: 'simulacao', establishment_id: companyD.establishmentId,
      competence: '2026-12', source: 'open_notas_br', access_key: null, origin_kind: null, retention_class: 'nota_fiscal',
    }]);
    expect(await archive.archivePending(companyD, { audit: async () => undefined })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    // O gatilho: inutilização pendente não recebe XML; emissor diferente do que recebeu a inutilização também não; alvo duplo é recusado pelo CHECK.
    authority.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const pending = await voidRange(10, 10);
    expect(pending.state).toBe('pendente');
    const insert = (numberVoidId: string, source: string, documentId: string | null = null) => pgFailure(asApp(companyD, () => app.query(
      `INSERT INTO fiscal_document_files (id, tenant_id, company_id, document_id, number_void_id, kind, source, environment, establishment_id, competence, object_key,
         content_type, size_bytes, sha256, retention_class, retention_policy_version, created_by)
       VALUES ($1, $2, $3, $4, $5, 'xml_inutilizacao', $6, 'simulacao', $7, '2026-12', $8, 'application/xml', 10, $9, 'nota_fiscal', 1, 'teste')`,
      [randomUUID(), companyD.tenantId, companyD.companyId, documentId, numberVoidId, source, companyD.establishmentId, `fiscal/${companyD.tenantId}/${companyD.companyId}/2026-12/inut-${randomUUID()}.xml`, 'b'.repeat(64)])));
    expect((await insert(pending.id, 'open_notas_br'))?.message).toBe('FISCAL_FILE_NUMBER_VOID_NOT_HOMOLOGATED');
    expect((await insert(done.id, 'focus_nfe'))?.message).toBe('FISCAL_FILE_SOURCE_MISMATCH');
  });});
