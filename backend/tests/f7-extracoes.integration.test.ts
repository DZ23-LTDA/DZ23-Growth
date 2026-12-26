import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ExtractionService, PostgresExtractionRepository } from '../api/src/ai/extraction/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { InMemoryFinanceAttachmentStore, postgresFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { syntheticPdf } from './f3-pdf-fixtures.js';
import { OWNER, connect, inScope } from './helpers/f7-acoes-previa.js';
import { nota2026Xml } from './helpers/nfe-reforma-fixtures.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent, AuditRequest } from '../api/src/audit-trail/index.js';
import type { ConfirmFields, ExtractionContext } from '../api/src/ai/extraction/index.js';
import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { Scope } from './helpers/f7-acoes-previa.js';

/*
 * F7-C4 no Postgres real (papel da aplicação, RLS forçado): dois confirmar juntos dão um título, queda antes do fim não grava nada, e
 * outra empresa não lê nem grava. O armazenamento de arquivos é de memória. Dados SINTETICOS; a limpeza apaga só este inquilino.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101001000_f7_extracoes.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101001000_f7_extracoes.sql', scripts), 'utf8');
const attachmentDownSql = readFileSync(new URL('down/20270101001800_f7_anexo_xml_da_nota.sql', scripts), 'utf8');
const BOLETO = '00190500954014481606906809350314415000000012345';
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describeWithDatabase('F7-C4: leitura com conferência no Postgres real', () => {
  const tenantId = randomUUID();
  const A: Scope = { tenantId, companyId: randomUUID() };
  const B: Scope = { tenantId, companyId: randomUUID() };
  const admin = new Client({ connectionString: migrationUrl });
  const files = new InMemoryFinanceAttachmentStore();
  let databases: DatabaseService[];
  let onAudit: ((event: AuditEvent, tx: DatabaseTransaction) => Promise<void>) | undefined;
  let serial = 0;

  const serviceOn = (database: DatabaseService) => new ExtractionService<DatabaseTransaction>({
    titles: postgresFinanceTitlesBackend(database), repository: new PostgresExtractionRepository(), files, mediaReader: null, now: () => new Date('2027-01-10T15:00:00.000Z'),
  });
  const contextOn = (database: DatabaseService, scope = A): ExtractionContext => ({
    scope, actorId: 'ana', access: OWNER, warn: () => undefined,
    audit: async (event, tx) => {
      const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
      const request: AuditRequest = { id: 'pedido-SINTETICO', actor: { id: 'ana', tenantId: scope.tenantId, companyId: scope.companyId } } as AuditRequest;
      await trail.recordInTransaction(request, { ...event, scope }, tx!);
      await onAudit?.(event as AuditEvent, tx!);
    },
  });
  const rows = (text: string, values: unknown[] = [], scope = A) => inScope(admin, scope, async () => (await admin.query<Record<string, unknown>>(text, values)).rows);
  const count = async (table: string, scope = A) => Number((await rows(`SELECT count(*) AS n FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId], scope))[0]!.n);
  const totals = async () => ({ titles: await count('fin_documents'), installments: await count('fin_installments'), attachments: await count('fin_document_attachments') });
  const fields = (extra: Partial<ConfirmFields> = {}): ConfirmFields => ({ direction: 'pagar', amountCents: 123456, installments: [{ dueDate: '2027-01-20', amountCents: 123456 }], description: 'Conta SINTETICA',
    categoryId: defaultCategoryId(A, 'aluguel'), costCenterId: null, partyId: null, documentNumber: null, competenceDate: '2027-01-10', boletoLine: null, ...extra });
  const pdf = () => { serial += 1; return syntheticPdf([[[40, 700, 'Valor: R$ 1.234,56'], [40, 680, 'Vencimento 20/01/2027'], [40, 660, `Via ${serial}`]]]); };
  const submit = (content = pdf(), database = databases[0]!) => serviceOn(database).submit(contextOn(database), { content, fileName: 'conta.pdf', declaredType: null, documentKind: 'boleto', allowExternalReading: false });
  const confirm = (id: string, input: ConfirmFields, previewHash: string | null, database = databases[0]!) => serviceOn(database).confirm(contextOn(database), id, { fields: input, previewHash });
  const previewOf = async (id: string, input = fields()) => { const shown = await confirm(id, input, null); if (shown.confirmed) throw new Error('confirmou sem prévia'); return shown; };
  const outcome = (promise: Promise<unknown>) => promise.then(() => 'NENHUM_ERRO', (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code ?? 'SEM_CODIGO');

  beforeAll(async () => {
    await admin.connect();
    databases = [connect(appUrl), connect(appUrl)];
    await inScope(admin, A, async () => { await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1::uuid, $1::text, 'SINTETICO', 'active')", [tenantId]); });
    for (const scope of [A, B]) {
      await inScope(admin, scope, async () => { await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status, timezone) VALUES ($1::uuid, $2, $1::text, 'SINTETICO', 'active', 'America/Manaus')", [scope.companyId, tenantId]); });
      await databases[0]!.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    }
  });
  beforeEach(() => { onAudit = undefined; });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    const wanted = ['sofia_extractions', 'fin_document_attachments', 'fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'accounting_event_log', 'fin_documents', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'audit_trail', 'companies'];
    try {
      const known = (await admin.query<{ name: string }>("SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relname = ANY($1::text[])", [wanted])).rows.map((row) => row.name);
      for (const scope of [A, B]) await inScope(admin, scope, async () => {
        const tables = wanted.filter((table) => known.includes(table));
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) {
          const where = `tenant_id::text = $1 AND ${table === 'companies' ? 'id' : 'company_id'}::text = $2`;
          if (table === 'fin_categories') await admin.query(`UPDATE public.${table} SET parent_id = NULL WHERE ${where}`, [tenantId, scope.companyId]);
          await admin.query(`DELETE FROM public.${table} WHERE ${where}`, [tenantId, scope.companyId]);
        }
        await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      });
      await admin.query('DELETE FROM public.tenants WHERE id = $1::uuid', [tenantId]);
    } finally {
      await Promise.all([admin.end(), ...databases.map((database) => database.shutdown())]);
    }
  });

  it('ler e ver a prévia: 0 títulos; confirmar: 1 título em aberto com o arquivo, e os trechos somem', async () => {
    const read = await submit();
    expect(read).toMatchObject({ status: 'aguardando_conferencia', documentKind: 'boleto' });
    const { previewHash } = await previewOf(read.id);
    expect(await totals()).toEqual({ titles: 0, installments: 0, attachments: 0 });
    const done = await confirm(read.id, fields(), previewHash);
    if (!done.confirmed) throw new Error('não confirmou');
    expect(await totals()).toEqual({ titles: 1, installments: 1, attachments: 1 });
    expect(await count('fin_settlements')).toBe(0);
    expect(await rows('SELECT status, document_id::text AS document, fields, concluded_by FROM public.sofia_extractions WHERE id = $1', [read.id])).toEqual([{ status: 'confirmada', document: done.documentId, fields: [], concluded_by: 'ana' }]);
    expect((await rows("SELECT action FROM public.audit_trail WHERE record_id = $1 ORDER BY action", [read.id])).map((row) => row.action)).toEqual(['sofia.extraction.confirm', 'sofia.extraction.create']);
  });

  it('nota em XML: confirmar lança o título com o XML anexado, uma vez só; a volta da migração recusa enquanto houver XML e nada muda', async () => {
    const before = await totals();
    const read = await serviceOn(databases[0]!).submit(contextOn(databases[0]!), { content: Buffer.from(nota2026Xml()), fileName: 'nota.xml', declaredType: null, documentKind: null, allowExternalReading: false });
    const shown = await previewOf(read.id);
    expect(shown.preview.attached).toBe(true);
    const done = await confirm(read.id, fields(), shown.previewHash);
    expect(done).toMatchObject({ confirmed: true, attached: true, replayed: false });
    expect(await confirm(read.id, fields(), shown.previewHash)).toEqual({ ...done, replayed: true });
    expect(await totals()).toEqual({ titles: before.titles + 1, installments: before.installments + 1, attachments: before.attachments + 1 });
    expect(await rows("SELECT mime, file_name FROM public.fin_document_attachments WHERE document_id = $1", [done.confirmed ? done.documentId : ''])).toEqual([{ mime: 'application/xml', file_name: 'nota.xml' }]);
    expect(await rows('SELECT status, media_type, document_id IS NOT NULL AS linked FROM public.sofia_extractions WHERE id = $1', [read.id])).toEqual([{ status: 'confirmada', media_type: 'application/xml', linked: true }]);
    const check = async () => (await admin.query("SELECT pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conname = 'fin_document_attachments_mime_check'")).rows;
    const current = await check();
    await admin.query('BEGIN');
    await expect(admin.query(attachmentDownSql)).rejects.toThrow(/DZ23_F7_ANEXO_XML_DOWN_COM_DADOS/u);
    await admin.query('ROLLBACK');
    expect(await check()).toEqual(current);
  });

  it('dois confirmar ao mesmo tempo, em conexões diferentes: 1 título, e a segunda resposta é o mesmo', async () => {
    const before = await totals();
    const { id } = await submit();
    const { previewHash } = await previewOf(id);
    const results = await Promise.all([0, 1, 0, 1].map((index) => confirm(id, fields(), previewHash, databases[index]!)));
    expect(new Set(results.map((result) => (result.confirmed ? result.documentId : 'previa'))).size).toBe(1);
    expect(results.filter((result) => result.confirmed && !result.replayed)).toHaveLength(1);
    expect(await totals()).toEqual({ titles: before.titles + 1, installments: before.installments + 1, attachments: before.attachments + 1 });
  });

  it('o mesmo boleto em dois arquivos, confirmados juntos: um lança e o outro recebe a prévia nova com o aviso', async () => {
    const before = await count('fin_documents');
    const input = fields({ boletoLine: BOLETO });
    const ids = [(await submit()).id, (await submit()).id];
    const hashes = [(await previewOf(ids[0]!, input)).previewHash, (await previewOf(ids[1]!, input)).previewHash];
    const results = await Promise.allSettled([0, 1].map((index) => confirm(ids[index]!, input, hashes[index]!, databases[index]!)));
    const refused = results.filter((result) => result.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toMatchObject({ code: 'SOFIA_EXTRACTION_PREVIEW_STALE', details: { preview: { warnings: expect.arrayContaining(['documento_ja_lancado']) } } });
    expect(await count('fin_documents')).toBe(before + 1);
  });

  it('o mesmo arquivo enviado duas vezes ao mesmo tempo: uma leitura só', async () => {
    const content = pdf();
    const results = await Promise.all([submit(content, databases[0]), submit(content, databases[1])]);
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    expect(results.filter((result) => !result.reused)).toHaveLength(1);
  });

  it.each(['trilha falha', 'conexão cai'] as const)('%s depois de criar o título e antes do fim: nada fica gravado, e confirmar de novo funciona', async (failure) => {
    const { id } = await submit();
    const { previewHash } = await previewOf(id);
    const before = await totals();
    onAudit = async (event, tx) => {
      if (event.action !== 'sofia.extraction.confirm') return;
      if (failure === 'conexão cai') await tx.execute(sql`SELECT pg_catalog.pg_terminate_backend(pg_catalog.pg_backend_pid())`);
      throw new Error('queda SINTETICA');
    };
    await expect(confirm(id, fields(), previewHash)).rejects.toThrow();
    expect(await totals()).toEqual(before);
    expect(await rows('SELECT status, document_id FROM public.sofia_extractions WHERE id = $1', [id])).toEqual([{ status: 'aguardando_conferencia', document_id: null }]);
    onAudit = undefined;
    expect(await confirm(id, fields(), previewHash)).toMatchObject({ confirmed: true, replayed: false });
    expect((await totals()).titles).toBe(before.titles + 1);
  });

  it('categoria de outra empresa não lança, e a leitura continua esperando', async () => {
    const { id } = await submit();
    const input = fields({ categoryId: defaultCategoryId(B, 'aluguel') });
    const { previewHash } = await previewOf(id, input);
    const before = await totals();
    await expect(confirm(id, input, previewHash)).rejects.toThrow();
    expect(await totals()).toEqual(before);
  });

  it('empresa B não vê, não confirma e não grava na empresa A; apagar é negado', async () => {
    const { id } = await submit();
    const database = databases[0]!;
    const stranger = contextOn(database, B);
    await expect(serviceOn(database).get(stranger, id)).rejects.toMatchObject({ code: 'SOFIA_EXTRACTION_NOT_FOUND', statusCode: 404 });
    await expect(serviceOn(database).refuse(stranger, id)).rejects.toMatchObject({ code: 'SOFIA_EXTRACTION_NOT_FOUND' });
    const inB = (query: Parameters<DatabaseTransaction['execute']>[0]) => database.withTenantScope(B, (tx) => tx.execute(query));
    expect((await inB(sql`SELECT 1 FROM public.sofia_extractions`)).rows).toEqual([]);
    expect((await inB(sql`UPDATE public.sofia_extractions SET message_code = 'x' WHERE id = ${id}::uuid RETURNING id`)).rows).toEqual([]);
    expect(await outcome(inB(sql`INSERT INTO public.sofia_extractions (id, tenant_id, company_id, media_type, sha256, size_bytes, storage_key, file_name, created_by)
      VALUES (${randomUUID()}::uuid, ${tenantId}, ${A.companyId}, 'application/pdf', ${'a'.repeat(64)}, 1, 'x', 'x', 'bia')`))).toBe('42501');
    const inA = (query: Parameters<DatabaseTransaction['execute']>[0]) => database.withTenantScope(A, (tx) => tx.execute(query));
    expect(await outcome(inA(sql`DELETE FROM public.sofia_extractions WHERE id = ${id}::uuid`))).toBe('42501');
    expect(await outcome(inA(sql`UPDATE public.sofia_extractions SET created_by = 'bia' WHERE id = ${id}::uuid`))).toBe('42501');
  });

  it('o banco recusa voltar estado, confirmar sem título, guardar trecho depois de decidir e apontar título de outra empresa', async () => {
    const { id } = await submit();
    const inA = (query: Parameters<DatabaseTransaction['execute']>[0]) => databases[0]!.withTenantScope(A, (tx) => tx.execute(query));
    expect(await outcome(inA(sql`UPDATE public.sofia_extractions SET status = 'lendo' WHERE id = ${id}::uuid`))).toBe('23514');
    expect(await outcome(inA(sql`UPDATE public.sofia_extractions SET status = 'confirmada', fields = '[]', concluded_by = 'ana', concluded_at = now() WHERE id = ${id}::uuid`))).toBe('23514');
    expect(await outcome(inA(sql`UPDATE public.sofia_extractions SET status = 'recusada', concluded_by = 'ana', concluded_at = now() WHERE id = ${id}::uuid`))).toBe('23514');
    expect(await outcome(inA(sql`UPDATE public.sofia_extractions SET status = 'confirmada', fields = '[]', preview_hash = ${'a'.repeat(64)}, document_id = ${randomUUID()}::uuid, concluded_by = 'ana', concluded_at = now() WHERE id = ${id}::uuid`))).toBe('23503');
    await serviceOn(databases[0]!).refuse(contextOn(databases[0]!), id);
    expect(await outcome(inA(sql`UPDATE public.sofia_extractions SET message_code = 'x' WHERE id = ${id}::uuid`))).toBe('23514');
  });

  it('nota recebida que já virou conta: a consulta funciona com o papel da aplicação', async () => {
    const found = await databases[0]!.withTenantScope(A, (tx) => new PostgresExtractionRepository().receivedNoteHasPayable(tx, A, '3'.repeat(44)));
    expect(found).toBe(false);
  });

  it('down recusa fora de transação e com dado; sem dado, up, down e up deixam a mesma tabela', async () => {
    const shape = async () => (await admin.query(`SELECT c.column_name, c.data_type, c.is_nullable,
      has_column_privilege('dz23_app', 'public.sofia_extractions', c.column_name, 'UPDATE') AS muda FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = 'sofia_extractions' ORDER BY c.ordinal_position`)).rows;
    await expect(admin.query(downSql.replace("set_config('dz23.f7_down_xid'", "set_config('dz23.outra'"))).rejects.toThrow(/DOWN_NOT_IN_TRANSACTION/u);
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    try {
      await expect(admin.query(downSql)).rejects.toThrow(/DOWN_COM_DADOS/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      const before = await shape();
      expect(before.length).toBeGreaterThan(20);
      // Tudo desfeito no fim: as leituras dos testes voltam com o ROLLBACK.
      await admin.query('ALTER TABLE public.sofia_extractions NO FORCE ROW LEVEL SECURITY');
      await admin.query('DELETE FROM public.sofia_extractions');
      await admin.query('ALTER TABLE public.sofia_extractions FORCE ROW LEVEL SECURITY');
      await admin.query(downSql);
      expect(await admin.query("SELECT to_regclass('public.sofia_extractions') AS t, to_regproc('dz23_private.sofia_extractions_guard') AS f").then((result) => result.rows)).toEqual([{ t: null, f: null }]);
      await admin.query(upSql);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
