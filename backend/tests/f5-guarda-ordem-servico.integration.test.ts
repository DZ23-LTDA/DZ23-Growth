import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { serviceOrderAcceptanceAnonymizer } from '../api/src/service-orders/acceptance/party-anonymizer-link.js';
import { ANONYMIZED_SIGNER_NAME, createServiceOrderModule, postgresServiceOrderBackend, serviceOrderContentSha256 } from '../api/src/service-orders/index.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg, syntheticPng } from './helpers/service-order-sintetico.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LinkedPartyAnonymizer, PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * Junção da onda 1 da F5 no Postgres real (banco descartável dz23_f5_juncao1, migrações até a 20261213000360):
 *   - a classe de guarda `ordem_servico` (19) está na matriz global: a v1 (a validar, não vence, PEND-85) fica como histórico e a
 *     v2 (5 anos, FIX-GUARDA-19, 20261222000600) é a vigente; o app (dz23_app) não muda a política;
 *   - down/ da 000360 recusa com anexo de OS sob a classe; sem anexo, tira a classe, volta o CHECK e a função (a classe
 *     some: PRIVACY_RETENTION_CLASS_UNKNOWN); a up volta tudo (numa transação desfeita no fim);
 *   - pedido do titular (F2-H3/F3-H1): anonimizar a pessoa anonimiza o aceite da OS dela NO MESMO COMMIT (nome → rótulo,
 *     documento → nulo), o SHA-256 do aceite continua conferindo com o conteúdo recalculado e a OS não muda; se a parte da
 *     OS falha, nada muda (nem a pessoa).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// FIX-F5-O1: arquivo ausente FALHA (antes virava '' e o teste seguia).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000360_f5_guarda_ordem_servico.sql', scriptsDir));
const downSql = read(new URL('down/20261213000360_f5_guarda_ordem_servico.sql', scriptsDir));

// FIX-GUARDA-19: a 20261222000600 semeia a v2 da classe 19 e a classe 20; o down/ dela roda antes do da 000360 (ordem inversa).
const guarda19Down = read(new URL('down/20261222000600_f6_guarda_classes_19_20.sql', scriptsDir));
// A classe 21 (000610) é mais nova: a volta dela vem antes.
const aceiteDown = read(new URL('down/20261229000760_seg_origem_do_aceite.sql', scriptsDir));
const guarda21Down = read(new URL('down/20261229000610_seg_guarda_registro_excluido.sql', scriptsDir));

const tenantId = randomUUID();
const scope = { tenantId, companyId: randomUUID() };
const owner = 'dono-juncao-o1';
const OS_TABLES = ['service_order_requests', 'service_order_events', 'service_order_acceptances', 'service_order_attachments', 'service_order_checklist_answers',
  'service_order_checklist_templates', 'service_order_items', 'service_orders', 'service_order_settings', 'service_order_sequences'];

describeWithDatabase('junção F5 onda 1: classe de guarda ordem_servico e LGPD do aceite da OS (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
  const storage = new MemoryServiceOrderStorage();
  let module: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  const events: AuditEvent[] = [];
  let keySeq = 0;
  const key = (label: string) => `chave-juncao-o1-${label}-${++keySeq}-${randomUUID().slice(0, 8)}`;
  const run = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const rows = async <T>(query: ReturnType<typeof sql>) => (await run((tx) => tx.execute(query))).rows as T[];
  const errorText = (promise: Promise<unknown>) => promise.then(() => 'SEM_ERRO', (error: unknown) => {
    let current = error as { message?: string; cause?: unknown };
    for (let depth = 0; depth < 4 && current?.cause; depth += 1) current = current.cause as { message?: string; cause?: unknown };
    return String(current?.message ?? error);
  });
  const privacyContext = (): PrivacyContext => ({
    scope, actorId: owner, authorizeParty: () => undefined, audit: async (event) => { events.push(event); },
  });

  async function party(name: string, cpf: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6)`, [id, scope.tenantId, scope.companyId, name, owner, cpf]);
    return id;
  }

  /** OS do cliente concluída com aceite (traço PNG e documento), com uma foto. */
  async function acceptedOrder(customerPartyId: string, signerName: string): Promise<{ orderId: string; contentSha256: string }> {
    const ctx = serviceOrderContext(scope, owner, { ownOnly: false });
    const { order } = await module.orders.open(ctx, {
      customerPartyId, technicianMemberId: 'tecnico-1', vendorMemberId: 'vendedor-1', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', description: 'Diagnóstico SINTETICO', qtyMilli: 1000, unitPriceCents: 5000 }],
    }, key('abrir'));
    await module.attachments.addPhoto(ctx, order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(order.id) });
    await module.orders.transition(ctx, order.id, 'em_execucao');
    await module.orders.transition(ctx, order.id, 'aguardando_aceite');
    const preview = await module.acceptance.preview(ctx, order.id);
    await module.acceptance.accept(ctx, order.id, { signerName, signerDocument: '52998224725', signaturePng: syntheticPng(order.id), contentSha256: preview.contentSha256 });
    return { orderId: order.id, contentSha256: preview.contentSha256 };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    module = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage, clock });
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO junção O1', 'active')", [tenantId, `tenant-juncao-o1-${tenantId}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO junção O1', 'active')",
      [scope.companyId, tenantId, `empresa-juncao-o1-${scope.companyId}`]);
    await run((tx) => provisionFinanceDefaults(tx, scope));
    // FIX-F5-O1: técnico e vendedor da OS são membros ativos da empresa.
    for (const member of ['tecnico-1', 'vendedor-1']) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
        [randomUUID(), scope.tenantId, scope.companyId, member]);
    }
  }, 120_000);

  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await database?.shutdown();
      await admin.end();
    }
  }, 120_000);

  /** Limpa como dono (os gatilhos de só-inserção saem só dentro desta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of OS_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of OS_TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of OS_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    for (const table of ['privacy_retention_records', 'privacy_subject_requests', 'parties', 'company_memberships', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    for (const table of ['fin_dre_lines', 'fin_dre_layouts', 'fin_dunning_steps', 'fin_dunning_policies']) {
      if ((await admin.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${table}`])).rows[0].ok) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
  }

  it('a classe ordem_servico (19) está na matriz: v1 a validar guardada, v2 (5 anos) vigente, trava segura; o app não muda a política', async () => {
    const [policy] = await rows<Record<string, unknown>>(sql`
      SELECT class_number, version, rule, amount, follows_linked, extended_hold, after_period, value_origin, a_validar, validated_at
        FROM public.privacy_retention_policies WHERE policy_class = 'ordem_servico' AND version = 1`);
    expect(policy).toEqual({ class_number: 19, version: 1, rule: 'indeterminado', amount: null, follows_linked: false, extended_hold: true,
      after_period: 'a_definir', value_origin: 'proposta_tecnica', a_validar: true, validated_at: null });
    const [until] = await rows<{ alone: string | null; linked: string | null; held: string | null; titulo: string }>(sql`
      SELECT dz23_private.privacy_retention_until('ordem_servico', DATE '2015-01-10')::text AS alone,
             dz23_private.privacy_retention_until('ordem_servico', DATE '2015-01-10', ARRAY[DATE '2016-12-31'])::text AS linked,
             dz23_private.privacy_retention_until('ordem_servico', DATE '2015-01-10', NULL, true)::text AS held,
             dz23_private.privacy_retention_until('titulo', DATE '2020-06-15')::text AS titulo`);
    expect(until).toEqual({ alone: '2020-01-10', linked: '2020-01-10', held: null, titulo: '2025-12-31' });
    expect(await errorText(run((tx) => tx.execute(sql`UPDATE public.privacy_retention_policies SET rule = 'dias', amount = 1 WHERE policy_class = 'ordem_servico'`))))
      .toMatch(/permission denied/u);
    expect(await errorText(run((tx) => tx.execute(sql`INSERT INTO public.privacy_retention_policies (policy_class, class_number, version, title, reference_fact, rule, amount,
      follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)
      VALUES ('ordem_servico', 19, 3, 'x', 'x', 'indeterminado', NULL, false, true, 'x', 'a_definir', 'proposta_tecnica', true, 'app')`)))).toMatch(/permission denied/u);
  });

  it('pedido do titular anonimiza o aceite da OS no MESMO COMMIT; o hash do aceite continua conferindo e a OS não muda', async () => {
    const titular = await party('Titular SINTETICO Junção', '52998224725');
    const { orderId, contentSha256 } = await acceptedOrder(titular, 'Titular SINTETICO Junção');
    const before = await rows<{ status: string; version: number }>(sql`SELECT status, version FROM public.service_orders WHERE id = ${orderId}::uuid`);
    const privacy = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-13T15:00:00.000Z'),
      [serviceOrderAcceptanceAnonymizer(postgresServiceOrderBackend(database), clock)]);
    const { request } = await privacy.open(privacyContext(), { requesterName: 'Titular SINTETICO Junção', channel: 'email', type: 'anonimizacao', partyId: titular });
    events.length = 0;
    const result = await privacy.anonymize(privacyContext(), titular, { requestId: request.id, confirm: true });
    // FIX-F5-O1: a resposta ao titular cita o aceite da OS anonimizado.
    expect(result.request.response).toContain('Ordens de serviço: 1 aceite(s) do cliente com nome e documento trocados pelo rótulo');
    expect(result.linked).toEqual([{ resource: 'service_orders', anonymized: 1 }]);

    const [acceptance] = await rows<{ sha: string; name: string; doc: string | null; at: string | null }>(sql`
      SELECT content_sha256 AS sha, signer_name AS name, signer_document AS doc, anonymized_at::text AS at
        FROM public.service_order_acceptances WHERE service_order_id = ${orderId}::uuid`);
    expect(acceptance).toMatchObject({ sha: contentSha256, name: ANONYMIZED_SIGNER_NAME, doc: null });
    expect(acceptance!.at).not.toBeNull();
    // O hash gravado = o recalculado do conteúdo da OS (o hash não cobre quem assina).
    const preview = await module.acceptance.preview(serviceOrderContext(scope, owner, { ownOnly: false }), orderId);
    expect(preview.contentSha256).toBe(contentSha256);
    expect(serviceOrderContentSha256(preview.content)).toBe(contentSha256);
    expect(await rows(sql`SELECT status, version FROM public.service_orders WHERE id = ${orderId}::uuid`)).toEqual(before);
    // A pessoa, o pedido e a trilha (a da OS e a do pedido) saem juntos.
    const [person] = await rows<{ anonymized: boolean; name: string }>(sql`SELECT anonymized_at IS NOT NULL AS anonymized, name FROM public.parties WHERE id = ${titular}::uuid`);
    expect(person).toMatchObject({ anonymized: true });
    expect(person!.name).not.toMatch(/Junção/u);
    expect(events.map((event) => event.action)).toEqual(['service_orders.acceptance_anonymized', 'privacy.subject.anonymize']);
    expect(JSON.stringify(events)).not.toMatch(/52998224725|Titular SINTETICO Junção/u);
    const timeline = await rows<{ kind: string }>(sql`SELECT kind FROM public.service_order_events WHERE service_order_id = ${orderId}::uuid ORDER BY seq DESC LIMIT 1`);
    expect(timeline).toEqual([{ kind: 'aceite_anonimizado' }]);
  });

  it('se a parte da OS falha, o pedido inteiro é desfeito: nem a pessoa nem o aceite mudam', async () => {
    const titular = await party('Outra Titular SINTETICO', '11144477735');
    const { orderId } = await acceptedOrder(titular, 'Outra Titular SINTETICO');
    const failing: LinkedPartyAnonymizer<DatabaseTransaction> = async (tx, input) => {
      await serviceOrderAcceptanceAnonymizer(postgresServiceOrderBackend(database), clock)(tx, input);
      throw new Error('falha SINTETICA depois de anonimizar o aceite');
    };
    const privacy = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-13T15:00:00.000Z'), [failing]);
    const { request } = await privacy.open(privacyContext(), { requesterName: 'Outra Titular SINTETICO', channel: 'email', type: 'anonimizacao', partyId: titular });
    await expect(privacy.anonymize(privacyContext(), titular, { requestId: request.id, confirm: true })).rejects.toThrow(/falha SINTETICA/u);
    const [acceptance] = await rows<{ name: string; doc: string | null; at: string | null }>(sql`
      SELECT signer_name AS name, signer_document AS doc, anonymized_at::text AS at FROM public.service_order_acceptances WHERE service_order_id = ${orderId}::uuid`);
    expect(acceptance).toEqual({ name: 'Outra Titular SINTETICO', doc: '52998224725', at: null });
    const [person] = await rows<{ anonymized: boolean }>(sql`SELECT anonymized_at IS NOT NULL AS anonymized FROM public.parties WHERE id = ${titular}::uuid`);
    expect(person).toEqual({ anonymized: false });
    const [pending] = await rows<{ status: string }>(sql`SELECT status FROM public.privacy_subject_requests WHERE id = ${request.id}::uuid`);
    expect(pending!.status).not.toBe('concluido');
  });

  it('down/ da 000360 recusa com anexo de OS sob a classe; sem anexo tira a classe e a up volta (transação desfeita no fim)', async () => {
    expect(upSql).not.toBe('');
    const count = async () => Number((await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM public.privacy_retention_policies')).rows[0]!.n);
    expect(await count()).toBe(14);
    await admin.query('BEGIN');
    try {
      expect(await errorText(admin.query(downSql))).toMatch(/DZ23_F5_GUARDA_OS_DOWN_HAS_ROWS/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await count()).toBe(14);
    await admin.query('BEGIN');
    try {
      // Junção F5 onda 2: o agendamento da E2 (000400) aponta a OS (o TRUNCATE recusa); o down dela roda antes, nesta
      // transação desfeita.
      expect(await undoLaterF5Migrations(admin, '000350')).toEqual(['20261228000100_r27_preco_e_tributos.sql', '20261213001050_f5_venda_origem_os.sql', '20261213000850_f5_os_pecas_mao_de_obra.sql', '20261213000400_f5_agenda.sql']);
      for (const table of OS_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`TRUNCATE ${OS_TABLES.map((table) => `public.${table}`).join(', ')}`);
      for (const table of OS_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      // A classe 22 (aceite dos termos) sai primeiro; a volta dela também recusa com registro guardado.
      await admin.query('ALTER TABLE public.billing_consent_origins DISABLE TRIGGER USER');
      await admin.query('TRUNCATE public.billing_consent_origins');
      await admin.query(aceiteDown);
      expect(await count()).toBe(13);
      await admin.query(guarda21Down);
      expect(await count()).toBe(12);
      await admin.query(guarda19Down);
      expect(await count()).toBe(10);
      await admin.query(downSql);
      expect(await count()).toBe(9);
      await admin.query('SAVEPOINT classe_some');
      expect(await errorText(admin.query("SELECT dz23_private.privacy_retention_until('ordem_servico', DATE '2020-01-01')"))).toMatch(/PRIVACY_RETENTION_CLASS_UNKNOWN/u);
      await admin.query('ROLLBACK TO SAVEPOINT classe_some');
      const check = (await admin.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.privacy_retention_policies'::regclass AND conname = 'privacy_retention_policies_rule_check'",
      )).rows[0]!.def;
      expect(check).not.toContain('indeterminado');
      await admin.query(upSql);
      expect(await count()).toBe(10);
      expect((await admin.query("SELECT dz23_private.privacy_retention_until('ordem_servico', DATE '2020-01-01')::text AS until")).rows[0]).toEqual({ until: null });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O1: com a v1 vigente, OS sem data do fato não vence e não estoura; com prazo (v2 e as outras classes) a data é exigida', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query(guarda19Down);
      const until = (await admin.query(`SELECT dz23_private.privacy_retention_until('ordem_servico', NULL)::text AS sem_data,
        dz23_private.privacy_retention_until('ordem_servico', DATE '1800-01-01')::text AS fora`)).rows[0];
      expect(until).toEqual({ sem_data: null, fora: null });
    } finally {
      await admin.query('ROLLBACK');
    }
    // FIX-GUARDA-19: a v2 tem prazo; só se pergunta de OS fechada (a rotina ignora a que não tem fechamento registrado).
    expect(await errorText(run((tx) => tx.execute(sql`SELECT dz23_private.privacy_retention_until('ordem_servico', NULL)`)))).toMatch(/PRIVACY_RETENTION_DATE_INVALID/u);
    expect(await errorText(run((tx) => tx.execute(sql`SELECT dz23_private.privacy_retention_until('titulo', NULL)`)))).toMatch(/PRIVACY_RETENTION_DATE_INVALID/u);
  });

  it('FIX-F5-O1: o down/ da 000360 recusa fora de transação explícita, sem mudar nada (gatilho de só-inserção segue ligado)', async () => {
    // FIX-F5-O2 (item 9): "fora de transação" = comando a comando (o marcador numa transação, o resto noutra), sem relógio.
    expect((await runDownStatementByStatement(admin, downSql)).message).toMatch(/DZ23_F5_GUARDA_OS_DOWN_NOT_IN_TRANSACTION/u);
    expect(Number((await admin.query<{ n: string }>("SELECT count(*)::text AS n FROM public.privacy_retention_policies WHERE policy_class = 'ordem_servico'")).rows[0]!.n)).toBe(2);
    const trigger = await admin.query<{ enabled: string }>(
      "SELECT tgenabled AS enabled FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.privacy_retention_policies'::regclass AND tgname = 'trg_privacy_retention_policies_append_only'");
    expect(trigger.rows).toEqual([{ enabled: 'O' }]);
  });
});
