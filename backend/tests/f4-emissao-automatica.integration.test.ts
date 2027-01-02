import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresCertificateStore } from '../api/src/fiscal/certificates/index.js';
import { FiscalAutoIssueConsumer } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import { AutoIssuePendingsService } from '../api/src/fiscal/origins/auto-issue.pendings.js';
import { postgresAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { AUTO_ISSUE_PENDING_PREFIX } from '../api/src/fiscal/origins/auto-issue.types.js';
import { FiscalOriginError } from '../api/src/fiscal/origins/origin.types.js';
import { StandingApprovalService } from '../api/src/fiscal/origins/standing-approval.service.js';
import { CompanyTaxRulesService, postgresCompanyTaxRulesBackend, recordCompanyTaxRuleVersion } from '../api/src/fiscal/tax-rules/index.js';
import { validEnv } from './helpers/env.js';
import { runRoundsUntil } from './helpers/event-rounds.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { AutoIssuePort } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import type { AutoIssueAuditEvent } from '../api/src/fiscal/origins/auto-issue.types.js';

/*
 * F4-H2 no Postgres real (banco descartável dz23_f4_h2, todas as migrações até a 20261210001360):
 *   - autorização permanente e configuração: ligar pelo serviço; o gatilho recusa ligar com autorização revogada, de outro
 *     escopo ou de outro estabelecimento; autorização, revogação e remoção de certificado são só-inserção (app e migrador);
 *   - RLS forçada: a empresa B não lê nem grava autorização, configuração, pendência ou remoção da A;
 *   - consumidor `fiscal`: cursor por empresa; a empresa B não consome evento da A; lacuna vira pendência no banco e o cursor
 *     anda; pendência só muda de aberta para resolvida;
 *   - certificado removido: o atual passa a nenhum e o estado é "removido";
 *   - regras da empresa: lista e validação (versão nova) pelo SQL real;
 *   - o down recusa com dado.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const downSql = readFileSync(new URL('../api/src/database/migration/scripts/down/20261210001360_f4_emissao_automatica.sql', import.meta.url), 'utf8');

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-H2: emissão automática no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; message?: string; hint?: string }) => ({ code: failure.code, message: failure.message, hint: failure.hint }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-H2', 'active')", [companyId, tenantId, `company-f4h2-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO H2', $3, 'America/Sao_Paulo', 'teste:f4-h2') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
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

  const tryOnce = async (client: Client, run: () => Promise<unknown>) => {
    await client.query('SAVEPOINT tentativa');
    const failure = await pgFailure(run());
    await client.query('ROLLBACK TO SAVEPOINT tentativa');
    return failure;
  };

  const establishments = (scope: Scope) => async (asked: { tenantId: string; companyId: string }, id: string) =>
    (asked.companyId === scope.companyId && id === scope.establishmentId ? { id, name: 'Matriz SINTETICO H2', cnpj: '12345678000195', active: true, headOffice: true } : null);

  /** Evento contábil SINTETICO de baixa (payload do contrato; total 0), gravado pelo migrador como a F3 grava. */
  async function settlementEvent(scope: Scope, financeDocumentId: string): Promise<string> {
    const id = randomUUID();
    const settlementId = randomUUID();
    const result = await admin.query<{ seq: string }>(`
      WITH p AS (SELECT pg_catalog.jsonb_build_object('schemaVersion', 1, 'id', $1::text, 'type', 'finance.settlement.created', 'typeVersion', 1,
        'tenantId', $2::text, 'companyId', $3::text, 'establishmentId', NULL, 'occurredOn', '2026-12-11', 'competence', '2026-12', 'timezone', 'America/Sao_Paulo',
        'source', pg_catalog.jsonb_build_object('domain', 'finance', 'entity', 'fin_settlements', 'entityId', $4::text, 'eventId', $4::text),
        'direction', 'receber', 'currency', 'BRL', 'totalCents', 0, 'lines', '[]'::jsonb, 'refs', pg_catalog.jsonb_build_object('documentId', $5::text),
        'reversalOf', NULL, 'ruleVersion', pg_catalog.jsonb_build_object('money', 'half-away-v1'),
        'correlation', pg_catalog.jsonb_build_object('correlationId', NULL, 'causationId', NULL),
        'audit', pg_catalog.jsonb_build_object('actorId', 'teste:f4-h2', 'actorKind', 'system')) AS payload)
      INSERT INTO public.accounting_events (id, tenant_id, company_id, event_type, type_version, schema_version, occurred_on, competence, timezone, source_domain,
        source_entity, source_entity_id, source_event_id, direction, currency, total_cents, payload, payload_sha256, actor_id, actor_kind, created_by)
      SELECT $1::uuid, $2, $3, 'finance.settlement.created', 1, 1, '2026-12-11', '2026-12', 'America/Sao_Paulo', 'finance', 'fin_settlements', $4, $4, 'receber', 'BRL', 0,
        p.payload, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.payload::text, 'UTF8')), 'hex'), 'teste:f4-h2', 'system', 'teste:f4-h2' FROM p
      RETURNING seq::text AS seq`, [id, scope.tenantId, scope.companyId, settlementId, financeDocumentId]);
    return result.rows[0]!.seq;
  }

  /** Título do financeiro com origem venda (só o que o consumidor lê; gatilhos do razão fora, só nesta preparação). */
  async function financeDocument(scope: Scope, saleId: string): Promise<string> {
    const id = randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.fin_documents DISABLE TRIGGER USER');
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, origin, origin_ref, total_cents,
          installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, 'receber', 'Venda SINTETICO H2', '2026-12-11', 'venda', $4, 1000, 1, 'teste:f4-h2', 'teste:f4-h2')`, [id, scope.tenantId, scope.companyId, saleId]);
      await admin.query('ALTER TABLE public.fin_documents ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    return id;
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-H2', 'active')", [tenantId, `tenant-f4h2-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    const tables = ['fiscal_auto_issue_pendings', 'fiscal_auto_issue_settings', 'fiscal_standing_approval_revocations', 'fiscal_standing_approvals',
      'fiscal_certificate_removals', 'fiscal_certificates', 'fiscal_company_tax_rules', 'accounting_event_cursors', 'accounting_events', 'fin_documents'];
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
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

  it('ligar grava a autorização só-inserção; o gatilho recusa ligar sem autorização vigente do mesmo escopo e estabelecimento', async () => {
    const backend = postgresAutoIssueBackend(database);
    const service = new StandingApprovalService({ backend, establishments: establishments(companyA) });
    const preview = await service.preview(companyA, companyA.establishmentId, { trigger: 'ao_receber', models: ['nfe'] });
    const audits: AutoIssueAuditEvent[] = [];
    const enabled = await service.enable({ scope: companyA, actorId: 'dono-1', audit: async (event) => { audits.push(event); } }, companyA.establishmentId,
      { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: `chave-h2-integracao-${randomUUID()}` });
    expect(enabled.settings).toMatchObject({ enabled: true, trigger: 'ao_receber', models: ['nfe'], approval: { approvedBy: 'dono-1' } });
    const approvalId = enabled.settings.approval!.id;
    expect(audits.map((event) => event.action)).toEqual(['fiscal_setup.auto_issue.enable']);
    const active = await backend.transaction(companyA, (tx) => service.activeApproval(tx, companyA, companyA.establishmentId));
    expect(active).toMatchObject({ state: 'on', approval: { id: approvalId } });
    expect(enabled.settings.since).toBe(active.state === 'on' ? active.approval.approvedAt : null);

    await asApp(companyA, async () => {
      // Só-inserção: o app nem tem UPDATE/DELETE; o migrador esbarra no gatilho.
      expect(await tryOnce(app, () => app.query('UPDATE public.fiscal_standing_approvals SET shown_text = $1 WHERE id = $2', ['texto trocado SINTETICO de teste', approvalId]))).toMatchObject({ code: '42501' });
      expect(await tryOnce(app, () => app.query('DELETE FROM public.fiscal_standing_approvals WHERE id = $1', [approvalId]))).toMatchObject({ code: '42501' });
      expect(await tryOnce(app, () => app.query('DELETE FROM public.fiscal_auto_issue_settings WHERE establishment_id = $1', [companyA.establishmentId]))).toMatchObject({ code: '42501' });
      // Trocar o escopo sem autorização nova: o gatilho recusa.
      const mismatch = await tryOnce(app, () => app.query("UPDATE public.fiscal_auto_issue_settings SET models = ARRAY['nfe', 'nfse'] WHERE establishment_id = $1", [companyA.establishmentId]));
      expect(mismatch).toMatchObject({ code: '23514' });
      expect(mismatch!.message).toContain('FISCAL_AUTO_ISSUE_APPROVAL_MISMATCH');
    });
    await admin.query('BEGIN');
    expect(await tryOnce(admin, () => admin.query('DELETE FROM public.fiscal_standing_approvals WHERE id = $1', [approvalId]))).toMatchObject({ code: '42501', hint: 'DZ23_FISCAL_APPEND_ONLY' });
    expect(await tryOnce(admin, () => admin.query('UPDATE public.fiscal_standing_approvals SET approved_by = $1 WHERE id = $2', ['outro', approvalId]))).toMatchObject({ hint: 'DZ23_FISCAL_APPEND_ONLY' });
    await admin.query('ROLLBACK');

    // Revogada: ligar de novo com ela é recusado.
    await service.disable({ scope: companyA, actorId: 'admin-1', audit: async () => undefined }, companyA.establishmentId);
    await asApp(companyA, async () => {
      const revoked = await tryOnce(app, () => app.query(`UPDATE public.fiscal_auto_issue_settings SET enabled = true, standing_approval_id = $1, trigger = 'ao_receber',
          models = ARRAY['nfe'], preview_hash = $2, enabled_by = 'x', enabled_at = pg_catalog.now() WHERE establishment_id = $3`,
      [approvalId, preview.previewHash, companyA.establishmentId]));
      expect(revoked!.message).toContain('FISCAL_AUTO_ISSUE_APPROVAL_MISMATCH');
      expect((await app.query('SELECT reason FROM public.fiscal_standing_approval_revocations WHERE approval_id = $1', [approvalId])).rows).toEqual([{ reason: 'desligada' }]);
    });
  });

  it('FIX-O8: primeiro "ligar" com dois cliques simultâneos e a mesma chave → uma autorização; o segundo é repetição (sem 23505)', async () => {
    const companyC = await company('33444555000181');
    const backend = postgresAutoIssueBackend(database);
    const service = new StandingApprovalService({ backend, establishments: establishments(companyC) });
    const preview = await service.preview(companyC, companyC.establishmentId, { trigger: 'ao_receber', models: ['nfe'] });
    const key = `chave-h2-concorrente-${randomUUID()}`;
    const click = () => service.enable({ scope: companyC, actorId: 'dono-1', audit: async () => undefined }, companyC.establishmentId,
      { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: key });
    const results = await Promise.allSettled([click(), click(), click()]);
    const failures = results.filter((result) => result.status === 'rejected').map((result) => {
      const reason = (result as PromiseRejectedResult).reason as { code?: string; cause?: { code?: string; message?: string } };
      return `${reason.code ?? reason.cause?.code ?? ''} ${reason.cause?.message ?? ''}`;
    });
    expect(failures).toEqual([]);
    const settled = results.map((result) => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof click>>>).value);
    expect(settled.filter((result) => !result.replayed)).toHaveLength(1);
    const ids = new Set(settled.map((result) => result.settings.approval?.id));
    expect(ids.size).toBe(1);
    const { rows } = await admin.query<{ total: number }>('SELECT pg_catalog.count(*)::int AS total FROM public.fiscal_standing_approvals WHERE company_id = $1',
      [companyC.companyId]);
    expect(rows[0]!.total).toBe(1);
  });

  it('RLS: a empresa B não lê nem grava autorização, configuração ou pendência da A', async () => {
    await asApp(companyB, async () => {
      for (const table of ['fiscal_standing_approvals', 'fiscal_standing_approval_revocations', 'fiscal_auto_issue_settings', 'fiscal_auto_issue_pendings', 'fiscal_certificate_removals']) {
        const { rows } = await app.query<{ total: number }>(`SELECT pg_catalog.count(*)::int AS total FROM public.${table} WHERE tenant_id::text = $1 AND company_id::text = $2`, [tenantId, companyA.companyId]);
        expect(rows[0]!.total, table).toBe(0);
      }
      const forged = await tryOnce(app, () => app.query(`INSERT INTO public.fiscal_auto_issue_pendings (id, tenant_id, company_id, event_id, event_seq, dedupe_key, kind, reason_code,
          message, created_by) VALUES ($1, $2, $3, $4, 1, 'produto', 'nao_emitida', 'TESTE', 'Nota não emitida automaticamente: forjada SINTETICO', 'x')`,
      [randomUUID(), tenantId, companyA.companyId, randomUUID()]));
      expect(forged).toMatchObject({ code: '42501' });
    });
  });

  it('consumidor: cursor por empresa; B não consome evento da A; lacuna vira pendência no banco e o cursor anda', async () => {
    const backend = postgresAutoIssueBackend(database);
    const approvals = new StandingApprovalService({ backend, establishments: establishments(companyA) });
    const preview = await approvals.preview(companyA, companyA.establishmentId, { trigger: 'ao_receber', models: ['nfe'] });
    await approvals.enable({ scope: companyA, actorId: 'dono-1', audit: async () => undefined }, companyA.establishmentId,
      { trigger: 'ao_receber', models: ['nfe'], previewHash: preview.previewHash, confirm: true, idempotencyKey: `chave-h2-consumidor-${randomUUID()}` });
    const saleId = randomUUID();
    const documentA = await financeDocument(companyA, saleId);
    const seqA = await settlementEvent(companyA, documentA);
    const seqB = await settlementEvent(companyB, await financeDocument(companyB, randomUUID()));

    let previews = 0;
    const port: AutoIssuePort = {
      headOffice: async (scope) => (scope.companyId === companyA.companyId ? { id: companyA.establishmentId } : { id: companyB.establishmentId }),
      resolveOrigin: async (_scope, finance) => ({ origin: { kind: 'venda', id: finance.originRef! }, salesDocumentId: finance.originRef! }),
      groups: async () => [{ group: 'produto', types: ['nfe', 'nfce'] }],
      findByKey: async () => null,
      liveDocuments: async () => [],
      documents: async () => [],
      preview: async () => { previews += 1; throw new FiscalOriginError('FISCAL_ORIGIN_INCOMPLETE', 'Faltam dados para emitir a nota: Complete o cadastro do produto Mesa SINTETICO.'); },
      issue: async () => { throw new Error('não era para emitir'); },
    };
    const consumer = new FiscalAutoIssueConsumer({ backend, approvals, port, clock: { now: () => new Date(Date.now() + 5_000) }, graceMs: 0 });
    const audits: AutoIssueAuditEvent[] = [];
    const run = (scope: Scope) => consumer.run(scope, { audit: async (_scope, event) => { audits.push(event); }, issueAudit: async () => undefined });
    // JUNCAO-O10: o limite seguro do cursor (FIX-O17, `event-cursor.ts`) lê o retrato do SERVIDOR inteiro; com escrita concorrente
    // em outro banco do mesmo Postgres, UMA rodada pode parar antes do evento (anda até a marca de uma rodada anterior). Espera
    // determinística (FIX-O21B, `helpers/event-rounds.ts`): repete rodadas até o cursor chegar ao seq esperado (limite de rodadas, sem
    // passar dele) e soma o que cada uma fez — o total tem de ser o mesmo de uma rodada só (nada processado em dobro, nenhum bloqueio).
    const runUntil = async (scope: Scope, target: string) => {
      const { rounds, results } = await runRoundsUntil(() => run(scope), (round) => BigInt(String(round.cursor)) >= BigInt(target));
      const total = { processed: 0, issued: 0, pendings: 0, blocked: false, cursor: '0', rounds };
      for (const round of results) {
        total.processed += round.processed;
        total.issued += round.issued;
        total.pendings += round.pendings;
        total.blocked ||= round.blocked;
        total.cursor = String(round.cursor);
      }
      return total;
    };

    // Atraso visível: só quem tem a emissão ligada, só depois do prazo, e some quando a rotina lê.
    const delay = new AutoIssuePendingsService(backend);
    const inAnHour = new Date(Date.now() + 3_600_000);
    expect(await delay.delayedSince(companyA)).toBeNull();
    expect(await delay.delayedSince(companyA, inAnHour)).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(await delay.delayedSince(companyB, inAnHour)).toBeNull();

    // B não tem nada ligado: o cursor dele pula para o fim do log DELE, sem tocar no da A.
    const b = await runUntil(companyB, seqB);
    expect(b).toMatchObject({ processed: 0, issued: 0, pendings: 0, cursor: seqB });
    const a = await runUntil(companyA, seqA);
    expect(a).toMatchObject({ processed: 1, issued: 0, pendings: 1, blocked: false, cursor: seqA });
    expect(previews).toBe(1);
    expect(await delay.delayedSince(companyA, inAnHour)).toBeNull();
    expect(audits.map((event) => event.action)).toEqual(['fiscal.auto_issue.pending']);

    const cursors = await admin.query<{ company_id: string; last_seq: string }>(
      "SELECT company_id, last_seq::text AS last_seq FROM public.accounting_event_cursors WHERE tenant_id = $1 AND consumer = 'fiscal' ORDER BY company_id", [tenantId]);
    expect(Object.fromEntries(cursors.rows.map((row) => [row.company_id, row.last_seq]))).toEqual({ [companyA.companyId]: seqA, [companyB.companyId]: seqB });

    const pendings = new AutoIssuePendingsService(backend);
    const [pending] = await pendings.list(companyA, { status: 'aberta' });
    expect(pending).toMatchObject({ kind: 'nao_emitida', reasonCode: 'FISCAL_ORIGIN_INCOMPLETE', originKind: 'venda', originId: saleId, establishmentId: companyA.establishmentId });
    expect(pending!.message.startsWith(AUTO_ISSUE_PENDING_PREFIX)).toBe(true);
    expect(await pendings.list(companyB, {})).toEqual([]);

    // Rodar de novo não duplica nem reprocessa.
    expect(await run(companyA)).toMatchObject({ processed: 0, pendings: 0 });

    // Pendência: só aberta → resolvida, uma vez; o motivo não muda.
    await asApp(companyA, async () => {
      expect(await tryOnce(app, () => app.query('UPDATE public.fiscal_auto_issue_pendings SET message = $1 WHERE id = $2', ['Nota não emitida automaticamente: trocada', pending!.id])))
        .toMatchObject({ code: '42501' });
    });
    const resolved = await pendings.resolve({ scope: companyA, actorId: 'financeiro-1', audit: async () => undefined }, pending!.id, 'Completei o cadastro e emiti à mão.');
    expect(resolved).toMatchObject({ status: 'resolvida', resolvedBy: 'financeiro-1' });
    await asApp(companyA, async () => {
      const again = await tryOnce(app, () => app.query("UPDATE public.fiscal_auto_issue_pendings SET status = 'resolvida', resolution = 'de novo', resolved_by = 'x' WHERE id = $1", [pending!.id]));
      expect(again!.message).toContain('FISCAL_AUTO_ISSUE_PENDING_TRANSITION');
    });

    // FIX-O21B (T-O20-04): o evento novo é processado uma vez só e o cursor chega ao seq dele, em quantas rodadas forem precisas
    // (escrita em outro banco do mesmo servidor atrasa o cursor uma rodada). "Uma rodada quando ninguém mais escreve" é provado sem
    // depender do servidor em `f4-fix-o17.integration.test.ts` (`ownTransactionsWatermark`).
    const seqA2 = await settlementEvent(companyA, await financeDocument(companyA, randomUUID()));
    expect(await runUntil(companyA, seqA2)).toMatchObject({ processed: 1, pendings: 1, blocked: false, cursor: seqA2 });
  }, 60_000);

  it('certificado removido: só-inserção, o atual passa a nenhum, estado "removido", B não vê; bloqueio pela emissão automática ligada', async () => {
    const store = postgresCertificateStore(database);
    const certificateId = randomUUID();
    await store.transaction(companyA, (tx) => store.insertCertificate(tx, companyA, {
      id: certificateId, establishmentId: companyA.establishmentId, providerId: 'open_notas_br', providerCertificateRef: null, cnpj: '12345678000195',
      subject: 'CN=SINTETICO', issuer: 'CN=SINTETICO', serialNumber: '0A', notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2027-06-01T00:00:00.000Z',
      sha256Fingerprint: 'ab'.repeat(32), chainStatus: 'autoassinado', chainLength: 1, rootSubject: null, requestSha256: 'cd'.repeat(32),
      createdAt: new Date().toISOString(), createdBy: 'dono-1',
    }));
    expect(await store.transaction(companyA, (tx) => store.certificateState(tx, companyA, companyA.establishmentId))).toBe('active');
    expect(await store.transaction(companyA, (tx) => store.removalBlockers(tx, companyA, companyA.establishmentId))).toEqual({ pendingDocuments: 0, autoIssueEnabled: true });
    const saved = await store.transaction(companyA, (tx) => store.insertRemoval(tx, companyA, {
      certificateId, establishmentId: companyA.establishmentId, reason: 'Troca SINTETICA', removedBy: 'dono-1',
    }));
    expect(saved).toMatchObject({ certificateId, removedBy: 'dono-1' });
    expect(await store.transaction(companyA, (tx) => store.insertRemoval(tx, companyA, { certificateId, establishmentId: companyA.establishmentId, reason: 'de novo', removedBy: 'x' }))).toBeNull();
    expect(await store.transaction(companyA, (tx) => store.currentCertificate(tx, companyA, companyA.establishmentId))).toBeNull();
    expect(await store.transaction(companyA, (tx) => store.currentCertificates(tx, companyA))).toEqual([]);
    expect(await store.transaction(companyA, (tx) => store.certificateState(tx, companyA, companyA.establishmentId))).toBe('removed');
    expect(await store.transaction(companyB, (tx) => store.certificateState(tx, companyB, companyA.establishmentId))).toBe('none');
    await asApp(companyA, async () => {
      expect(await tryOnce(app, () => app.query('DELETE FROM public.fiscal_certificate_removals WHERE certificate_id = $1', [certificateId]))).toMatchObject({ code: '42501' });
    });
    await admin.query('BEGIN');
    expect(await tryOnce(admin, () => admin.query('DELETE FROM public.fiscal_certificate_removals WHERE certificate_id = $1', [certificateId]))).toMatchObject({ hint: 'DZ23_FISCAL_APPEND_ONLY' });
    await admin.query('ROLLBACK');
  });

  it('regras da empresa: lista com a fonte e o contador valida (versão nova) pelo SQL real; B não vê', async () => {
    const ruleId = randomUUID();
    await database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx as DatabaseTransaction, companyA, {
      ruleId, expectedVersion: null,
      content: {
        taxKind: 'icms', scope: { kind: 'empresa', companyId: companyA.companyId }, match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000, baseReductionPpm: 0,
        mvaPpm: null, cst: '00', csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null, scenarios: ['venda-interna-SINTETICO'], notes: null,
        source: { act: 'Configuração SINTETICA da empresa de teste', url: '', article: null, publishedOn: null, capturedOn: '2026-12-01', documentSha256: '',
          status: 'configurada_empresa', validatedBy: null },
      },
    }, 'dono-1'));
    const service = new CompanyTaxRulesService(postgresCompanyTaxRulesBackend(database, { now: () => new Date() }));
    const listed = await service.list(companyA);
    expect(listed.companyRules).toEqual([expect.objectContaining({ id: ruleId, version: 1, awaitingValidation: true })]);
    const validated = await service.validate({ scope: companyA, actorId: 'contador-1', audit: async () => undefined }, ruleId, { expectedVersion: 1 });
    expect(validated).toMatchObject({ replayed: false, rule: { version: 2, source: { validatedBy: 'contador-1' }, awaitingValidation: false } });
    expect((await service.list(companyA)).companyRules).toEqual([expect.objectContaining({ id: ruleId, version: 2 })]);
    expect((await service.list(companyB)).companyRules).toEqual([]);
  });

  it('o down recusa enquanto houver dado (transação desfeita)', async () => {
    await admin.query('BEGIN');
    const failure = await pgFailure(admin.query(downSql));
    await admin.query('ROLLBACK');
    expect(failure!.message).toContain('DZ23_F4_EMISSAO_AUTOMATICA_DOWN_HAS_ROWS');
    const still = await admin.query("SELECT pg_catalog.to_regclass('public.fiscal_standing_approvals') IS NOT NULL AS present");
    expect(still.rows[0]).toEqual({ present: true });
  });
});
