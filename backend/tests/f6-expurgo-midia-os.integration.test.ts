import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { MEDIA_RETENTION_SYSTEM_ACTOR, postgresMediaRetentionRuntime, purgeExpiredMedia } from '../api/src/service-orders/attachments/media-retention.job.js';
import { serviceOrderAcceptanceAnonymizer } from '../api/src/service-orders/acceptance/party-anonymizer-link.js';
import { ANONYMIZED_SIGNER_NAME, createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { forgetPurgedServiceOrderMedia } from './helpers/guarda-os-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg, syntheticPng } from './helpers/service-order-sintetico.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-PEND-88 no Postgres REAL (banco descartável dz23_fixp88, todas as migrações + a 20261222000200; dz23_app com RLS forçado).
 * Dados SINTETICO. Decisão da dona de 22/12/2026 (PEND-85 e PEND-88):
 *   (a) a OS entra na exportação do titular (LGPD art. 18) com o aceite (quem assinou) e a referência das fotos e do traço — e a
 *       exportação da empresa A não traz OS da empresa B;
 *   (b) traço e fotos ficam 5 anos depois do fechamento da OS e são apagados DE VERDADE no fim do prazo (objeto e referência), pelo
 *       fuso da empresa: nada antes, tudo no dia certo; a rodada de uma empresa não toca na outra;
 *   (c) até o prazo vencer, a anonimização continua só com nome e documento (traço e fotos guardados).
 * A em America/Sao_Paulo (UTC−3), B em America/Noronha (UTC−2): o mesmo instante de fechamento cai em dias diferentes.
 * O ciclo up → down → up roda numa transação desfeita, ANTES de qualquer expurgo (o down recusa com referência apagada).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const UP_NAME = '20261222000200_f6_expurgo_midia_os.sql';

describeWithDatabase('FIX-PEND-88: guarda de 5 anos e expurgo do traço e das fotos da OS; OS na exportação do titular (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let osModule: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  let privacy: PrivacySubjectsService<DatabaseTransaction>;
  const clock = { at: new Date('2020-03-10T12:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const storage = new MemoryServiceOrderStorage();
  const purgeAudits: Array<{ event: AuditEvent; inTransaction: boolean }> = [];
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const owner = 'dono-fix-p88';
  const key = (label: string) => `p88-${label}-${randomUUID()}`;

  const privacyContext = (scope: EstoqueScope = A): PrivacyContext => ({ scope, actorId: owner, authorizeParty: () => undefined, audit: async () => undefined });
  const runtime = () => postgresMediaRetentionRuntime(database, {
    storage: { deleteObject: (objectKey) => storage.deleteObject(objectKey) },
    audit: async (_scope, event, tx) => { purgeAudits.push({ event, inTransaction: tx !== undefined }); },
  });
  const errorText = (promise: Promise<unknown>) => promise.then(() => 'SEM_ERRO', (error: unknown) => {
    let current = error as { message?: string; cause?: unknown };
    for (let depth = 0; depth < 4 && current?.cause; depth += 1) current = current.cause as { message?: string; cause?: unknown };
    return String(current?.message ?? error);
  });

  async function party(scope: EstoqueScope, name: string, cpf: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6)`, [id, scope.tenantId, scope.companyId, name, owner, cpf]);
    return id;
  }

  /** OS com foto, aceita com traço e CPF (fluxo real do módulo); o aceite (que conclui a OS) acontece no instante `closedAt`. */
  async function closedOrder(scope: EstoqueScope, customerPartyId: string, signerName: string, closedAt: string): Promise<{ orderId: string; attachments: Array<{ id: string; kind: string; object_key: string | null }> }> {
    const ctx = serviceOrderContext(scope, owner, { ownOnly: false });
    clock.at = new Date(new Date(closedAt).getTime() - 3_600_000);
    const { order } = await osModule.orders.open(ctx, {
      customerPartyId, technicianMemberId: `tecnico-p88-${scope.companyId}`, reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', description: 'Conserto SINTETICO', qtyMilli: 1000, unitPriceCents: 10000 }],
    }, key('abrir'));
    await osModule.attachments.addPhoto(ctx, order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(order.id) });
    await osModule.orders.transition(ctx, order.id, 'em_execucao');
    await osModule.orders.transition(ctx, order.id, 'aguardando_aceite');
    const preview = await osModule.acceptance.preview(ctx, order.id);
    clock.at = new Date(closedAt);
    await osModule.acceptance.accept(ctx, order.id, { signerName, signerDocument: '52998224725', signaturePng: syntheticPng(order.id), contentSha256: preview.contentSha256 });
    return { orderId: order.id, attachments: await attachmentsOf(scope, order.id) };
  }

  async function attachmentsOf(scope: EstoqueScope, orderId: string) {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string; kind: string; object_key: string | null; purged_at: Date | null; purged_by: string | null }>(
      'SELECT id::text AS id, kind, object_key, purged_at, purged_by FROM public.service_order_attachments WHERE service_order_id = $1 ORDER BY kind, id', [orderId])).rows;
  }

  const due = (scope: EstoqueScope, today: string, asScope: EstoqueScope = scope) => database.withTenantScope(asScope, async (tx) =>
    (await tx.execute(sql`SELECT attachment_id::text AS id, service_order_id::text AS order_id, kind, due_on::text AS due_on
      FROM dz23_private.f6_service_order_media_due(${scope.tenantId}, ${scope.companyId}, ${today}::date, 100)`)).rows as Array<{ id: string; order_id: string; kind: string; due_on: string }>);
  const dueOf = async (scope: EstoqueScope, today: string, orderIds: string[]) => (await due(scope, today)).filter((row) => orderIds.includes(row.order_id));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    osModule = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage, clock });
    privacy = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-22T15:00:00.000Z'),
      [serviceOrderAcceptanceAnonymizer(postgresServiceOrderBackend(database))]);
    const created = await createTenantWithCompanies(admin, 'p88', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    for (const scope of [A, B]) {
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
        [randomUUID(), scope.tenantId, scope.companyId, `tecnico-p88-${scope.companyId}`]);
    }
    // A no fuso padrão (America/Sao_Paulo, UTC−3); B em Fernando de Noronha (America/Noronha, UTC−2).
    await admin.query("UPDATE public.companies SET timezone = 'America/Noronha' WHERE tenant_id = $1 AND id::text = $2", [B.tenantId, B.companyId]);
  }, 180_000);

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('a migração existe; ciclo up → down → up numa transação desfeita (antes de qualquer expurgo)', async () => {
    const UP = readSql(new URL(UP_NAME, scriptsDir));
    const DOWN = readSql(new URL(`down/${UP_NAME}`, scriptsDir));
    const objects = async () => Number((await admin.query<{ n: number }>(`SELECT
        (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'dz23_private' AND p.proname LIKE 'f6\\_service\\_order\\_media\\_%')
      + (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'service_order_attachments' AND column_name IN ('purged_at', 'purged_by'))
      + (SELECT count(*) FROM pg_catalog.pg_proc p WHERE p.oid = 'dz23_private.f5_service_order_attachment_guard()'::regprocedure AND strpos(p.prosrc, 'f6_os_media_purge') > 0)
      + (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'service_order_attachments' AND column_name = 'object_key' AND is_nullable = 'YES') AS n`)).rows[0]!.n);
    expect(await objects()).toBe(8);
    // (O arquivo inteiro numa mensagem só já é uma transação: a guarda deixa passar, como nas migrações da F5; a recusa fora de
    // transação, comando a comando, fica na guarda do próprio arquivo e no teste estático.)
    await admin.query('BEGIN');
    try {
      await forgetPurgedServiceOrderMedia(admin);
      await admin.query(DOWN);
      expect(await objects()).toBe(0);
      await admin.query(UP);
      expect(await objects()).toBe(8);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await objects()).toBe(8);
  }, 60_000);

  it('privilégios: o app só EXECUTA due/purge; não muda object_key/purged_* nem apaga; o migrador sem a chave local também não', async () => {
    const [grants] = (await admin.query(`SELECT
        has_function_privilege('dz23_app', 'dz23_private.f6_service_order_media_due(text, text, date, integer)', 'EXECUTE') AS due,
        has_function_privilege('dz23_app', 'dz23_private.f6_service_order_media_purge(text, text, uuid, date, text)', 'EXECUTE') AS purge,
        has_function_privilege('dz23_app', 'dz23_private.f6_service_order_media_candidates(text, text, date)', 'EXECUTE') AS candidates,
        has_function_privilege('public', 'dz23_private.f6_service_order_media_purge(text, text, uuid, date, text)', 'EXECUTE') AS pub,
        has_column_privilege('dz23_app', 'public.service_order_attachments', 'object_key', 'UPDATE') AS key_update,
        has_column_privilege('dz23_app', 'public.service_order_attachments', 'purged_at', 'UPDATE') AS purged_update,
        has_table_privilege('dz23_app', 'public.service_order_attachments', 'DELETE') AS del`)).rows;
    expect(grants).toEqual({ due: true, purge: true, candidates: false, pub: false, key_update: false, purged_update: false, del: false });

    const titular = await party(A, 'Cliente SINTETICO Trava', '11144477735');
    const { orderId, attachments } = await closedOrder(A, titular, 'Cliente SINTETICO Trava', '2020-01-15T15:00:00.000Z');
    expect(await errorText(database.withTenantScope(A, (tx) => tx.execute(sql`
      UPDATE public.service_order_attachments SET object_key = NULL, purged_at = now(), purged_by = 'x' WHERE service_order_id = ${orderId}::uuid`)))).toMatch(/permission denied/u);
    await admin.query('BEGIN');
    try {
      expect(await errorText(admin.query("UPDATE public.service_order_attachments SET object_key = NULL, purged_at = now(), purged_by = 'x' WHERE id = $1", [attachments[0]!.id])))
        .toMatch(/SERVICE_ORDER_ATTACHMENT_IMMUTABLE/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      expect(await errorText(admin.query('DELETE FROM public.service_order_attachments WHERE id = $1', [attachments[0]!.id]))).toMatch(/DOCUMENT_UNDER_LEGAL_RETENTION/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  }, 120_000);

  it('não apaga antes de 5 anos e apaga no dia certo, pelo fuso da empresa (A em São Paulo, B em Noronha); a rodada de A não toca em B', async () => {
    const pa = await party(A, 'Cliente SINTETICO Prazo A', '39053344705');
    const pb = await party(B, 'Cliente SINTETICO Prazo B', '39053344705');
    // a1: fechada 10/03/2020 12:00 em São Paulo. a2: 11/03/2020 02:30 UTC = 10/03/2020 23:30 em São Paulo (vence 10/03/2025 em A).
    const a1 = await closedOrder(A, pa, 'Cliente SINTETICO Prazo A', '2020-03-10T15:00:00.000Z');
    const a2 = await closedOrder(A, pa, 'Cliente SINTETICO Prazo A', '2020-03-11T02:30:00.000Z');
    // b1: o MESMO instante de a2, numa empresa em Noronha: 11/03/2020 00:30 → vence 11/03/2025.
    const b1 = await closedOrder(B, pb, 'Cliente SINTETICO Prazo B', '2020-03-11T02:30:00.000Z');
    const aIds = [a1.orderId, a2.orderId];
    for (const order of [a1, a2, b1]) {
      expect(order.attachments.map((item) => item.kind)).toEqual(['assinatura', 'foto']);
      for (const item of order.attachments) expect(storage.objects.has(item.object_key!)).toBe(true);
    }

    // Prazo no fuso da empresa: a2 vence no mesmo dia de a1 em A (São Paulo); b1, um dia depois em B (Noronha).
    expect(await dueOf(A, '2025-03-09', aIds)).toEqual([]);
    const dueA = await dueOf(A, '2025-03-10', aIds);
    expect(dueA).toHaveLength(4);
    expect(new Set(dueA.map((row) => row.due_on))).toEqual(new Set(['2025-03-10']));
    expect(await dueOf(B, '2025-03-10', [b1.orderId])).toEqual([]);
    expect((await dueOf(B, '2025-03-11', [b1.orderId])).map((row) => row.due_on)).toEqual(['2025-03-11', '2025-03-11']);

    // Véspera: nada some (nem objeto, nem referência).
    // (Outras OS de A fechadas antes, de outros testes, podem vencer na véspera: a conferência é por OS.)
    expect((await purgeExpiredMedia(runtime(), A, '2025-03-09')).failed).toBe(0);
    for (const order of [a1, a2]) {
      for (const item of await attachmentsOf(A, order.orderId)) {
        expect(item.object_key).not.toBeNull();
        expect(storage.objects.has(item.object_key!)).toBe(true);
      }
    }

    // O dia certo: objeto e referência apagados nas duas OS de A; B intacta.
    purgeAudits.length = 0;
    const day = await purgeExpiredMedia(runtime(), A, '2025-03-10');
    expect(day.failed).toBe(0);
    expect(day.purged).toBeGreaterThanOrEqual(4);
    for (const order of [a1, a2]) {
      const rows = await attachmentsOf(A, order.orderId);
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toMatchObject({ object_key: null, purged_by: MEDIA_RETENTION_SYSTEM_ACTOR, purged_at: expect.any(Date) });
      for (const item of order.attachments) expect(storage.objects.has(item.object_key!)).toBe(false);
    }
    expect(purgeAudits.filter(({ event }) => event.action === 'service_orders.media.retention_purged').every(({ inTransaction }) => inTransaction)).toBe(true);
    expect(JSON.stringify(purgeAudits)).not.toMatch(/service-orders\//u);
    for (const item of await attachmentsOf(B, b1.orderId)) {
      expect(item.object_key).not.toBeNull();
      expect(storage.objects.has(item.object_key!)).toBe(true);
    }
    // A OS, o aceite e a linha do anexo (id, tipo, SHA-256) ficam: só o arquivo e o caminho somem.
    await adminCompanyScope(admin, A);
    const [acceptance] = (await admin.query('SELECT kind, signature_attachment_id::text AS sig FROM public.service_order_acceptances WHERE service_order_id = $1', [a1.orderId])).rows;
    expect(acceptance).toMatchObject({ kind: 'assinatura', sig: a1.attachments.find((item) => item.kind === 'assinatura')!.id });
    // Download do arquivo apagado: 404 igual ao inexistente.
    const ctxA = serviceOrderContext(A, owner, { ownOnly: false });
    await expect(osModule.attachments.downloadUrl(ctxA, a1.orderId, a1.attachments[0]!.id)).rejects.toMatchObject({ code: 'SERVICE_ORDER_ATTACHMENT_NOT_FOUND' });

    // B no dia dela (Noronha).
    expect((await purgeExpiredMedia(runtime(), B, '2025-03-10')).purged).toBe(0);
    const dayB = await purgeExpiredMedia(runtime(), B, '2025-03-11');
    expect(dayB.purged).toBeGreaterThanOrEqual(2);
    for (const item of await attachmentsOf(B, b1.orderId)) expect(item.object_key).toBeNull();
  }, 180_000);

  it('isolamento e travas da função: outra empresa → SCOPE_MISMATCH; anexo de B na rodada de A → NOT_FOUND; "hoje" no futuro → FUTURE_DATE', async () => {
    expect(await errorText(due(B, '2025-03-10', A))).toMatch(/SERVICE_ORDER_MEDIA_PURGE_SCOPE_MISMATCH/u);
    const pb = await party(B, 'Cliente SINTETICO Isola', '86288366757');
    const b2 = await closedOrder(B, pb, 'Cliente SINTETICO Isola', '2020-02-01T12:00:00.000Z');
    const foreign = b2.attachments[0]!.id;
    expect(await errorText(database.withTenantScope(A, (tx) => tx.execute(sql`
      SELECT dz23_private.f6_service_order_media_purge(${A.tenantId}, ${A.companyId}, ${foreign}::uuid, '2025-03-10'::date, ${MEDIA_RETENTION_SYSTEM_ACTOR})`))))
      .toMatch(/SERVICE_ORDER_MEDIA_PURGE_NOT_FOUND/u);
    expect(await errorText(database.withTenantScope(A, (tx) => tx.execute(sql`
      SELECT dz23_private.f6_service_order_media_purge(${B.tenantId}, ${B.companyId}, ${foreign}::uuid, '2025-03-10'::date, ${MEDIA_RETENTION_SYSTEM_ACTOR})`))))
      .toMatch(/SERVICE_ORDER_MEDIA_PURGE_SCOPE_MISMATCH/u);
    // O app de A não enxerga o anexo de B (RLS).
    const seen = await database.withTenantScope(A, (tx) => tx.execute(sql`SELECT count(*)::int AS n FROM public.service_order_attachments WHERE id = ${foreign}::uuid`));
    expect((seen.rows[0] as { n: number }).n).toBe(0);
    // "Hoje" além do hoje real da empresa: a rotina pode atrasar, nunca adiantar.
    expect(await errorText(due(A, '2999-01-01'))).toMatch(/SERVICE_ORDER_MEDIA_PURGE_FUTURE_DATE/u);
    // Anexo não vencido: a função devolve false e nada muda.
    const pa = await party(A, 'Cliente SINTETICO Recente', '71428793860');
    const recent = await closedOrder(A, pa, 'Cliente SINTETICO Recente', '2024-06-01T12:00:00.000Z');
    const notDue = await database.withTenantScope(A, (tx) => tx.execute(sql`
      SELECT dz23_private.f6_service_order_media_purge(${A.tenantId}, ${A.companyId}, ${recent.attachments[0]!.id}::uuid, '2025-03-10'::date, ${MEDIA_RETENTION_SYSTEM_ACTOR}) AS ok`));
    expect((notDue.rows[0] as { ok: boolean }).ok).toBe(false);
    expect((await attachmentsOf(A, recent.orderId))[0]!.object_key).not.toBeNull();
  }, 120_000);

  it('processo registrado (trava) para o cliente segura o prazo; encerrada a trava, vence', async () => {
    const titular = await party(A, 'Cliente SINTETICO Processo', '04512847049');
    const order = await closedOrder(A, titular, 'Cliente SINTETICO Processo', '2020-01-20T12:00:00.000Z');
    const holdId = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.privacy_legal_holds (id, tenant_id, company_id, party_id, reason, created_by, updated_by)
      VALUES ($1, $2, $3, $4, 'processo_judicial', 'teste:p88', 'teste:p88')`, [holdId, A.tenantId, A.companyId, titular]);
    expect(await dueOf(A, '2025-03-10', [order.orderId])).toEqual([]);
    await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'teste:p88', updated_by = 'teste:p88' WHERE id = $1", [holdId]);
    expect(await dueOf(A, '2025-03-10', [order.orderId])).toHaveLength(2);
  }, 120_000);

  it('(a)+(c) exportação: OS do titular com aceite e referência das fotos/traço; anonimizado, traço e fotos ficam até o prazo; depois, purgedAt; A não traz OS de B', async () => {
    const titular = await party(A, 'Titular SINTETICO Exporta P88', '82378298080');
    const sameInB = await party(B, 'Titular SINTETICO Exporta P88', '82378298080');
    const mine = await closedOrder(A, titular, 'Titular SINTETICO Exporta P88', '2021-05-05T15:00:00.000Z');
    const theirs = await closedOrder(B, sameInB, 'Titular SINTETICO Exporta P88', '2021-05-05T15:00:00.000Z');

    type Exported = { legalNotice: string; serviceOrders: { count: number; items: Array<{ id: string; acceptance: Record<string, unknown>; attachments: Array<Record<string, unknown>> }> } };
    const exportOf = async () => await privacy.exportPersonalData(privacyContext(), titular) as unknown as Exported;
    const before = await exportOf();
    expect(before.serviceOrders.count).toBe(1);
    expect(before.serviceOrders.items[0]!.id).toBe(mine.orderId);
    expect(before.serviceOrders.items[0]!.acceptance).toMatchObject({ signerName: 'Titular SINTETICO Exporta P88', signerDocument: '52998224725' });
    expect(before.serviceOrders.items[0]!.attachments.map((item) => item.purgedAt)).toEqual([null, null]);
    expect(JSON.stringify(before)).not.toContain(theirs.orderId);
    expect(JSON.stringify(before)).not.toMatch(/service-orders\//u);
    expect(before.legalNotice).toMatch(/5 anos depois do fechamento da OS/u);
    // A pessoa de B pedida na empresa A: não existe aqui.
    await expect(privacy.exportPersonalData(privacyContext(), sameInB)).rejects.toBeTruthy();

    // (c) anonimização: nome e documento saem; traço e fotos ficam (objeto e referência) enquanto o prazo não vence.
    const { request } = await privacy.open(privacyContext(), { requesterName: 'Titular SINTETICO Exporta P88', channel: 'email', type: 'anonimizacao', partyId: titular });
    await privacy.anonymize(privacyContext(), titular, { requestId: request.id, confirm: true });
    const anonymized = await exportOf();
    expect(anonymized.serviceOrders.items[0]!.acceptance).toMatchObject({ signerName: ANONYMIZED_SIGNER_NAME, signerDocument: null, anonymizedAt: expect.any(String) });
    expect(anonymized.serviceOrders.items[0]!.attachments).toHaveLength(2);
    for (const item of await attachmentsOf(A, mine.orderId)) {
      expect(item.object_key).not.toBeNull();
      expect(storage.objects.has(item.object_key!)).toBe(true);
    }
    // Véspera do prazo (outras OS de A, de outros testes, podem vencer antes: a conferência é desta OS).
    expect((await purgeExpiredMedia(runtime(), A, '2026-05-04')).failed).toBe(0);
    for (const item of await attachmentsOf(A, mine.orderId)) expect(item.object_key).not.toBeNull();

    // No dia do prazo (5 anos depois do fechamento, em São Paulo): apagados; a exportação mostra quando.
    expect((await dueOf(A, '2026-05-05', [mine.orderId])).map((row) => row.due_on)).toEqual(['2026-05-05', '2026-05-05']);
    await purgeExpiredMedia(runtime(), A, '2026-05-05');
    const after = await exportOf();
    expect(after.serviceOrders.items[0]!.attachments.map((item) => typeof item.purgedAt)).toEqual(['string', 'string']);
    for (const item of mine.attachments) expect(storage.objects.has(item.object_key!)).toBe(false);
    // B continua com o arquivo dela (vence no fuso dela, e a rodada foi de A).
    for (const item of await attachmentsOf(B, theirs.orderId)) expect(item.object_key).not.toBeNull();
  }, 180_000);

  it('com referência apagada, o down recusa (DZ23_F6_EXPURGO_MIDIA_OS_DOWN_HAS_PURGED) e nada muda', async () => {
    const DOWN = readSql(new URL(`down/${UP_NAME}`, scriptsDir));
    await admin.query('BEGIN');
    try {
      expect(await errorText(admin.query(DOWN))).toMatch(/DZ23_F6_EXPURGO_MIDIA_OS_DOWN_HAS_PURGED/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    const [row] = (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'service_order_attachments' AND column_name = 'purged_at'")).rows;
    expect(row!.n).toBe(1);
  });
});
