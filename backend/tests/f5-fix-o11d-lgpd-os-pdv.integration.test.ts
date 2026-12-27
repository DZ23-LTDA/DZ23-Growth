import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { serviceOrderAcceptanceAnonymizer } from '../api/src/service-orders/acceptance/party-anonymizer-link.js';
import { ANONYMIZED_SIGNER_NAME, createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg, syntheticPng } from './helpers/service-order-sintetico.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O11D (REQ-F5-121, LGPD na F5) no Postgres REAL (banco descartável dz23_o11d*, todas as migrações + a 20261213001800; dz23_app
 * com RLS forçado). Dados SINTETICO.
 *   1. Exportação do titular (LGPD art. 18, II e V): traz as ordens de serviço dele — dados da OS, itens, checklist, o aceite e a
 *      EXISTÊNCIA das fotos e do traço da assinatura (só a referência: id, tipo, SHA-256; nunca o caminho do arquivo). Antes e depois
 *      da anonimização (depois, o aceite com o rótulo). OS de outra pessoa não aparece.
 *   2. Anonimização do titular alcança o consumidor da venda do PDV — a venda online e a feita SEM internet e sincronizada depois
 *      (pos_sales.observations e pos_offline_sales.payload.observations), inclusive num caixa de UNIDADE (RLS por unidade): nome,
 *      CPF, e-mail e telefone saem do texto; a venda, os itens, os pagamentos, o corpo guardado (fora a observação) e a impressão
 *      digital da sincronização ficam (guarda legal). O traço da assinatura e as fotos da OS NÃO são apagados (PEND-88).
 *   3. As travas continuam: o app não muda o corpo da venda offline; a função recusa pessoa não anonimizada e outra empresa.
 *   4. down/ da 001800 numa transação desfeita: tira as funções, a política e a exceção do gatilho; a up volta tudo.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const UP_NAME = '20261213001800_f5_lgpd_pdv_os.sql';

const CPF = '52998224725';
const CPF_MASKED = '529.982.247-25';
const NAME = 'Consumidora SINTETICO Odete';
const EMAIL = 'odete.sintetico@exemplo.test';
const PHONE = '11987654321';

describeWithDatabase('FIX-O11D: LGPD na F5 — exportação com as OS e anonimização do consumidor do PDV (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let osModule: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  let privacy: PrivacySubjectsService<DatabaseTransaction>;
  const clock = { now: () => new Date('2026-12-20T12:00:00.000Z') };
  const storage = new MemoryServiceOrderStorage();
  const events: AuditEvent[] = [];
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unit = '';
  let terminal = '';
  let service = '';
  const owner = 'dono-fix-o11d';
  const key = (label: string) => `o11d-${label}-${randomUUID()}`;

  const posScope = () => ({ ...A, businessUnitIds: [unit] });
  const posCtx = (actorId = 'caixa-o11d'): SaleV2ActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const shiftCtx = (actorId = 'caixa-o11d'): PosActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found' });
  const privacyContext = (scope: EstoqueScope = A): PrivacyContext => ({
    scope, actorId: owner, authorizeParty: () => undefined, audit: async (event) => { events.push(event); },
  });

  /** Leitura como o migrador, no escopo da empresa e de TODAS as unidades dela (o PDV filtra por unidade). */
  async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unit]);
    return (await admin.query(text, params)).rows as T[];
  }
  const errorText = (promise: Promise<unknown>) => promise.then(() => 'SEM_ERRO', (error: unknown) => {
    let current = error as { message?: string; cause?: unknown };
    for (let depth = 0; depth < 4 && current?.cause; depth += 1) current = current.cause as { message?: string; cause?: unknown };
    return String(current?.message ?? error);
  });

  async function party(scope: EstoqueScope, name: string, cpf: string, email: string | null = null, phone: string | null = null): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value, email, mobile)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6, $7, $8)`, [id, scope.tenantId, scope.companyId, name, owner, cpf, email, phone]);
    return id;
  }

  /** OS do cliente com foto, aceita com traço e documento (fluxo real do módulo). */
  async function acceptedOrder(customerPartyId: string, signerName: string): Promise<{ orderId: string; contentSha256: string }> {
    const ctx = serviceOrderContext(A, owner, { ownOnly: false });
    const { order } = await osModule.orders.open(ctx, {
      customerPartyId, technicianMemberId: 'tecnico-o11d', vendorMemberId: 'vendedor-o11d', reportedIssue: 'Tela trincada SINTETICO',
      equipment: { description: 'Celular SINTETICO', serial: 'SN-SINTETICO-01' },
      items: [{ kind: 'servico', description: 'Troca de tela SINTETICO', qtyMilli: 1000, unitPriceCents: 25000 }],
    }, key('abrir-os'));
    await osModule.attachments.addPhoto(ctx, order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(order.id) });
    await osModule.orders.transition(ctx, order.id, 'em_execucao');
    await osModule.orders.transition(ctx, order.id, 'aguardando_aceite');
    const preview = await osModule.acceptance.preview(ctx, order.id);
    await osModule.acceptance.accept(ctx, order.id, { signerName, signerDocument: CPF, signaturePng: syntheticPng(order.id), contentSha256: preview.contentSha256 });
    return { orderId: order.id, contentSha256: preview.contentSha256 };
  }

  async function openShift(): Promise<string> {
    await adminCompanyScope(admin, A);
    await admin.query("UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE terminal_id = $1 AND status IN ('aberto', 'fechando')", [terminal]);
    return (await shifts.open(shiftCtx(), { terminalId: terminal, initialAmountCents: 10000, operator: 'Operador SINTETICO' }, key('turno'))).shift.id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    sales = new SaleV2Service(postgresSaleV2Backend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    osModule = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage, clock });
    privacy = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-20T15:00:00.000Z'),
      [serviceOrderAcceptanceAnonymizer(postgresServiceOrderBackend(database), clock)]);
    const created = await createTenantWithCompanies(admin, 'o11d', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    for (const member of ['tecnico-o11d', 'vendedor-o11d']) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
        [randomUUID(), A.tenantId, A.companyId, member]);
    }
    unit = await createBusinessUnit(admin, A, 'O11D');
    service = await createCatalogProduct(admin, A, { name: 'Instalação', type: 'servico', salePrice: '50.00' });
    terminal = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, 'Terminal O11D SINTETICO', $5, 'teste:o11d', 'teste:o11d')`, [terminal, A.tenantId, A.companyId, unit, `O11D-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste:o11d')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET offline_sales_enabled = true, updated_by = 'teste:o11d'`, [A.tenantId, A.companyId]);
  }, 180_000);

  afterAll(async () => {
    // Banco descartável (apagado no fim da tarefa): limpeza de melhor esforço do que os auxiliares conhecem.
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('a migração 001800 existe com RLS/privilégios mínimos: o app só EXECUTA as funções (nada de UPDATE no corpo da venda offline)', async () => {
    expect(readSql(new URL(UP_NAME, scriptsDir))).toContain('f5_anonymize_party_pos');
    const [grants] = (await admin.query<{ texts: boolean; apply: boolean; pub: boolean; payload: boolean }>(`SELECT
        has_function_privilege('dz23_app', 'dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)', 'EXECUTE') AS texts,
        has_function_privilege('dz23_app', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE') AS apply,
        has_function_privilege('public', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE') AS pub,
        has_column_privilege('dz23_app', 'public.pos_offline_sales', 'payload', 'UPDATE') AS payload`)).rows;
    expect(grants).toEqual({ texts: true, apply: true, pub: false, payload: false });
  });

  it('exportação do titular traz as OS dele: dados, itens, aceite e a referência das fotos e do traço (sem caminho do arquivo); antes e depois da anonimização', async () => {
    const titular = await party(A, 'Titular SINTETICO Exporta', '11144477735', 'exporta.sintetico@exemplo.test');
    const other = await party(A, 'Outra SINTETICO Exporta', '39053344705');
    const { orderId, contentSha256 } = await acceptedOrder(titular, 'Titular SINTETICO Exporta');
    await acceptedOrder(other, 'Outra SINTETICO Exporta');

    events.length = 0;
    const exported = await privacy.exportPersonalData(privacyContext(), titular) as unknown as Record<string, unknown>;
    const section = exported.serviceOrders as { count: number; items: Array<Record<string, unknown>> } | undefined;
    expect(section).toBeDefined();
    expect(section!.count).toBe(1);
    const [os] = section!.items;
    expect(os).toMatchObject({
      id: orderId, status: 'concluida', equipmentDescription: 'Celular SINTETICO', equipmentSerial: 'SN-SINTETICO-01',
      reportedIssue: 'Tela trincada SINTETICO', totalCents: 25000,
      items: [{ kind: 'servico', description: 'Troca de tela SINTETICO', qtyMilli: 1000, unitPriceCents: 25000, totalCents: 25000 }],
      acceptance: { kind: 'assinatura', signerName: 'Titular SINTETICO Exporta', signerDocument: CPF, contentSha256, anonymizedAt: null },
    });
    expect(String(os!.number)).toMatch(/^OS-\d{6,}$/u);
    const attachments = os!.attachments as Array<Record<string, unknown>>;
    expect(attachments.map((item) => item.kind).sort()).toEqual(['assinatura', 'foto']);
    for (const item of attachments) {
      expect(item).toMatchObject({ id: expect.any(String), sha256: expect.stringMatching(/^[0-9a-f]{64}$/u), mimeType: expect.any(String), sizeBytes: expect.any(Number) });
      expect(item).not.toHaveProperty('objectKey');
    }
    const signature = attachments.find((item) => item.kind === 'assinatura')!;
    expect((os!.acceptance as Record<string, unknown>).signatureAttachmentId).toBe(signature.id);
    // Só a referência: o caminho do arquivo no armazenamento nunca sai; a OS de outra pessoa também não.
    expect(JSON.stringify(exported)).not.toMatch(/service-orders\//u);
    expect(JSON.stringify(exported)).not.toContain('Outra SINTETICO Exporta');
    expect(String(exported.legalNotice)).toMatch(/Ordens de servi[cç]o/u);
    expect(events.map((event) => event.action)).toEqual(['privacy.subject.export']);

    // Depois da anonimização a OS continua na exportação, com o aceite anonimizado; fotos e traço continuam lá (PEND-88).
    const { request } = await privacy.open(privacyContext(), { requesterName: 'Titular SINTETICO Exporta', channel: 'email', type: 'anonimizacao', partyId: titular });
    await privacy.anonymize(privacyContext(), titular, { requestId: request.id, confirm: true });
    const after = await privacy.exportPersonalData(privacyContext(), titular) as unknown as { serviceOrders: { items: Array<Record<string, unknown>> } };
    const [osAfter] = after.serviceOrders.items;
    expect(osAfter!.acceptance).toMatchObject({ signerName: ANONYMIZED_SIGNER_NAME, signerDocument: null, contentSha256, anonymizedAt: expect.any(String) });
    expect((osAfter!.attachments as unknown[]).length).toBe(2);
    const [live] = await rows<{ n: number }>("SELECT count(*)::int AS n FROM public.service_order_attachments WHERE service_order_id = $1 AND removed_at IS NULL", [orderId]);
    expect(live!.n).toBe(2);
  }, 120_000);

  it('anonimizar o titular alcança o consumidor da venda do PDV (online e offline sincronizada, caixa de unidade) sem apagar a venda nem o corpo guardado', async () => {
    const titular = await party(A, NAME, CPF, EMAIL, PHONE);
    const observations = `Cliente ${NAME}, CPF ${CPF_MASKED}, e-mail ${EMAIL}, fone (11) 98765-4321. Entregar à tarde.`;
    const shiftId = await openShift();
    const deviceId = randomUUID();
    await sync.registerDevice(posCtx(), { deviceId, terminalId: terminal });
    const online = await sales.finalize(posCtx(), {
      deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId: titular, observations,
      items: [{ productId: service, qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0 }], discountCents: 0,
      payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0,
    });
    const offlineInput = {
      deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId: titular, observations,
      items: [{ productId: service, qtyMilli: 2000, unitPriceCents: 5000, discountCents: 0, name: 'Instalação SINTETICO' }], discountCents: 0,
      payments: [{ method: 'dinheiro', amountCents: 10000 }], changeCents: 0, offline: { soldAt: new Date(Date.now() - 60_000).toISOString() },
    };
    const offline = await sync.submit(posCtx(), deviceId, offlineInput);
    expect(offline.state).toBe('aceita');
    await sync.heartbeat(posCtx(), deviceId, { terminalId: terminal, pendingCount: 0, oldestSoldAt: null });

    const saleIds = [online.id, offline.saleId!];
    const snapshot = async () => ({
      sales: await rows<{ id: string; total: string; client: string; unit: string }>(
        'SELECT id::text AS id, total_cents::text AS total, client_id AS client, business_unit_id::text AS unit FROM public.pos_sales WHERE id = ANY($1::uuid[]) ORDER BY id', [saleIds]),
      items: await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_sale_items WHERE sale_id = ANY($1::uuid[])', [saleIds]),
      payments: await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_sale_payments WHERE sale_id = ANY($1::uuid[])', [saleIds]),
      offline: await rows<{ id: string; state: string; fingerprint: string; payload: Record<string, unknown> }>(
        'SELECT id::text AS id, state, fingerprint, payload FROM public.pos_offline_sales WHERE id = $1', [offline.offlineSaleId]),
    });
    const before = await snapshot();
    expect(before.sales).toHaveLength(2);
    expect(before.sales.every((row) => row.unit === unit && row.client === titular)).toBe(true);
    expect(before.offline[0]!.payload.observations).toBe(observations);

    const { request } = await privacy.open(privacyContext(), { requesterName: NAME, channel: 'email', type: 'anonimizacao', partyId: titular });
    events.length = 0;
    const result = await privacy.anonymize(privacyContext(), titular, { requestId: request.id, confirm: true });

    const after = await snapshot();
    // A venda, os itens, os pagamentos e a linha da sincronização ficam (guarda); a impressão digital e o estado não mudam.
    expect(after.sales).toEqual(before.sales);
    expect(after.items).toEqual(before.items);
    expect(after.payments).toEqual(before.payments);
    expect(after.offline[0]).toMatchObject({ id: offline.offlineSaleId, state: before.offline[0]!.state, fingerprint: before.offline[0]!.fingerprint });
    const { observations: oldObs, ...payloadRest } = before.offline[0]!.payload;
    const { observations: newObs, ...payloadRestAfter } = after.offline[0]!.payload;
    expect(oldObs).toBe(observations);
    expect(payloadRestAfter).toEqual(payloadRest);
    expect(payloadRestAfter.clientId).toBe(titular);
    // Nome, CPF, e-mail e telefone saem do texto (venda online, venda offline e corpo guardado); o resto da observação fica.
    const texts = await rows<{ text: string }>(
      `SELECT observations AS text FROM public.pos_sales WHERE id = ANY($1::uuid[])
       UNION ALL SELECT payload::text FROM public.pos_offline_sales WHERE id = $2`, [saleIds, offline.offlineSaleId]);
    expect(texts).toHaveLength(3);
    for (const { text } of texts) {
      expect(text).not.toMatch(/Odete|52998224725|529\.982\.247-25|odete\.sintetico|98765-4321/u);
      expect(text).toContain('Entregar à tarde');
    }
    expect(String(newObs)).toContain(`Titular anonimizado ${request.protocol}`);
    expect((result.cleared as unknown as Record<string, unknown>).pos).toEqual({ posSales: 2, offlineSales: 1, posSalesRedacted: 2, offlineSalesRedacted: 1, approvalNotesRedacted: 0 });
    expect(JSON.stringify(events)).not.toMatch(/Odete|52998224725|odete\.sintetico/u);
    // O app continua sem poder mudar o corpo guardado (fora da função da LGPD).
    expect(await errorText(database.withTenantScope(posScope(), (tx) => tx.execute(sql`
      UPDATE public.pos_offline_sales SET payload = payload || '{"observations":"x"}'::jsonb WHERE id = ${offline.offlineSaleId}::uuid`)))).toMatch(/permission denied/u);
  }, 180_000);

  it('travas: a função recusa pessoa não anonimizada e outra empresa; o migrador sem a chave local não muda o corpo', async () => {
    const titular = await party(A, 'Ainda SINTETICO Ativa', '86288366757');
    const ids = { t: A.tenantId, c: A.companyId, p: titular };
    expect(await errorText(database.withTenantScope(A, (tx) => tx.execute(sql`
      SELECT dz23_private.f5_privacy_pos_consumer_texts(${ids.t}, ${ids.c}, ${ids.p}::uuid, 'LGPD-2026-000999')`)))).toMatch(/PRIVACY_PARTY_NOT_ANONYMIZED/u);
    expect(await errorText(database.withTenantScope(A, (tx) => tx.execute(sql`
      SELECT dz23_private.f5_anonymize_party_pos(${ids.t}, ${B.companyId}, ${ids.p}::uuid, 'LGPD-2026-000999', '[]'::jsonb)`)))).toMatch(/PRIVACY_PURGE_SCOPE_MISMATCH/u);
    const [anyOffline] = await rows<{ id: string }>('SELECT id::text AS id FROM public.pos_offline_sales LIMIT 1');
    expect(anyOffline).toBeDefined();
    await admin.query('BEGIN');
    try {
      expect(await errorText(admin.query(`UPDATE public.pos_offline_sales SET payload = payload || '{"observations":"x"}'::jsonb WHERE id = $1`, [anyOffline!.id])))
        .toMatch(/POS_OFFLINE_SALE_IMMUTABLE/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('down/ da 001800 numa transação desfeita tira funções, política e exceção do gatilho; a up volta tudo', async () => {
    const UP = readSql(new URL(UP_NAME, scriptsDir));
    const DOWN = readSql(new URL(`down/${UP_NAME}`, scriptsDir));
    const objects = async () => Number((await admin.query<{ n: number }>(`SELECT
        (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'dz23_private' AND p.proname IN ('f5_privacy_pos_consumer_texts', 'f5_anonymize_party_pos'))
      + (SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid = 'public.pos_sales'::regclass AND polname = 'pos_sales_privacy_migrator')
      + (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'dz23_private' AND p.proname = 'f5_pos_offline_sales_guard' AND pg_catalog.strpos(p.prosrc, 'f5_lgpd_pos') > 0) AS n`)).rows[0]!.n);
    expect(await objects()).toBe(4);
    await admin.query('BEGIN');
    try {
      await admin.query(DOWN);
      expect(await objects()).toBe(0);
      await admin.query(UP);
      expect(await objects()).toBe(4);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await objects()).toBe(4);
  });

  // JUNCAO-O12 (T-O11-15): a conferência final da 001800 também exige SECURITY DEFINER nas três funções da LGPD do PDV; a guarda
  // da venda offline (gatilho) segue SECURITY INVOKER. Mutante: a up com uma delas INVOKER falha fechada.
  it('as três funções da LGPD do PDV são SECURITY DEFINER e a guarda é INVOKER; a up com uma INVOKER falha em DZ23_F5_LGPD_PDV_OS_CHECK:funcao', async () => {
    const rows = (await admin.query<{ proname: string; prosecdef: boolean }>(`SELECT p.proname, p.prosecdef FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'dz23_private'
         AND p.proname IN ('f5_privacy_pos_assert', 'f5_privacy_pos_consumer_texts', 'f5_anonymize_party_pos', 'f5_pos_offline_sales_guard')
       ORDER BY p.proname`)).rows;
    expect(rows).toEqual([
      { proname: 'f5_anonymize_party_pos', prosecdef: true },
      { proname: 'f5_pos_offline_sales_guard', prosecdef: false },
      { proname: 'f5_privacy_pos_assert', prosecdef: true },
      { proname: 'f5_privacy_pos_consumer_texts', prosecdef: true },
    ]);
    const UP = readSql(new URL(UP_NAME, scriptsDir));
    const DOWN = readSql(new URL(`down/${UP_NAME}`, scriptsDir));
    const definer = 'LANGUAGE plpgsql SECURITY DEFINER';
    expect(UP.split(definer)).toHaveLength(4);
    const mutant = UP.replace(definer, 'LANGUAGE plpgsql SECURITY INVOKER');
    await admin.query('BEGIN');
    try {
      await admin.query(DOWN);
      await expect(admin.query(mutant)).rejects.toThrow('DZ23_F5_LGPD_PDV_OS_CHECK:funcao');
    } finally {
      await admin.query('ROLLBACK');
    }
    const after = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'dz23_private' AND p.prosecdef
         AND p.proname IN ('f5_privacy_pos_assert', 'f5_privacy_pos_consumer_texts', 'f5_anonymize_party_pos')`)).rows[0]!.n;
    expect(after).toBe(3);
  });
});
