import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  ANONYMIZED_SIGNER_NAME,
  createServiceOrderModule,
  postgresServiceOrderBackend,
  serviceOrderContentSha256,
  ServiceOrderError,
} from '../api/src/service-orders/index.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg, syntheticPng } from './helpers/service-order-sintetico.js';

import type { ServiceOrderInput } from '../api/src/service-orders/index.js';

/*
 * F5-E1 no Postgres real (migração 20261213000350_f5_ordens_de_servico.sql), banco descartável dz23_f5_e1, como dz23_app:
 *   - numeração OS-000001 sem buraco e idempotência da abertura (também com duas aberturas simultâneas da mesma chave);
 *   - máquina de estados recusada também pelo banco (transição proibida, versão que não sobe, estado final, concluir sem
 *     aceite, conteúdo congelado); total do item pela NBR 5891 e total da OS = Σ itens conferidos pelo banco;
 *   - numeric(15,3) ↔ milésimos e bigint ↔ centavos sem float;
 *   - "só os seus" do técnico e do vendedor; quem não é nenhum dos dois recebe o MESMO 404 para OS alheia e inexistente;
 *   - empresa B não lê nem grava OS da A; só-inserção em eventos, requisições e aceite (salvo a anonimização LGPD);
 *   - hash do aceite estável (antes e depois da anonimização); foto sob guarda: o banco recusa a remoção;
 *   - duas OS no mesmo instante voltam sempre na mesma ordem;
 *   - down recusa com OS gravada; ciclo up → down → up numa transação desfeita no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// FIX-F5-O1: inquilino e empresas reais (uuid) — a unidade de negócio do teste M1 exige a empresa em public.companies.
const tenantId = randomUUID();
const scopeA = { tenantId, companyId: randomUUID() };
const scopeB = { tenantId, companyId: randomUUID() };
const customerA = randomUUID();
const customerA2 = randomUUID();
const customerB = randomUUID();
const UNKNOWN = '44444444-4444-4444-8444-444444444444';

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// FIX-F5-O1: arquivo ausente FALHA (antes virava '' e o teste seguia).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
// FIX-F5-O1: técnico e vendedor precisam ser membros ativos da empresa (company_memberships).
const MEMBERS = ['dono-1', 'tecnico-1', 'vendedor-1', 'tecnico-7', 'vendedor-7', 'tecnico-ordem'];
const unitA = randomUUID();
const upSql = read(new URL('20261213000350_f5_ordens_de_servico.sql', scriptsDir));
const downSql = read(new URL('down/20261213000350_f5_ordens_de_servico.sql', scriptsDir));
const TABLES = ['service_order_requests', 'service_order_events', 'service_order_acceptances', 'service_order_attachments', 'service_order_checklist_answers',
  'service_order_checklist_templates', 'service_order_items', 'service_orders', 'service_order_settings', 'service_order_sequences'];

type PgError = { code?: string; message?: string; hint?: string };

describeWithDatabase('F5-E1: ordens de serviço no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  const clock = { at: new Date('2026-12-13T12:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const storage = new MemoryServiceOrderStorage();
  let module: ReturnType<typeof createServiceOrderModule>;
  let keySeq = 0;
  const key = (label: string) => `chave-f5e1-${label}-${++keySeq}-${randomUUID().slice(0, 8)}`;
  const ctx = (actor = 'dono-1', options: { ownOnly?: boolean; scope?: typeof scopeA; unitIds?: string[] | null } = {}) =>
    serviceOrderContext(options.scope ?? scopeA, actor, { ownOnly: options.ownOnly ?? false, unitIds: options.unitIds ?? null });
  const input = (overrides: Partial<ServiceOrderInput> = {}): ServiceOrderInput => ({
    customerPartyId: customerA, technicianMemberId: 'tecnico-1', vendorMemberId: 'vendedor-1', reportedIssue: 'Não liga SINTETICO',
    items: [{ kind: 'servico', description: 'Diagnóstico SINTETICO', qtyMilli: 1500, unitPriceCents: 3333 }],
    ...overrides,
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    module = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage, clock });
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-E1', 'active')", [tenantId, `tenant-f5e1-${tenantId}`]);
    for (const [label, scope] of [['a', scopeA], ['b', scopeB]] as const) {
      await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-E1', 'active')",
        [scope.companyId, tenantId, `empresa-f5e1-${label}-${scope.companyId}`]);
    }
    for (const [scope, party] of [[scopeA, customerA], [scopeA, customerA2], [scopeB, customerB]] as const) {
      await asApp(scope, () => app.query(
        "INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente SINTETICO F5-E1', 'dono-1', 'dono-1', 'dono-1')",
        [party, scope.tenantId, scope.companyId],
      ), true);
    }
    for (const scope of [scopeA, scopeB]) {
      for (const member of MEMBERS) {
        await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
          [randomUUID(), scope.tenantId, scope.companyId, member]);
      }
    }
    // Membro INATIVO (não serve de técnico) e unidade de negócio da empresa A.
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'tecnico-inativo', 'operator', 'inactive')",
      [randomUUID(), scopeA.tenantId, scopeA.companyId]);
    await asApp(scopeA, () => app.query(
      "INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, 'Unidade SINTETICO F5-E1', 'ACTIVE', 'teste:fixo1', now(), now())",
      [unitA, scopeA.tenantId, scopeA.companyId, `UN-${randomUUID().slice(0, 8).toUpperCase()}`]), true);
  });

  afterAll(async () => {
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError & { domain?: string }> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ServiceOrderError) return { domain: error.code };
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const appError = (scope: typeof scopeA, statement: string, values: unknown[] = []) => errorOf(asApp(scope, () => app.query(statement, values)));

  it('ciclo up → down → up (transação desfeita no fim): o down tira tudo e o CHECK da numeração da F2 não muda', async () => {
    const definition = async () => (await admin.query<{ def: string }>(
      "SELECT pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conrelid = 'public.document_sequences'::regclass AND conname = 'document_sequences_kind_check'",
    )).rows[0]!.def;
    const guard = async () => (await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_catalog.pg_proc WHERE oid = 'dz23_private.document_sequences_guard()'::regprocedure",
    )).rows[0]!.n;
    const tables = async () => (await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relname LIKE 'service\\_order%' AND relkind = 'r'",
    )).rows[0]!.n;
    expect(upSql).not.toBe('');
    const before = await definition();
    expect(before).not.toContain('ordem_servico');
    await admin.query('BEGIN');
    try {
      // Junção F5 onda 2: o agendamento da E2 (000400) aponta a OS; o down dela roda antes, nesta transação desfeita.
      expect(await undoLaterF5Migrations(admin, '000350')).toEqual(['20261228000100_r27_preco_e_tributos.sql', '20261213001050_f5_venda_origem_os.sql', '20261213000850_f5_os_pecas_mao_de_obra.sql', '20261213000400_f5_agenda.sql']);
      // Esvazia só dentro da transação (o dono da tabela desliga os gatilhos de só-inserção; tudo volta no ROLLBACK).
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`TRUNCATE ${TABLES.map((table) => `public.${table}`).join(', ')}`);
      await admin.query(downSql);
      expect(await tables()).toBe('0');
      expect(await definition()).toBe(before);
      expect(await guard()).toBe('1');
      await admin.query(upSql);
      expect(await tables()).toBe(String(TABLES.length));
      expect(await definition()).toBe(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('numeração OS-000001 sem buraco e idempotência da abertura, também com duas aberturas simultâneas da mesma chave', async () => {
    const first = await module.orders.open(ctx(), input(), key('abrir'));
    expect(first.order.number).toMatch(/^OS-\d{6}$/u);
    const base = Number(first.order.number.slice(3));
    const sameKey = key('mesma');
    const [left, right] = await Promise.all([module.orders.open(ctx(), input(), sameKey), module.orders.open(ctx(), input(), sameKey)]);
    expect(left.order.id).toBe(right.order.id);
    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    expect((await errorOf(module.orders.open(ctx(), input({ reportedIssue: 'Outro corpo' }), sameKey))).domain).toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    const parallel = await Promise.all([0, 1, 2].map(() => module.orders.open(ctx(), input(), key('paralela'))));
    const numbers = [left.order.number, ...parallel.map((result) => result.order.number)].map((number) => Number(number.slice(3))).sort((a, b) => a - b);
    expect(numbers).toEqual([base + 1, base + 2, base + 3, base + 4]);
    const stored = await asApp(scopeA, () => app.query<{ n: string }>("SELECT count(*)::text AS n FROM public.service_order_requests WHERE key_hash IS NOT NULL AND operation = 'open'"));
    expect(Number(stored.rows[0]!.n)).toBe(5);
  });

  it('numeric(15,3) ↔ milésimos e bigint ↔ centavos sem float; o banco confere o total do item e o da OS', async () => {
    const { order } = await module.orders.open(ctx(), input({ items: [{ kind: 'servico', description: 'Fração SINTETICO', qtyMilli: 1234, unitPriceCents: 999 }] }), key('fracao'));
    // 1,234 × 999 = 1232,766 → 1233.
    expect(order.items[0]).toMatchObject({ qtyMilli: 1234, totalCents: 1233 });
    const raw = await asApp(scopeA, () => app.query<{ qty: string; total: string }>('SELECT qty::text AS qty, total_cents::text AS total FROM public.service_order_items WHERE service_order_id = $1', [order.id]));
    expect(raw.rows[0]).toEqual({ qty: '1.234', total: '1233' });
    // Empate exato: 1,500 × 3333 = 4999,5 → 5000 (par); o banco recusa 4999.
    const bad = await appError(scopeA,
      "INSERT INTO public.service_order_items (tenant_id, company_id, service_order_id, position, kind, description, qty, unit_price_cents, discount_cents, total_cents, created_by) VALUES ($1, $2, $3, 9, 'servico', 'x', 1.5, 3333, 0, 4999, 'dono-1')",
      [scopeA.tenantId, scopeA.companyId, order.id]);
    expect(bad.code).toBe('23514');
    // Item certo mas total da OS sem somar: o gatilho adiado recusa no COMMIT.
    const mismatch = await errorOf(asApp(scopeA, () => app.query(
      "INSERT INTO public.service_order_items (tenant_id, company_id, service_order_id, position, kind, description, qty, unit_price_cents, discount_cents, total_cents, created_by) VALUES ($1, $2, $3, 9, 'servico', 'x', 1.5, 3333, 0, 5000, 'dono-1')",
      [scopeA.tenantId, scopeA.companyId, order.id]), true));
    expect(mismatch.message).toMatch(/SERVICE_ORDER_TOTAL_MISMATCH/u);
  });

  it('máquina de estados recusada também pelo banco (transição proibida, versão, estado final, concluir sem aceite, conteúdo congelado)', async () => {
    const { order } = await module.orders.open(ctx(), input(), key('estado'));
    const update = (set: string) => appError(scopeA, `UPDATE public.service_orders SET ${set} WHERE id = $1`, [order.id]);
    expect((await update("status = 'concluida', version = version + 1")).hint).toBe('DZ23_SERVICE_ORDER_INVALID_TRANSITION');
    expect((await update("status = 'em_execucao'")).hint).toBe('DZ23_SERVICE_ORDER_VERSION_REQUIRED');
    expect((await update("number = 'OS-999999', version = version + 1")).hint).toBe('DZ23_SERVICE_ORDER_IMMUTABLE');
    expect((await errorOf(module.orders.transition(ctx(), order.id, 'concluida'))).domain).toBe('SERVICE_ORDER_INVALID_TRANSITION');
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    const waiting = await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect((await update("status = 'concluida', version = version + 1")).hint).toBe('DZ23_SERVICE_ORDER_ACCEPTANCE_REQUIRED');
    expect((await update("diagnosis = 'Mudou', version = version + 1")).hint).toBe('DZ23_SERVICE_ORDER_NOT_EDITABLE');
    const itemChange = await appError(scopeA, 'UPDATE public.service_order_items SET description = $2 WHERE service_order_id = $1', [order.id, 'Mudou']);
    expect(itemChange.hint).toBe('DZ23_SERVICE_ORDER_NOT_EDITABLE');
    const cancelled = await module.orders.transition(ctx(), order.id, 'em_execucao', { reason: 'Volta SINTETICO', expectedVersion: waiting.order.version });
    await module.orders.cancel(ctx(), order.id, { reason: 'Cancelada SINTETICO', expectedVersion: cancelled.order.version });
    expect((await update("status = 'em_execucao', version = version + 1")).hint).toBe('DZ23_SERVICE_ORDER_FINAL');
  });

  it('"só os seus": técnico e vendedor veem as suas; quem não é nenhum dos dois recebe o MESMO 404 para a alheia e a inexistente', async () => {
    const { order } = await module.orders.open(ctx(), input({ technicianMemberId: 'tecnico-7', vendorMemberId: 'vendedor-7' }), key('dono'));
    expect((await module.orders.get(ctx('tecnico-7', { ownOnly: true }), order.id)).id).toBe(order.id);
    expect((await module.orders.get(ctx('vendedor-7', { ownOnly: true }), order.id)).id).toBe(order.id);
    expect((await module.orders.list(ctx('tecnico-7', { ownOnly: true }), {})).orders.map((row) => row.id)).toEqual([order.id]);
    const outsider = ctx('tecnico-8', { ownOnly: true });
    const alheia = await module.orders.get(outsider, order.id).catch((error: ServiceOrderError) => error);
    const inexistente = await module.orders.get(outsider, UNKNOWN).catch((error: ServiceOrderError) => error);
    expect(alheia).toBeInstanceOf(ServiceOrderError);
    expect([alheia.code, alheia.statusCode, alheia.message]).toEqual([(inexistente as ServiceOrderError).code, (inexistente as ServiceOrderError).statusCode, inexistente.message]);
    expect((await errorOf(module.orders.transition(outsider, order.id, 'em_execucao'))).domain).toBe('SERVICE_ORDER_NOT_FOUND');
    expect((await module.orders.list(outsider, {})).orders).toEqual([]);
  });

  it('empresa B não lê nem grava OS da A (RLS); pelo serviço a OS da A é 404 na B', async () => {
    const { order } = await module.orders.open(ctx(), input(), key('isolamento'));
    const seen = await asApp(scopeB, () => app.query<{ n: string }>('SELECT count(*)::text AS n FROM public.service_orders WHERE id = $1', [order.id]));
    expect(seen.rows[0]!.n).toBe('0');
    const items = await asApp(scopeB, () => app.query<{ n: string }>('SELECT count(*)::text AS n FROM public.service_order_items WHERE service_order_id = $1', [order.id]));
    expect(items.rows[0]!.n).toBe('0');
    const changed = await asApp(scopeB, () => app.query('UPDATE public.service_orders SET diagnosis = $2, version = version + 1 WHERE id = $1', [order.id, 'Invasão']));
    expect(changed.rowCount).toBe(0);
    const forged = await appError(scopeB,
      "INSERT INTO public.service_order_events (tenant_id, company_id, service_order_id, seq, kind, actor_id) VALUES ($1, $2, $3, 99, 'atualizada', 'dono-1')",
      [scopeA.tenantId, scopeA.companyId, order.id]);
    expect(forged.code).toBe('42501');
    expect((await errorOf(module.orders.get(ctx('dono-1', { scope: scopeB }), order.id))).domain).toBe('SERVICE_ORDER_NOT_FOUND');
    const fromB = await module.orders.open(ctx('dono-1', { scope: scopeB }), input({ customerPartyId: customerB }), key('empresa-b'));
    expect(fromB.order.number).toBe('OS-000001');
    // Cliente da A não serve para OS da B.
    expect((await errorOf(module.orders.open(ctx('dono-1', { scope: scopeB }), input({ customerPartyId: customerA }), key('cliente-alheio')))).domain).toBe('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
  });

  it('só-inserção: eventos, requisições e aceite recusam UPDATE e DELETE (privilégio do app e gatilho do dono)', async () => {
    const { order } = await module.orders.open(ctx(), input(), key('so-insercao'));
    for (const table of ['service_order_events', 'service_order_requests']) {
      expect((await appError(scopeA, `UPDATE public.${table} SET actor_id = actor_id`)).code, table).toBe('42501');
      expect((await appError(scopeA, `DELETE FROM public.${table}`)).code, table).toBe('42501');
    }
    expect((await appError(scopeA, 'DELETE FROM public.service_orders WHERE id = $1', [order.id])).code).toBe('42501');
    await admin.query('BEGIN');
    try {
      const owner = await errorOf(admin.query('UPDATE public.service_order_events SET kind = $2 WHERE service_order_id = $1', [order.id, 'atualizada']));
      expect(owner.hint).toBe('DZ23_SERVICE_ORDER_APPEND_ONLY');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('hash do aceite estável: o gravado = o recalculado, antes e depois da anonimização LGPD; o banco só deixa anonimizar', async () => {
    const template = await module.checklist.createTemplate(ctx(), { name: `Checklist ${randomUUID()}`, items: [{ key: 'liga', label: 'Liga?', type: 'sim_nao' }] });
    const { order } = await module.orders.open(ctx(), input({ customerPartyId: customerA2, equipment: { description: 'Notebook SINTETICO', serial: 'SN-1' } }), key('aceite'));
    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'liga', value: true }] });
    const photo = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(order.id) });
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    const preview = await module.acceptance.preview(ctx(), order.id);
    expect(serviceOrderContentSha256(preview.content)).toBe(preview.contentSha256);
    const accepted = await module.acceptance.accept(ctx(), order.id, { signerName: 'Titular SINTETICO', signerDocument: '12345678909', signaturePng: syntheticPng(order.id), contentSha256: preview.contentSha256 });
    expect(accepted.order.status).toBe('concluida');
    const stored = await asApp(scopeA, () => app.query<{ sha: string; name: string }>('SELECT content_sha256 AS sha, signer_name AS name FROM public.service_order_acceptances WHERE service_order_id = $1', [order.id]));
    expect(stored.rows[0]).toEqual({ sha: preview.contentSha256, name: 'Titular SINTETICO' });
    expect((await module.acceptance.preview(ctx(), order.id)).contentSha256).toBe(preview.contentSha256);

    // O app não muda o hash nem apaga o aceite; o banco recusa a foto sob guarda.
    expect((await appError(scopeA, 'UPDATE public.service_order_acceptances SET content_sha256 = $2 WHERE service_order_id = $1', [order.id, 'f'.repeat(64)])).code).toBe('42501');
    expect((await appError(scopeA, "UPDATE public.service_order_acceptances SET signer_name = 'Outro nome' WHERE service_order_id = $1", [order.id])).hint).toBe('DZ23_SERVICE_ORDER_ACCEPTANCE_IMMUTABLE');
    expect((await appError(scopeA, 'DELETE FROM public.service_order_acceptances WHERE service_order_id = $1', [order.id])).code).toBe('42501');
    expect((await appError(scopeA, "UPDATE public.service_order_attachments SET removed_at = now(), removed_by = 'dono-1' WHERE id = $1", [photo.photo.id])).hint)
      .toBe('DZ23_DOCUMENT_UNDER_LEGAL_RETENTION');
    expect((await errorOf(module.attachments.removePhoto(ctx(), order.id, photo.photo.id))).domain).toBe('DOCUMENT_UNDER_LEGAL_RETENTION');

    expect(await module.acceptance.anonymizeCustomer(ctx(), customerA2)).toEqual({ anonymized: 1 });
    const anonymized = await asApp(scopeA, () => app.query<{ sha: string; name: string; doc: string | null; at: string | null }>(
      'SELECT content_sha256 AS sha, signer_name AS name, signer_document AS doc, anonymized_at::text AS at FROM public.service_order_acceptances WHERE service_order_id = $1', [order.id]));
    expect(anonymized.rows[0]).toMatchObject({ sha: preview.contentSha256, name: ANONYMIZED_SIGNER_NAME, doc: null });
    expect(anonymized.rows[0]!.at).not.toBeNull();
    expect((await module.acceptance.preview(ctx(), order.id)).contentSha256).toBe(preview.contentSha256);
    expect(await module.acceptance.anonymizeCustomer(ctx(), customerA2)).toEqual({ anonymized: 0 });
    expect((await module.orders.get(ctx(), order.id)).status).toBe('concluida');
  });

  it('duas OS no mesmo instante voltam sempre na mesma ordem (created_at DESC, id DESC)', async () => {
    clock.at = new Date('2026-12-14T09:00:00.000Z');
    const opened = [];
    for (let index = 0; index < 3; index += 1) opened.push((await module.orders.open(ctx('dono-1'), input({ technicianMemberId: 'tecnico-ordem' }), key('ordem'))).order.id);
    const expected = [...opened].sort().reverse();
    for (let round = 0; round < 3; round += 1) {
      const listed = await module.orders.list(ctx('tecnico-ordem', { ownOnly: true }), {});
      expect(listed.orders.map((row) => row.id)).toEqual(expected);
    }
    clock.at = new Date('2026-12-13T12:00:00.000Z');
  });

  it('junção F5 onda 1: depósito da peça só da MESMA empresa (FK composta para inventory_locations); inexistente ou de outra empresa é recusado', async () => {
    const location = async (scope: typeof scopeA, code: string): Promise<string> => (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, $4, 'teste:f5e1') RETURNING id::text AS id",
      [scope.tenantId, scope.companyId, code, `Depósito ${code} SINTETICO`],
    )).rows[0]!.id;
    const suffix = randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
    const locationA = await location(scopeA, `DEPA-${suffix}`);
    const locationB = await location(scopeB, `DEPB-${suffix}`);
    const product = randomUUID();
    await admin.query(
      "INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'Peça SINTETICO F5-E1', $4, 10.00, 'dono-1')",
      [product, scopeA.tenantId, scopeA.companyId, `PECA-${suffix}`],
    );
    const piece = (locationId: string) => input({ items: [{ kind: 'peca', productId: product, description: 'Peça SINTETICO', qtyMilli: 1000, unitPriceCents: 1000, locationId }] });
    // Pelo serviço: depósito da A passa; o da B e um inexistente viram SERVICE_ORDER_LOCATION_NOT_FOUND (422) e nada é gravado.
    const { order } = await module.orders.open(ctx(), piece(locationA), key('deposito-a'));
    expect(order.items[0]).toMatchObject({ kind: 'peca', locationId: locationA });
    expect((await errorOf(module.orders.open(ctx(), piece(locationB), key('deposito-b')))).domain).toBe('SERVICE_ORDER_LOCATION_NOT_FOUND');
    expect((await errorOf(module.orders.open(ctx(), piece(UNKNOWN), key('deposito-x')))).domain).toBe('SERVICE_ORDER_LOCATION_NOT_FOUND');
    // Direto no banco, como dz23_app: a FK recusa a troca para o depósito de outra empresa.
    const moved = await appError(scopeA, 'UPDATE public.service_order_items SET location_id = $2 WHERE service_order_id = $1', [order.id, locationB]);
    expect(moved).toMatchObject({ code: '23503', constraint: 'service_order_items_location_fkey' });
  });

  it('FIX-F5-O1 (M1): membro sem unidade (unitIds = []) não vê nem mexe na OS de unidade; com unidade vê a sem unidade; o dono vê tudo', async () => {
    const inUnit = await module.orders.open(ctx(), input({ businessUnitId: unitA }), key('m1-unidade'));
    const noUnit = await module.orders.open(ctx(), input(), key('m1-sem-unidade'));
    const noUnits = ctx('tecnico-1', { unitIds: [] });
    const listed = (await module.orders.list(noUnits, {})).orders.map((row) => row.id);
    expect(listed).toContain(noUnit.order.id);
    expect(listed).not.toContain(inUnit.order.id);
    // Uma tentativa por vez (cada uma só começa quando a anterior terminou).
    for (const attempt of [
      () => module.orders.get(noUnits, inUnit.order.id),
      () => module.orders.update(noUnits, inUnit.order.id, { diagnosis: 'Invasão' }, 1),
      () => module.orders.transition(noUnits, inUnit.order.id, 'em_execucao'),
      () => module.attachments.addPhoto(noUnits, inUnit.order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(`m1-${inUnit.order.id}`) }),
      () => module.acceptance.preview(noUnits, inUnit.order.id),
      () => module.acceptance.accept(noUnits, inUnit.order.id, { signerName: 'Cliente SINTETICO', contentSha256: 'a'.repeat(64) }),
    ]) {
      expect((await errorOf(attempt())).domain).toBe('SERVICE_ORDER_NOT_FOUND');
    }
    expect((await errorOf(module.orders.open(noUnits, input({ businessUnitId: unitA }), key('m1-negada')))).domain).toBe('SERVICE_ORDER_BUSINESS_UNIT_DENIED');
    expect((await module.orders.open(noUnits, input(), key('m1-livre'))).order.businessUnitId).toBeNull();
    const withUnit = ctx('tecnico-1', { unitIds: [unitA] });
    expect((await module.orders.get(withUnit, inUnit.order.id)).id).toBe(inUnit.order.id);
    expect((await module.orders.get(withUnit, noUnit.order.id)).id).toBe(noUnit.order.id);
    const owner = (await module.orders.list(ctx(), { limit: 200 })).orders.map((row) => row.id);
    expect(owner).toEqual(expect.arrayContaining([inUnit.order.id, noUnit.order.id]));
    expect((await module.orders.get(ctx(), inUnit.order.id)).version).toBe(1);
  });

  it('FIX-F5-O1: técnico e vendedor precisam ser membros ATIVOS da MESMA empresa (company_memberships)', async () => {
    for (const technicianMemberId of ['ninguem-sintetico', 'tecnico-inativo']) {
      expect((await errorOf(module.orders.open(ctx(), input({ technicianMemberId }), key('membro')))).domain, technicianMemberId).toBe('SERVICE_ORDER_MEMBER_NOT_FOUND');
    }
    // Membro só da empresa B não serve na A (e o vínculo da A não é lido pela B).
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'so-na-b', 'operator', 'active')",
      [randomUUID(), scopeB.tenantId, scopeB.companyId]);
    expect((await errorOf(module.orders.open(ctx(), input({ vendorMemberId: 'so-na-b' }), key('membro-b')))).domain).toBe('SERVICE_ORDER_MEMBER_NOT_FOUND');
    const { order } = await module.orders.open(ctx(), input(), key('membro-ok'));
    expect((await errorOf(module.orders.update(ctx(), order.id, { technicianMemberId: 'ninguem-sintetico' }, 1))).domain).toBe('SERVICE_ORDER_MEMBER_NOT_FOUND');
    expect((await module.orders.update(ctx(), order.id, { technicianMemberId: 'tecnico-7' }, 1)).technicianMemberId).toBe('tecnico-7');
  });

  it('FIX-F5-O1: período da lista pelo dia de negócio da empresa (America/Sao_Paulo), não UTC', async () => {
    clock.at = new Date('2030-03-15T02:30:00.000Z'); // 14/03 23h30 em São Paulo
    const late = (await module.orders.open(ctx(), input({ technicianMemberId: 'tecnico-7' }), key('periodo'))).order;
    clock.at = new Date('2026-12-13T12:00:00.000Z');
    const onDay = (await module.orders.list(ctx(), { from: '2030-03-14', to: '2030-03-14' })).orders.map((row) => row.id);
    expect(onDay).toEqual([late.id]);
    expect((await module.orders.list(ctx(), { from: '2030-03-15' })).orders.map((row) => row.id)).not.toContain(late.id);
  });

  it('FIX-F5-O1: o banco só aceita OS nascendo aberta na versão 1 (dz23_app); o migrador escapa', async () => {
    const insert = (status: string, version: number) => appError(scopeA,
      `INSERT INTO public.service_orders (tenant_id, company_id, number, sequence_number, customer_party_id, status, reported_issue, total_cents, acceptance_required, version, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'Defeito SINTETICO', 0, true, $7, 'dono-1')`,
      [scopeA.tenantId, scopeA.companyId, 'OS-900001', 900001, customerA, status, version]);
    expect((await insert('concluida', 1)).hint).toBe('DZ23_SERVICE_ORDER_INVALID_TRANSITION');
    expect((await insert('aberta', 2)).hint).toBe('DZ23_SERVICE_ORDER_INVALID_TRANSITION');
    expect((await insert('aberta', 1)).code).toBe('NO_ERROR');
    await admin.query('BEGIN');
    try {
      await admin.query(
        `INSERT INTO public.service_orders (tenant_id, company_id, number, sequence_number, customer_party_id, status, reported_issue, total_cents, acceptance_required, version, created_by)
         VALUES ($1, $2, 'OS-900002', 900002, $3, 'concluida', 'Legado SINTETICO', 0, false, 3, 'migracao:teste')`,
        [scopeA.tenantId, scopeA.companyId, customerA]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O1: o aceite só aponta para o anexo do traço (assinatura) da mesma OS — uma foto é recusada pelo banco', async () => {
    const { order } = await module.orders.open(ctx(), input(), key('aceite-anexo'));
    const photo = await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(`anexo-${order.id}`) });
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    const forged = await appError(scopeA,
      `INSERT INTO public.service_order_acceptances (tenant_id, company_id, service_order_id, kind, signer_name, signed_at, content_sha256, signature_attachment_id, created_by)
       VALUES ($1, $2, $3, 'assinatura', 'Cliente SINTETICO', now(), $4, $5, 'dono-1')`,
      [scopeA.tenantId, scopeA.companyId, order.id, 'a'.repeat(64), photo.photo.id]);
    expect(forged.hint).toBe('DZ23_SERVICE_ORDER_SIGNATURE_ATTACHMENT_INVALID');
    // Pelo serviço, o traço vira anexo assinatura e o aceite grava.
    const preview = await module.acceptance.preview(ctx(), order.id);
    const accepted = await module.acceptance.accept(ctx(), order.id, { signerName: 'Cliente SINTETICO', signaturePng: syntheticPng(`anexo-${order.id}`), contentSha256: preview.contentSha256 });
    expect(accepted.order.acceptance?.kind).toBe('assinatura');
  });

  it('FIX-F5-O1: o down/ recusa fora de transação explícita, sem mudar nada', async () => {
    // FIX-F5-O2 (item 9): "fora de transação" = comando a comando (o marcador numa transação, o resto noutra), sem relógio.
    const refused = await runDownStatementByStatement(admin, downSql);
    expect(refused.message).toMatch(/DZ23_F5_ORDENS_SERVICO_DOWN_NOT_IN_TRANSACTION/u);
    // F5-E3: conta só as 10 tabelas desta migração (a 000850 da E3 acrescenta service_order_part_movements e
    // service_order_labor_entries, que não são da 000350).
    const still = await admin.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY ($1::text[]) AND relkind = 'r'", [TABLES]);
    expect(still.rows[0]!.n).toBe(String(TABLES.length));
  });

  it('down recusa com OS gravada (nada muda)', async () => {
    await admin.query('BEGIN');
    try {
      const refused = await errorOf(admin.query(downSql));
      expect(refused.message).toMatch(/DZ23_F5_ORDENS_SERVICO_DOWN_HAS_ROWS/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    const still = await admin.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_catalog.pg_class WHERE relname = 'service_orders' AND relnamespace = 'public'::regnamespace");
    expect(still.rows[0]!.n).toBe('1');
  });
});
