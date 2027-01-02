import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { MessageChannelError } from '../api/src/dunning/channels/channel.port.js';
import { StaticChannelResolver, InMemoryMessageChannel } from '../api/src/dunning/channels/simulated.channels.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { FiscalBatchExportService, FiscalDeliveryService, postgresFiscalDeliveryBackend } from '../api/src/fiscal/delivery/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { ArchiveFakeProvider, archiveResolver, bytes, eventXml, nfeProcXml, openNotasSimulatorXml, syntheticPdf } from './helpers/fiscal-archive-fakes.js';
import { DeliveryStorage, LINK_SECRET, PUBLIC_BASE_URL, readZip } from './helpers/fiscal-delivery-fakes.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome, syntheticAccessKey, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalDeliveryContext } from '../api/src/fiscal/delivery/index.js';
import type { FiscalActorContext, FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';
import type { FiscalEnvironment } from '../api/src/fiscal/providers/index.js';

/*
 * F4-G2 no Postgres real (banco descartável dz23_f4_g2, todas as migrações da pasta até a 20261210001100):
 *   - o serviço grava o envio; o banco carimba pela nota (estabelecimento, ambiente, validade fiscal); replay devolve a mesma linha;
 *     nenhuma coluna guarda o e-mail em claro;
 *   - RLS: a empresa B não lê nem grava envio, configuração ou exportação da A;
 *   - só-inserção: UPDATE, DELETE e TRUNCATE de envios recusados (app e migrador); config e fila não apagam;
 *   - gatilho: envio de nota não autorizada, ao contador em simulação e com arquivo de outra nota recusados;
 *   - rotina automática no SQL real: só depois do corte, em produção, uma vez;
 *   - exportação: fila, claim, ZIP com emitido + evento + recebido e o valor, transições da fila, link do e-mail pelo banco.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };
const CUSTOMER = 'cliente.integracao@exemplo.test';
const ACCOUNTANT = 'contador.integracao@exemplo.test';
const sha = (body: Uint8Array | Buffer) => createHash('sha256').update(body).digest('hex');

describeWithDatabase('F4-G2: envio e exportação fiscal no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-G2', 'active')", [companyId, tenantId, `company-f4g2-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO G2', $3, 'America/Sao_Paulo', 'teste:f4-g2') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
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

  /** Roda um comando que deve falhar sem abortar a transação dos próximos (SAVEPOINT). */
  const tryOnce = async (run: () => Promise<unknown>) => {
    await app.query('SAVEPOINT tentativa');
    const failure = await pgFailure(run());
    await app.query('ROLLBACK TO SAVEPOINT tentativa');
    return failure;
  };

  let keySeq = 0;
  const clock = { now: () => new Date() };
  function setup(scope: Scope, environment: FiscalEnvironment = 'producao') {
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => (environment === 'simulacao'
      ? authorizedOutcome(type, ++keySeq, { authorizedAt: new Date().toISOString() })
      : authorizedOutcome(type, ++keySeq, { authorizedAt: new Date().toISOString(), environment, authority: 'sefaz', raw: { prova: { cStat: '100', tpAmb: environment === 'producao' ? '1' : '2' } } }));
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider, environment), quota: fakeQuota(), clock: emissionClock,
    });
    const actor = (): FiscalActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
    const issueRaw = async (): Promise<FiscalDocumentV2> => (await issuance.issue(actor(), {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(), idempotencyKey: `chave-g2-integracao-${randomUUID()}`,
    })).document;
    const storage = new DeliveryStorage(clock);
    const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage, clock, providers: archiveResolver(new ArchiveFakeProvider()) });
    const system = () => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'sistema:arquivo-fiscal', actorKind: 'sistema' as const, ownOnly: false, audit: async () => undefined });
    const xmlOf = (document: FiscalDocumentV2) => (document.environment === 'simulacao'
      ? bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }))
      : bytes(nfeProcXml({ key: document.accessKey!, protocol: document.protocol!, cStat: '100', tpAmb: document.environment === 'producao' ? '1' : '2' })));
    const issue = async (files = true) => {
      const document = await issueRaw();
      if (!files) return { document, xmlId: null as string | null, pdfId: null as string | null };
      const xml = await archive.storeNow(system(), { documentId: document.id, kind: 'xml_autorizado', body: xmlOf(document), source: 'open_notas_br' });
      const pdf = await archive.storeNow(system(), { documentId: document.id, kind: 'pdf', body: syntheticPdf(), source: 'open_notas_br' });
      return { document, xmlId: xml.fileId, pdfId: pdf.fileId };
    };
    const channel = new InMemoryMessageChannel('email');
    const backend = postgresFiscalDeliveryBackend(database);
    const delivery = new FiscalDeliveryService({ backend, channels: new StaticChannelResolver({ email: channel }), storage, linkSecret: LINK_SECRET, publicBaseUrl: PUBLIC_BASE_URL, clock });
    const exporter = new FiscalBatchExportService({ backend, storage, clock });
    const ctx = (overrides: Partial<FiscalDeliveryContext> = {}): FiscalDeliveryContext => ({
      tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined, ...overrides,
    });
    return { provider, issuance, issueRaw, issue, archive, storage, system, channel, delivery, exporter, ctx, actor };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-G2', 'active')", [tenantId, `tenant-f4g2-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    const tables = ['fiscal_deliveries', 'fiscal_batch_exports', 'fiscal_delivery_settings', 'fiscal_document_files', 'fiscal_received_documents', 'fiscal_document_events',
      'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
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

  it('envia ao cliente: o banco carimba pela nota, não guarda o e-mail em claro e o replay devolve a mesma linha', async () => {
    const env = setup(companyA);
    const { document, xmlId, pdfId } = await env.issue();
    const key = 'chave-integracao-g2-0000001';
    const first = await env.delivery.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER, idempotencyKey: key });
    expect(first).toMatchObject({ replay: false, delivery: { outcome: 'enviado', environment: 'producao', legallyValid: true, xmlFileId: xmlId, pdfFileId: pdfId, recipient: 'c***@exemplo.test' } });
    const again = await env.delivery.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER, idempotencyKey: key });
    expect(again).toMatchObject({ replay: true, delivery: { id: first.delivery.id } });
    expect(env.channel.attempts).toBe(1);

    const rows = await asApp(companyA, () => app.query('SELECT * FROM public.fiscal_deliveries WHERE document_id = $1', [document.id]));
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ establishment_id: companyA.establishmentId, environment: 'producao', legally_valid: true, recipient_hash: sha(Buffer.from(CUSTOMER)), trigger: 'manual' });
    expect(JSON.stringify(rows.rows)).not.toContain('cliente.integracao');
    const columns = await admin.query("SELECT column_name FROM information_schema.columns WHERE table_name IN ('fiscal_deliveries', 'fiscal_delivery_settings') AND column_name ~ 'email'");
    expect(columns.rows.map((row) => row.column_name)).toEqual(['accountant_email']);
    expect((await env.delivery.listDeliveries(env.ctx(), document.id))).toHaveLength(1);

    // O link do e-mail abre pelo banco (envio registrado, no prazo, nota autorizada).
    const token = env.channel.sent[0]!.body.match(/files\?t=([A-Za-z0-9_.-]+)/u)![1]!;
    const opened = await env.delivery.openLink(token);
    expect(opened.expiresInSeconds).toBe(60);
    expect(opened.url).toContain(encodeURIComponent(env.storage.puts[0]!));
  });

  it('RLS: a empresa B não lê nem grava envio, configuração ou exportação da A', async () => {
    const env = setup(companyA);
    const { document } = await env.issue();
    await env.delivery.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER, idempotencyKey: 'chave-integracao-g2-rls-001' });
    await env.delivery.putSettings(env.ctx(), companyA.establishmentId, { autoSendCustomer: true, autoSendAccountant: false, accountantEmail: null });
    const exported = await env.exporter.requestExport(env.ctx(), { establishmentId: companyA.establishmentId, competence: document.factDate.slice(0, 7) });

    for (const table of ['fiscal_deliveries', 'fiscal_delivery_settings', 'fiscal_batch_exports']) {
      const seenByB = await asApp(companyB, () => app.query(`SELECT count(*)::int AS n FROM public.${table}`));
      expect(seenByB.rows[0].n, table).toBe(0);
      const seenByA = await asApp(companyA, () => app.query(`SELECT count(*)::int AS n FROM public.${table}`));
      expect(seenByA.rows[0].n, table).toBeGreaterThan(0);
    }
    const crossInsert = await asApp(companyB, () => pgFailure(app.query(`INSERT INTO public.fiscal_batch_exports (id, tenant_id, company_id, establishment_id, competence, environment, requested_by)
      VALUES ($1, $2, $3, $4, '2026-12', 'producao', 'x')`, [randomUUID(), companyA.tenantId, companyA.companyId, companyA.establishmentId])));
    expect(crossInsert?.code).toBe('42501');
    const otherEnv = setup(companyB);
    expect(await otherEnv.delivery.getSettings(otherEnv.ctx(), companyB.establishmentId)).toMatchObject({ autoSendCustomer: false, autoSendAccountant: false });
    await expect(otherEnv.exporter.getExport(otherEnv.ctx(), exported.export.id)).rejects.toMatchObject({ code: 'FISCAL_EXPORT_NOT_FOUND' });
    await expect(otherEnv.delivery.listDeliveries(otherEnv.ctx(), document.id)).rejects.toMatchObject({ code: 'FISCAL_DELIVERY_DOCUMENT_NOT_FOUND' });
  });

  it('FIX-DS-B (B-32): B, no PRÓPRIO escopo, não grava envio de nota da A nem exportação do estabelecimento da A (serviço e banco)', async () => {
    const env = setup(companyA);
    const { document } = await env.issue();
    const fromB = setup(companyB);
    // Serviço: a nota e o estabelecimento da A não existem para B.
    await expect(fromB.delivery.sendToCustomer(fromB.ctx(), document.id, { to: CUSTOMER, idempotencyKey: 'chave-integracao-b32-envio-01' }))
      .rejects.toMatchObject({ code: 'FISCAL_DELIVERY_DOCUMENT_NOT_FOUND' });
    await expect(fromB.exporter.requestExport(fromB.ctx(), { establishmentId: companyA.establishmentId, competence: document.factDate.slice(0, 7) }))
      .rejects.toMatchObject({ code: 'FISCAL_EXPORT_ESTABLISHMENT_NOT_FOUND' });
    expect(fromB.channel.attempts).toBe(0);
    // Banco: com tenant/empresa de B e ids da A, o gatilho (nota invisível pela RLS) e a FK composta (estabelecimento de outra empresa) recusam.
    const viaSql = await asApp(companyB, async () => ({
      delivery: await tryOnce(() => app.query(`INSERT INTO public.fiscal_deliveries (id, tenant_id, company_id, document_id, establishment_id, recipient_kind, recipient_mask,
          recipient_hash, trigger, idempotency_key, outcome, error_code, provider_message_id, environment, legally_valid, link_expires_at, requested_by)
        VALUES ($1, $2, $3, $4, $5, 'cliente', 'x***@y.test', $6, 'manual', 'chave-b32-sql-01', 'enviado', NULL, 'm', 'producao', true, now() + interval '1 day', 'teste')`,
        [randomUUID(), companyB.tenantId, companyB.companyId, document.id, companyB.establishmentId, 'a'.repeat(64)])),
      exportRow: await tryOnce(() => app.query(`INSERT INTO public.fiscal_batch_exports (id, tenant_id, company_id, establishment_id, competence, environment, requested_by)
        VALUES ($1, $2, $3, $4, '2026-12', 'producao', 'teste')`, [randomUUID(), companyB.tenantId, companyB.companyId, companyA.establishmentId])),
    }));
    expect(viaSql.delivery?.message).toContain('FISCAL_DELIVERY_DOCUMENT_NOT_FOUND');
    expect(viaSql.exportRow?.code).toBe('23503');
  });

  it('só-inserção: UPDATE, DELETE e TRUNCATE de envios recusados (app e migrador); a fila nunca apaga', async () => {
    const env = setup(companyA);
    const { document } = await env.issue();
    await env.delivery.sendToCustomer(env.ctx(), document.id, { to: CUSTOMER, idempotencyKey: 'chave-integracao-g2-ins-001' });
    const viaApp = await asApp(companyA, async () => ({
      update: await tryOnce(() => app.query("UPDATE public.fiscal_deliveries SET outcome = 'recusado'")),
      del: await tryOnce(() => app.query('DELETE FROM public.fiscal_deliveries')),
      truncate: await tryOnce(() => app.query('TRUNCATE public.fiscal_deliveries')),
      deleteExport: await tryOnce(() => app.query('DELETE FROM public.fiscal_batch_exports')),
    }));
    expect(viaApp.update?.code).toBe('42501');
    expect(viaApp.del?.code).toBe('42501');
    expect(viaApp.truncate?.code).toBe('42501');
    expect(viaApp.deleteExport?.code).toBe('42501');
    await admin.query('BEGIN');
    const viaOwner = {
      update: await pgFailure(admin.query("UPDATE public.fiscal_deliveries SET outcome = 'recusado' WHERE tenant_id = $1", [tenantId])),
    };
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    const del = await pgFailure(admin.query('DELETE FROM public.fiscal_deliveries WHERE tenant_id = $1', [tenantId]));
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    const truncate = await pgFailure(admin.query('TRUNCATE public.fiscal_deliveries'));
    await admin.query('ROLLBACK');
    for (const failure of [viaOwner.update, del, truncate]) expect(failure?.message).toContain('FISCAL');
  });

  it('gatilho: nota não autorizada, contador em simulação e arquivo de outra nota são recusados', async () => {
    const prod = setup(companyA, 'producao');
    const { document, xmlId } = await prod.issue();
    const other = await prod.issue();
    prod.provider.issueScript = () => outcome('rejeitada', { providerStatus: 'rejeitado', authority: 'sefaz', environment: 'producao', rejection: { code: '999', message: 'Rejeição SINTETICO' } });
    const rejected = await prod.issueRaw();
    expect(rejected.status).toBe('rejeitada');
    const sim = setup(companyA, 'simulacao');
    const simulated = await sim.issue();

    const insert = (documentId: string, extra: { kind?: string; outcome?: string; xml?: string | null; pdf?: string | null } = {}) => app.query(
      `INSERT INTO public.fiscal_deliveries (id, tenant_id, company_id, document_id, establishment_id, recipient_kind, recipient_mask, recipient_hash, trigger, idempotency_key,
        outcome, error_code, provider_message_id, environment, legally_valid, xml_file_id, pdf_file_id, link_expires_at, requested_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'x***@y.test', $7, 'manual', $8, $9, NULL, 'msg-1', 'producao', true, $10, $11, now() + interval '1 day', 'teste')`,
      [randomUUID(), companyA.tenantId, companyA.companyId, documentId, companyA.establishmentId, extra.kind ?? 'cliente', 'a'.repeat(64), `k-${randomUUID()}`, extra.outcome ?? 'enviado',
        extra.xml ?? null, extra.pdf ?? null]);

    const results = await asApp(companyA, async () => {
      const out: Record<string, { code?: string; message?: string } | null> = {};
      for (const [name, run] of Object.entries({
        naoAutorizada: () => insert(rejected.id),
        contadorSimulacao: () => insert(simulated.document.id, { kind: 'contador' }),
        arquivoDeOutraNota: () => insert(document.id, { xml: other.xmlId }),
        pdfNoLugarDoXml: () => insert(document.id, { xml: other.pdfId }),
        valida: () => insert(document.id, { xml: xmlId }),
      })) {
        await app.query('SAVEPOINT s');
        out[name] = await pgFailure(run());
        await app.query('ROLLBACK TO SAVEPOINT s');
      }
      return out;
    });
    expect(results.naoAutorizada?.message).toContain('FISCAL_DELIVERY_DOCUMENT_NOT_AUTHORIZED');
    expect(results.contadorSimulacao?.message).toContain('FISCAL_DELIVERY_NOT_LEGALLY_VALID');
    expect(results.arquivoDeOutraNota?.message).toContain('FISCAL_DELIVERY_FILE_MISMATCH');
    expect(results.pdfNoLugarDoXml?.message).toContain('FISCAL_DELIVERY_FILE_MISMATCH');
    expect(results.valida).toBeNull();
    // Registrar "não enviado" de nota rejeitada é permitido (o banco só recusa o que SAIU).
    expect(simulated.document.environment).toBe('simulacao');
  });

  it('configuração: padrão desligado, o contador exige e-mail, o corte vale por destinatário', async () => {
    const companyA = await company('12345678000195');
    const env = setup(companyA);
    expect(await env.delivery.getSettings(env.ctx(), companyA.establishmentId)).toMatchObject({ autoSendCustomer: false, autoSendAccountant: false, accountantEmail: null, autoSince: null });
    const saved = await env.delivery.putSettings(env.ctx({ actorId: 'dono-1' }), companyA.establishmentId, { autoSendCustomer: true, autoSendAccountant: true, accountantEmail: ACCOUNTANT });
    expect(saved).toMatchObject({ autoSendCustomer: true, autoSendAccountant: true, accountantEmail: ACCOUNTANT, updatedBy: 'dono-1' });
    expect(saved.autoCustomerSince).toBeTruthy();
    const off = await env.delivery.putSettings(env.ctx(), companyA.establishmentId, { autoSendCustomer: false, autoSendAccountant: false, accountantEmail: ACCOUNTANT });
    expect(off).toMatchObject({ autoSendCustomer: false, autoSendAccountant: false, autoSince: null });
    const bad = await asApp(companyA, () => pgFailure(app.query(
      `UPDATE public.fiscal_delivery_settings SET auto_send_accountant = true, accountant_email = NULL, auto_accountant_since = now() WHERE establishment_id = $1`, [companyA.establishmentId])));
    expect(bad?.constraint).toBe('fiscal_delivery_settings_accountant_check');
    const badEmail = await asApp(companyA, () => pgFailure(app.query("UPDATE public.fiscal_delivery_settings SET accountant_email = 'sem-arroba' WHERE establishment_id = $1", [companyA.establishmentId])));
    expect(badEmail?.constraint).toBe('fiscal_delivery_settings_email_check');
    await expect(env.delivery.putSettings(env.ctx(), randomUUID(), { autoSendCustomer: false, autoSendAccountant: false, accountantEmail: null })).rejects.toMatchObject({ code: 'FISCAL_DELIVERY_ESTABLISHMENT_NOT_FOUND' });
  });

  it('rotina automática no SQL real: só depois do corte, em produção, uma vez por destinatário', async () => {
    const companyB = await company('12345678000195');
    const env = setup(companyB);
    const before = await env.issue();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await env.delivery.putSettings(env.ctx(), companyB.establishmentId, { autoSendCustomer: false, autoSendAccountant: true, accountantEmail: ACCOUNTANT });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = await env.issue();
    const later = new Date(Date.now() + 20 * 60_000);
    const delivery = new FiscalDeliveryService({
      backend: postgresFiscalDeliveryBackend(database), channels: new StaticChannelResolver({ email: env.channel }), storage: env.storage, linkSecret: LINK_SECRET, publicBaseUrl: PUBLIC_BASE_URL,
      clock: { now: () => later },
    });
    const audit = async () => undefined;
    const report = await delivery.autoSend({ tenantId: companyB.tenantId, companyId: companyB.companyId }, { audit });
    expect(report).toMatchObject({ processed: 1, failed: 0 });
    expect(env.channel.sent).toHaveLength(1);
    expect(env.channel.sent[0]!.to).toBe(ACCOUNTANT);
    const rows = await asApp(companyB, () => app.query('SELECT document_id::text, recipient_kind, trigger, requested_by FROM public.fiscal_deliveries'));
    expect(rows.rows).toEqual([{ document_id: after.document.id, recipient_kind: 'contador', trigger: 'automatico', requested_by: 'sistema:envio-fiscal' }]);
    expect(rows.rows.some((row) => row.document_id === before.document.id)).toBe(false);
    expect(await delivery.autoSend({ tenantId: companyB.tenantId, companyId: companyB.companyId }, { audit })).toMatchObject({ processed: 0 });
    const duplicate = await asApp(companyB, () => pgFailure(app.query(
      `INSERT INTO public.fiscal_deliveries (id, tenant_id, company_id, document_id, establishment_id, recipient_kind, recipient_mask, recipient_hash, trigger, idempotency_key, outcome,
        error_code, provider_message_id, environment, legally_valid, link_expires_at, requested_by)
       VALUES ($1, $2, $3, $4, $5, 'contador', 'x***@y.test', $6, 'automatico', 'outra-chave-qualquer-01', 'enviado', NULL, 'm', 'producao', true, now() + interval '1 day', 'teste')`,
      [randomUUID(), companyB.tenantId, companyB.companyId, after.document.id, companyB.establishmentId, 'a'.repeat(64)])));
    // FIX-DS-B (B-03): a guarda "já saiu" (gatilho) recusa antes do índice único de uma linha automática por destinatário.
    expect(duplicate?.message).toContain('FISCAL_DELIVERY_ALREADY_SENT');
  });

  it('FIX-DS-B (B-03): envio manual que saiu impede o automático (rotina e gatilho do banco); o que não saiu não impede', async () => {
    const scope = await company('12345678000195');
    const env = setup(scope);
    await env.delivery.putSettings(env.ctx(), scope.establishmentId, { autoSendCustomer: true, autoSendAccountant: false, accountantEmail: null });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const manual = await env.issue();
    const refused = await env.issue();
    await env.delivery.sendToCustomer(env.ctx(), manual.document.id, { to: CUSTOMER, idempotencyKey: 'chave-integracao-b03-manual-01' });
    env.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_REJECTED', 'rejected'));
    await env.delivery.sendToCustomer(env.ctx(), refused.document.id, { to: CUSTOMER, idempotencyKey: 'chave-integracao-b03-manual-02' });
    const later = new Date(Date.now() + 20 * 60_000);
    const delivery = new FiscalDeliveryService({
      backend: postgresFiscalDeliveryBackend(database), channels: new StaticChannelResolver({ email: env.channel }), storage: env.storage, linkSecret: LINK_SECRET, publicBaseUrl: PUBLIC_BASE_URL,
      clock: { now: () => later },
    });
    const attempts = env.channel.attempts;
    await delivery.autoSend({ tenantId: scope.tenantId, companyId: scope.companyId }, { audit: async () => undefined });
    // A rotina não manda de novo a nota que já saiu à mão; a recusada vai (sem e-mail de cliente no cadastro: "não enviado").
    const rows = await asApp(scope, () => app.query("SELECT document_id::text AS document_id FROM public.fiscal_deliveries WHERE trigger = 'automatico'"));
    expect(rows.rows.map((row) => row.document_id)).toEqual([refused.document.id]);
    expect(env.channel.attempts).toBe(attempts);
    // Gatilho do banco: linha automática da nota que já saiu à mão é recusada, mesmo por fora do serviço.
    const duplicate = await asApp(scope, () => pgFailure(app.query(
      `INSERT INTO public.fiscal_deliveries (id, tenant_id, company_id, document_id, establishment_id, recipient_kind, recipient_mask, recipient_hash, trigger, idempotency_key, outcome,
        error_code, provider_message_id, environment, legally_valid, link_expires_at, requested_by)
       VALUES ($1, $2, $3, $4, $5, 'cliente', 'x***@y.test', $6, 'automatico', 'auto:cliente', 'enviado', NULL, 'm', 'producao', true, now() + interval '1 day', 'teste')`,
      [randomUUID(), scope.tenantId, scope.companyId, manual.document.id, scope.establishmentId, 'a'.repeat(64)])));
    expect(duplicate?.message).toContain('FISCAL_DELIVERY_ALREADY_SENT');
  });

  it('exportação: fila, claim, ZIP com emitido + evento + recebido (valor e situação) e transições da fila', async () => {
    const scope = await company('12345678000195');
    const env = setup(scope);
    const { document } = await env.issue();
    const competence = document.factDate.slice(0, 7);
    const eventId = (await env.issuance.get(env.actor(), document.id)).timeline[0]!.id;
    await env.archive.storeNow(env.system(), { documentId: document.id, kind: 'xml_evento', eventId, body: bytes(eventXml({ key: document.accessKey!, tpAmb: '1' })), source: 'open_notas_br' });

    // XML recebido: nota recebida + arquivo (o banco carimba pela recebida).
    const receivedId = randomUUID();
    const receivedKey = syntheticAccessKey('55', 801);
    const receivedXml = Buffer.from(nfeProcXml({ key: receivedKey, cnpj: '99888777000166', tpAmb: '1' }), 'utf8');
    const objectKey = `fiscal/${scope.tenantId}/${scope.companyId}/${competence}/${receivedKey}-xml_recebido-${sha(receivedXml).slice(0, 16)}.xml`;
    await env.storage.putObject({ key: objectKey, body: receivedXml });
    await asAppCommit(scope, async () => {
      await app.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, total_cents,
          issued_at, provider_status, payload_kind, created_by) VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, '99888777000166', 55000, $6, 'autorizada', 'completo', 'teste')`,
      [receivedId, scope.tenantId, scope.companyId, scope.establishmentId, receivedKey, `${competence}-10T15:00:00Z`]);
      await app.query(`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
          size_bytes, sha256, retention_class, retention_policy_version, created_by) VALUES ($1, $2, $3, $4, 'xml_recebido', 'open_notas_br', 'producao', $5, $6, $7, 'application/xml', $8, $9, 'nota_fiscal', 1, 'teste')`,
      [randomUUID(), scope.tenantId, scope.companyId, receivedId, scope.establishmentId, competence, objectKey, receivedXml.length, sha(receivedXml)]);
    });

    const queued = await env.exporter.requestExport(env.ctx(), { establishmentId: scope.establishmentId, competence });
    expect(queued).toMatchObject({ replay: false, export: { status: 'pendente' } });
    expect(await env.exporter.requestExport(env.ctx(), { establishmentId: scope.establishmentId, competence })).toMatchObject({ replay: true, export: { id: queued.export.id } });
    // Sem a trava da empresa B: o pedido de A não é visto por B.
    const report = await env.exporter.runPending({ tenantId: scope.tenantId, companyId: scope.companyId }, { audit: async () => undefined });
    expect(report.failed).toBe(0);
    expect(report.processed).toBeGreaterThanOrEqual(1);
    const ready = (await env.exporter.getExport(env.ctx(), queued.export.id)).export;
    expect(ready).toMatchObject({ status: 'pronta', environment: 'producao' });
    expect(ready.fileCount).toBeGreaterThanOrEqual(3);

    const zip = readZip(env.storage.objects.get(env.storage.puts.at(-1)!)!.body);
    const manifest = zip.get('manifesto.csv')!.toString('utf8').trim().split('\r\n').map((line) => line.split(','));
    const mine = manifest.filter((row) => row[0] === document.accessKey || row[0] === receivedKey);
    expect(mine.map((row) => [row[1], row[2], row[3]]).sort()).toEqual([
      ['xml_autorizado', 'autorizada', '100.00'], ['xml_evento', 'emissao:sucesso', ''], ['xml_recebido', 'autorizada', '550.00'],
    ].sort());
    for (const row of manifest.slice(1)) expect(sha(zip.get(row[5]!)!)).toBe(row[4]);

    const download = await env.exporter.downloadUrl(env.ctx(), queued.export.id);
    expect(download.expiresInSeconds).toBe(300);

    // A fila: pronta é final; o pedido não muda.
    const finals = await asApp(scope, async () => ({
      reopen: await tryOnce(() => app.query("UPDATE public.fiscal_batch_exports SET status = 'pendente' WHERE id = $1", [queued.export.id])),
      rewrite: await tryOnce(() => app.query("UPDATE public.fiscal_batch_exports SET competence = '2026-01' WHERE id = $1", [queued.export.id])),
    }));
    expect(finals.reopen?.message).toContain('FISCAL_EXPORT_FINAL');
    expect(finals.rewrite?.message).toMatch(/FISCAL_EXPORT_(REQUEST_IMMUTABLE|FINAL)/u);
    // Depois do prazo o ZIP é apagado do armazenamento e a linha ganha a data (único ajuste que o gatilho aceita numa pronta).
    const afterExpiry = new FiscalBatchExportService({ backend: postgresFiscalDeliveryBackend(database), storage: env.storage, clock: { now: () => new Date(Date.now() + 8 * 86_400_000) } });
    const zipKey = env.storage.puts.at(-1)!;
    expect(await afterExpiry.runPending({ tenantId: scope.tenantId, companyId: scope.companyId }, { audit: async () => undefined })).toMatchObject({ purged: 1 });
    expect(env.storage.objects.has(zipKey)).toBe(false);
    expect((await env.exporter.getExport(env.ctx(), queued.export.id)).export.objectPurgedAt).toBeTruthy();
    const purgedAgain = await asApp(scope, () => tryOnce(() => app.query("UPDATE public.fiscal_batch_exports SET object_purged_at = now() WHERE id = $1", [queued.export.id])));
    expect(purgedAgain?.message).toContain('FISCAL_EXPORT_FINAL');
    const skipping = await env.exporter.requestExport(env.ctx(), { establishmentId: scope.establishmentId, competence: '2020-01' });
    const skip = await asApp(scope, () => pgFailure(app.query("UPDATE public.fiscal_batch_exports SET status = 'pronta' WHERE id = $1", [skipping.export.id])));
    expect(skip?.message).toMatch(/FISCAL_EXPORT_TRANSITION|ready_check/u);
  });

  async function asAppCommit(scope: { tenantId: string; companyId: string }, work: () => Promise<void>): Promise<void> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      await work();
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }
});
