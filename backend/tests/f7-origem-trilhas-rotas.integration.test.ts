import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { runReadOnly, writingOnlyTo } from '../api/src/database/read-only.js';
import { EXTERNAL_READ_TABLES } from '../api/src/function-catalog/audited-reads.js';
import { DrizzleIntegrationOAuthAuditRecorder, DrizzleIntegrationOAuthGrantRepository } from '../api/src/integration-connections/drizzle-integration-oauth.repository.js';
import { validEnv } from './helpers/env.js';
import { inScope } from './helpers/f7-acoes-previa.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import type { IntegrationOAuthGrantRecord } from '../api/src/integration-connections/index.js';
import type { Scope } from './helpers/f7-acoes-previa.js';

/*
 * F7-FIX-SEG-3 no Postgres real (papel da aplicação, RLS forçado):
 *   B1   toda trilha em que fica o nome de uma pessoa diz por qual conexão veio, ou está na lista de fora com o motivo;
 *   B4   a exceção do Google só grava nas duas tabelas dela, e isso é conferido antes de gravar;
 *   M3   renovar o acesso não reativa a conta que a pessoa desligou no meio.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const up = readFileSync(new URL('20270101001830_f7_origem_trilhas_rotas.sql', scripts), 'utf8');
const down = readFileSync(new URL('down/20270101001830_f7_origem_trilhas_rotas.sql', scripts), 'utf8');
const TRAILS = [...up.slice(up.indexOf('ARRAY['), up.indexOf('];')).matchAll(/'(\w+)'/gu)].map(([, name]) => name!);
const VIA = 'via_connection_id::text AS c, via_client_name AS n, via_function_key AS f, via_operation_id::text AS o';

/** Parecem trilha pelo nome e não levam a origem. Tabela nova: ou ganha as colunas, ou entra aqui com o motivo. */
const WITHOUT_ORIGIN: Record<string, string> = {
  accounting_event_cursors: 'posição de leitura', accounting_events: 'derivado do razão',
  auth_login_attempts: 'entrada da pessoa', auth_session_audit_events: 'entrada da pessoa', external_identity_audit_events: 'entrada da pessoa',
  billing_events: 'cobrança do próprio DZ23', invoice_history: 'espelho do Stripe',
  inbox_channel_delivery_events: 'aviso do provedor', inbox_channel_events: 'aviso do provedor', provider_webhook_events: 'aviso do provedor', webhook_events: 'aviso do provedor',
  webhook_outbound_events: 'fila de saída', privacy_purge_events: 'rotina de guarda', sofia_conversation_log: 'conversa com a Sofia',
  fin_payment_approvals: 'a decisão é da pessoa na tela, e a trilha geral, gravada junto, leva a origem', fiscal_standing_approvals: 'autorização permanente que o dono dá na tela; a trilha fiscal leva a origem',
};

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describeWithDatabase('F7-FIX-SEG-3: origem nas trilhas das rotas, exceção do Google e renovação do acesso', () => {
  const tenantId = randomUUID();
  const scope: Scope = { tenantId, companyId: randomUUID() };
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  const rows = (text: string, values: unknown[] = []) => inScope(admin, scope, async () => (await admin.query<Record<string, unknown>>(text, values)).rows);
  const run = (statement: string) => database.withTenantScope(scope, async (tx) => (await tx.execute(sql.raw(statement))).rows);
  const codeOf = (work: Promise<unknown>) => work.then(() => 'NENHUM_ERRO', (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code ?? String(error));
  const origin: AuditOrigin = { connectionId: randomUUID(), clientName: 'Assistente SINTETICO', functionKey: 'sintetico.criar', operationId: randomUUID() };
  const via = { c: origin.connectionId, n: origin.clientName, f: origin.functionKey, o: origin.operationId };
  const nobody = { c: null, n: null, f: null, o: null };
  const asAi = <T>(work: () => Promise<T>) => runWithAuditOrigin(async (mark) => { mark(origin); return work(); });
  const grant = (over: Partial<IntegrationOAuthGrantRecord> = {}): IntegrationOAuthGrantRecord => ({
    ...scope, id: randomUUID(), providerId: 'google_workspace', tokenEnvelope: { sintetico: 'velho' } as never, scopes: ['calendar'], tokenType: 'Bearer', status: 'active', version: 1,
    connectedByActorId: 'ana', createdAt: new Date(), updatedAt: new Date(), ...over,
  } as IntegrationOAuthGrantRecord);

  beforeAll(async () => {
    await admin.connect();
    await rows("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1::uuid, $1::text, 'SINTETICO', 'active')", [tenantId]);
    await rows("INSERT INTO public.companies (id, tenant_id, slug, name, status, timezone) VALUES ($1::uuid, $2, $1::text, 'SINTETICO', 'active', 'America/Manaus')", [scope.companyId, tenantId]);
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
  });
  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    for (const table of ['integration_oauth_audit_events', 'document_audit_events', 'document_upload_sessions', 'integration_oauth_grants', 'companies']) {
      await rows(`ALTER TABLE public.${table} DISABLE TRIGGER USER`).catch(() => undefined);
      await rows(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
      await rows(`ALTER TABLE public.${table} ENABLE TRIGGER USER`).catch(() => undefined);
    }
    await rows('DELETE FROM public.tenants WHERE id = $1::uuid', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('B1, vigia: toda tabela com cara de trilha tem a origem lida da transação, ou está na lista de fora', async () => {
    const seen = (await admin.query<{ name: string; defaults: number }>(`SELECT c.relname AS name,
        (SELECT count(*)::int FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = c.oid AND a.attname LIKE 'via\\_%' AND pg_get_expr(d.adbin, d.adrelid) LIKE '%dz23.via_%') AS defaults
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname ~ '(audit|_events?$|_history$|event_cursors$|_log$|login_attempts$|_approvals$)' ORDER BY 1`)).rows;
    expect(seen.filter(({ name, defaults }) => defaults !== 4 && WITHOUT_ORIGIN[name] === undefined)).toEqual([]);
    expect(seen.filter(({ name, defaults }) => defaults > 0 && WITHOUT_ORIGIN[name] !== undefined)).toEqual([]);
    expect(TRAILS.filter((name) => !seen.some((row) => row.name === name && row.defaults === 4))).toEqual([]);
  });

  it('B1: a consulta à agenda e o documento dizem que foi a IA; a pessoa na tela não leva origem', async () => {
    const recorder = new DrizzleIntegrationOAuthAuditRecorder(database);
    const google = (operation: string) => recorder.record({ ...scope, actorId: 'ana', providerId: 'google_workspace', operation: operation as never, outcome: 'success', occurredAt: new Date() });
    // A trilha dos documentos só aceita um alvo que exista na empresa.
    const upload = randomUUID();
    await rows(`INSERT INTO public.document_upload_sessions (id, tenant_id, company_id, idempotency_key_hash, request_fingerprint, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, repeat('a', 64), repeat('a', 64), $4, 'a.pdf', 'application/pdf', 1, repeat('a', 64), 'reserved', 'ana', now(), now())`, [upload, tenantId, scope.companyId, `sintetico/${upload}.pdf`]);
    const documentOf = (request: string) => run(`INSERT INTO public.document_audit_events (id, tenant_id, company_id, target_type, target_id, actor_id, action, request_id, occurred_at) VALUES (gen_random_uuid(), '${tenantId}', '${scope.companyId}', 'upload', '${upload}', 'ana', 'document.upload_reserved', '${request}', now())`);
    await google('list_messages');
    await documentOf('tela');
    // Como no despacho: a consulta à agenda roda em somente leitura, com a origem da conexão.
    await asAi(() => runReadOnly('estrito', () => google('list_events')));
    await asAi(() => documentOf('ia'));
    expect(await rows(`SELECT operation, ${VIA} FROM public.integration_oauth_audit_events WHERE tenant_id::text = $1 ORDER BY operation`, [tenantId])).toEqual([{ operation: 'list_events', ...via }, { operation: 'list_messages', ...nobody }]);
    expect(await rows(`SELECT request_id AS r, ${VIA} FROM public.document_audit_events WHERE tenant_id::text = $1 ORDER BY request_id`, [tenantId])).toEqual([{ r: 'ia', ...via }, { r: 'tela', ...nobody }]);
    expect(await codeOf(run("UPDATE public.document_audit_events SET via_client_name = 'outro'"))).not.toBe('NENHUM_ERRO');
  });

  it('B4: no meio da consulta, a manutenção do Google só grava nas duas tabelas dela', async () => {
    const escape = () => writingOnlyTo(EXTERNAL_READ_TABLES, () => database.withTenantScope(scope, async (tx) => {
      await tx.execute(sql.raw(`INSERT INTO public.integration_oauth_audit_events (id, tenant_id, company_id, actor_id, provider_id, operation, outcome, occurred_at) VALUES (gen_random_uuid(), '${tenantId}', '${scope.companyId}', 'escapou', 'google_workspace', 'list_events', 'success', now())`));
      await tx.execute(sql.raw("UPDATE public.companies SET name = 'mudou'"));
    }));
    expect(await runReadOnly('estrito', async (report) => [await codeOf(escape()), report.blocked])).toEqual(['25006', ['gravou em public.companies']]);
    expect(await rows("SELECT 1 FROM public.integration_oauth_audit_events WHERE actor_id = 'escapou'")).toEqual([]);
    expect(await rows('SELECT name FROM public.companies WHERE id = $1::uuid', [scope.companyId])).toEqual([{ name: 'SINTETICO' }]);
    // Depois dela, a consulta volta a não gravar nada; e fora de consulta nada muda.
    expect(await runReadOnly('estrito', async () => { await codeOf(escape()); return codeOf(run("UPDATE public.companies SET name = 'mudou'")); })).toBe('25006');
    expect(await codeOf(writingOnlyTo(EXTERNAL_READ_TABLES, () => run("UPDATE public.companies SET name = 'SINTETICO'")))).toBe('NENHUM_ERRO');
  });

  it('M3: renovação que termina depois do desligamento não reativa, e a que termina antes não sobra ativa, também em consulta despachada', async () => {
    const grants = new DrizzleIntegrationOAuthGrantRepository(database);
    const first = await grants.upsert(grant());
    const renewed = { ...first, tokenEnvelope: { sintetico: 'novo' } as never, version: 2, updatedAt: new Date() };
    expect(await runReadOnly('estrito', () => grants.refresh(renewed, 1))).toMatchObject({ status: 'active', version: 2 });
    // A mesma renovação de novo: outra já passou.
    expect(await grants.refresh(renewed, 1)).toBeNull();
    expect(await grants.revoke(scope, 'google_workspace', new Date())).toMatchObject({ status: 'revoked' });
    expect(await runReadOnly('estrito', () => grants.refresh({ ...renewed, version: 3 }, 2))).toBeNull();
    expect(await grants.find(scope, 'google_workspace')).toMatchObject({ status: 'revoked', version: 2 });
    // Ao mesmo tempo, em conexões diferentes do banco.
    for (let round = 0; round < 25; round += 1) {
      const live = await grants.upsert({ ...first, version: 10 + round, updatedAt: new Date() });
      await Promise.all([grants.refresh({ ...live, version: live.version + 100 }, live.version), grants.revoke(scope, 'google_workspace', new Date())]);
      expect(await grants.find(scope, 'google_workspace'), `rodada ${round}`).toMatchObject({ status: 'revoked' });
    }
  });

  it('o down recusa com origem gravada e fora de transação; sem dado, desce e sobe igual', async () => {
    const names = TRAILS.map((name) => `public.${name}`);
    const shape = async () => (await admin.query("SELECT table_name, column_name, data_type, column_default FROM information_schema.columns WHERE table_schema = 'public' AND 'public.' || table_name = ANY($1) ORDER BY 1, 2", [names])).rows
      .concat((await admin.query('SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = ANY($1::regclass[]) ORDER BY 1', [names])).rows)
      .concat((await admin.query('SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ANY($1::regclass[]) ORDER BY 1', [names])).rows)
      .concat((await admin.query('SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = ANY($1::regclass[]) AND NOT tgisinternal ORDER BY 1', [names])).rows)
      .concat((await admin.query("SELECT table_name, column_name, privilege_type, grantee FROM information_schema.column_privileges WHERE 'public.' || table_name = ANY($1) ORDER BY 1, 2, 3, 4", [names])).rows);
    await expect(admin.query(down.slice(down.indexOf('DO $f7seg3_down$'), down.indexOf('SET LOCAL search_path TO DEFAULT;')))).rejects.toThrow(/DOWN_NOT_IN_TRANSACTION/u);
    await admin.query('BEGIN');
    try { await expect(admin.query(down)).rejects.toThrow(/ORIGEM_ROTAS_DOWN_COM_DADOS:trilhas=[1-9]/u); } finally { await admin.query('ROLLBACK'); }
    await admin.query('BEGIN');
    try {
      for (const name of names) {
        const { rows: [before] } = await admin.query<{ forced: boolean }>('SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = $1::regclass', [name]);
        await admin.query(`ALTER TABLE ${name} DISABLE TRIGGER USER`);
        await admin.query(`ALTER TABLE ${name} NO FORCE ROW LEVEL SECURITY`);
        await admin.query(`DELETE FROM ${name} WHERE via_connection_id IS NOT NULL`);
        if (before!.forced) await admin.query(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`);
        await admin.query(`ALTER TABLE ${name} ENABLE TRIGGER USER`);
      }
      const before = await shape();
      await admin.query(down);
      expect(await shape()).not.toEqual(before);
      await admin.query(up);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});