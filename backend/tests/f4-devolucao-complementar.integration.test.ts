import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  FiscalReturnService,
  postgresFiscalReturnBackend,
  postgresReceivedReturnSource,
  returnFinanceEffects,
  withFiscalReturns,
} from '../api/src/fiscal/events/returns/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { assertPosSaleWithoutLiveFiscalDocument } from '../api/src/pos/pos-fiscal-lock.js';
import { postgresSaleFiscalView } from '../api/src/sales/sales-fiscal-view.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { NFE_MODEL_CAPABILITIES, RecordingFinanceReturns } from './helpers/fiscal-return-harness.js';
import { operationFor, profileFor } from './helpers/fiscal-cenarios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EmittedReturnOriginals, ReturnOriginal } from '../api/src/fiscal/events/returns/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalPreview } from '../api/src/fiscal/tax-engine/preview.service.js';

/*
 * F4-E4 no Postgres real (banco descartável dz23_f4_e4, todas as migrações da pasta, inclusive a 20261210001310):
 *   - a devolução grava o pedido (`fiscal_return_requests`) e sai pela emissão da D4 com origem `devolucao` = pedido,
 *     finalidade `devolucao` e `referenced_document_id` = a original (FK composta);
 *   - o saldo "soma das devoluções com nota viva ≤ faturado" é lido do banco (pedido × fiscal_documents) com a trava por original;
 *   - RLS: a empresa B não lê nem grava pedido da A; só-inserção (app sem UPDATE/DELETE; migrador recebe DZ23_FISCAL_APPEND_ONLY);
 *   - CHECK de coerência (complementar com linhas → recusa) e FK da nota recebida;
 *   - junção H3+E4: a devolução autorizada grava `fiscal.document.returned` em `accounting_events` na MESMA transação.
 * O cálculo e a original são dublês (o motor e a origem têm testes próprios); o resto é o código de produção. SINTETICO.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const RULE_ID = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-E4: devolução e complementar no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string; hint?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message, hint: failure.hint }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-E4', 'active')",
      [companyId, tenantId, `company-f4e4-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-e4') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  let seq = 0;
  function setup(scope: Scope, now = '2026-12-20T12:00:00.000Z', environment?: 'producao') {
    const clock = { now: () => new Date(now) };
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++seq);
    const base = provider.capabilities();
    provider.capabilities = () => ({ ...base, byModel: { ...base.byModel, nfe: NFE_MODEL_CAPABILITIES } });
    const composer = fakeComposer();
    const documents = postgresFiscalIssuanceBackend(database);
    const backend = postgresFiscalReturnBackend(database);
    const providers = fakeResolver(provider);
    const forIssue = providers.forIssue.bind(providers);
    if (environment) providers.forIssue = async (...args: Parameters<typeof forIssue>) => ({ ...await forIssue(...args), environment });
    const finance = new RecordingFinanceReturns();
    // Pedido sem identificação congelada: o compositor não precisa do estabelecimento (nenhuma leitura).
    const routing = withFiscalReturns({ origins: fakeOrigins(), composer }, backend, { establishment: async () => null });
    const calculations = new PostgresTaxCalculationRepository();
    const issuance = new FiscalIssuanceService({
      backend: documents, origins: routing.origins, composer: routing.composer, calculations, providers,
      quota: fakeQuota(), clock, returnEffects: returnFinanceEffects(finance, backend.requests as never),
      accounting: new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones }),
    });
    const actor = (actorId = 'dono-1'): FiscalActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
    const originalOf = (row: { id: string; accessKey: string | null }): ReturnOriginal => ({
      source: 'emitida', documentId: row.id, receivedId: null, model: 'nfe', accessKey: row.accessKey!, establishmentId: scope.establishmentId,
      factDate: '2026-12-10', ownerUserId: 'dono-1', recipientPartyId: null,
      recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false }, counterpart: null,
      header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      items: [{ itemId: '1', description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: '000001', indOp: null,
        quantity: '5', unitCents: 2_000, discountCents: 0, grossCents: 10_000 }],
    });
    const originals: EmittedReturnOriginals = {
      async load(tx, asked, documentId) {
        const row = await documents.repository.findById(tx, asked, documentId);
        if (!row) throw Object.assign(new Error('nao encontrada'), { code: 'FISCAL_RETURN_ORIGINAL_NOT_FOUND' });
        return { row, original: originalOf(row) };
      },
    };
    // A trava da Reforma lê o perfil do insumo, que a prévia real sempre devolve.
    const preview = { preview: async () => ({ previewHash: composer.previewHash(), input: { emitter: { profile: profileFor(scope.establishmentId) } }, result: { items: [], totals: { documentCents: 6_000 } } }) as unknown as FiscalPreview };
    const drafts = {
      establishment: async () => ({ id: scope.establishmentId, timeZone: 'America/Sao_Paulo', uf: 'SP', cityIbge: '3550308' }),
      operationRules: async () => [operationFor({ id: RULE_ID, name: 'Devolução de venda SINTETICO', purpose: 'devolucao', cfopInternal: '1202', cfopInterstate: '2202', cfopExport: null })],
    } as unknown as ConstructorParameters<typeof FiscalReturnService>[0]['drafts'];
    const returns = new FiscalReturnService({ backend, documents, originals, drafts, preview, issuance, providers, clock, effects: finance });
    const issueOriginal = async (origin: { kind: 'manual' | 'venda' | 'pdv'; id: string } = { kind: 'manual', id: randomUUID() }) => (await issuance.issue(actor(), {
      origin, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
      idempotencyKey: `chave-e4-original-${randomUUID()}`,
    })).document;
    const returnOf = (documentId: string, quantity: string, key = `chave-e4-devolucao-${randomUUID()}`) => returns.issue(actor(), { source: 'emitida', documentId }, {
      lines: [{ itemId: '1', quantity }], previewHash: composer.previewHash(), idempotencyKey: key,
    });
    return { provider, returns, issueOriginal, returnOf, finance };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-E4', 'active')", [tenantId, `tenant-f4e4-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    // Limpeza do banco descartável (gatilhos de só-inserção desligados só nesta transação do migrador).
    const tables = ['accounting_events', 'fiscal_return_holds', 'fiscal_return_requests', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('devolução grava o pedido e a nota (origem devolucao, finalidade devolucao, FK para a original); saldo lido do banco', async () => {
    const env = setup(companyA);
    const original = await env.issueOriginal();
    const first = await env.returnOf(original.id, '3');
    expect(first.document).toMatchObject({ status: 'autorizada', purpose: 'devolucao', referencedDocumentId: original.id, origin: { kind: 'devolucao', id: first.request.id } });
    const stored = await admin.query('SELECT kind, source, original_document_id::text AS original, lines, complement FROM fiscal_return_requests WHERE id = $1', [first.request.id]);
    expect(stored.rows).toEqual([{ kind: 'devolucao', source: 'emitida', original: original.id, lines: [{ itemId: '1', quantity: '3' }], complement: null }]);
    const doc = await admin.query('SELECT origin_kind, origin_id, purpose, referenced_document_id::text AS referenced FROM fiscal_documents WHERE id = $1', [first.document.id]);
    expect(doc.rows).toEqual([{ origin_kind: 'devolucao', origin_id: first.request.id, purpose: 'devolucao', referenced: original.id }]);
    expect(env.finance.calls).toHaveLength(1);
    await expect(env.returnOf(original.id, '3')).rejects.toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL' });
    await expect(env.returnOf(original.id, '2')).resolves.toMatchObject({ document: { status: 'autorizada' } });
  });

  it('devolução de nota de 2026 pedida em 2027 na produção: nenhuma nota, um pedido guardado, o dinheiro uma vez e uma tarefa só, da empresa', async () => {
    const original = await setup(companyA).issueOriginal();
    const env = setup(companyA, '2027-01-04T12:00:00.000Z', 'producao');
    await expect(env.returnOf(original.id, '3')).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', details: { taskId: expect.any(String) } });
    await expect(env.returnOf(original.id, '3')).rejects.toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL', message: expect.stringMatching(/já está guardada/u) });
    const tasksOf = (scope: Scope) => asApp(scope, async () => (await app.query("SELECT resource, data FROM public.workspace_records WHERE data ->> 'type' = 'devolucao_aguarda_liberacao'")).rows);
    expect(await tasksOf(companyA)).toEqual([{ resource: 'tasks', data: expect.objectContaining({ documentId: original.id, lines: [{ itemId: '1', quantity: '3' }], amountCents: 6_000, status: 'open', ownerId: 'dono-1' }) }]);
    expect(await tasksOf(companyB)).toEqual([]);
    expect(env.provider.issued).toEqual([]);
    expect((await admin.query('SELECT count(r.id)::int AS n, count(g.request_id)::int AS held FROM fiscal_return_requests AS r LEFT JOIN fiscal_return_holds AS g ON g.request_id = r.id WHERE r.original_document_id = $1', [original.id])).rows).toEqual([{ n: 1, held: 1 }]);
    expect(env.finance.calls).toMatchObject([{ originalDocumentId: original.id, amountCents: 6_000 }]);
  });

  it('FIX-F6-RISCO: duas devoluções de 3 (de 5) ao mesmo tempo, com chaves diferentes → uma nota só; a outra é recusada pelo saldo', async () => {
    const env = setup(companyA);
    const original = await env.issueOriginal();
    const results = await Promise.allSettled([env.returnOf(original.id, '3'), env.returnOf(original.id, '3')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL' });
    const notes = await admin.query("SELECT count(*)::int AS n FROM fiscal_documents WHERE referenced_document_id = $1::uuid AND canonical_status = 'autorizada'", [original.id]);
    expect(notes.rows).toEqual([{ n: 1 }]);
    expect(env.finance.calls).toHaveLength(1);
  });

  it('junção H3+E4: a devolução autorizada grava fiscal.document.returned (ligado à original) uma vez, junto com a nota', async () => {
    const env = setup(companyA);
    const original = await env.issueOriginal();
    const returned = await env.returnOf(original.id, '1', 'chave-juncao-h3-e4-devolucao-SINTETICO');
    const again = await env.returnOf(original.id, '1', 'chave-juncao-h3-e4-devolucao-SINTETICO');
    expect(again).toMatchObject({ replayed: true, document: { id: returned.document.id } });
    const events = await admin.query<{ event_type: string; source_entity_id: string; establishment_id: string; total_cents: string; payload: { links?: Record<string, unknown> } }>(
      `SELECT event_type, source_entity_id, establishment_id::text AS establishment_id, total_cents::text AS total_cents, payload
         FROM accounting_events WHERE tenant_id = $1 AND company_id = $2 AND source_domain = 'fiscal' AND source_entity_id = ANY($3::text[]) ORDER BY seq`,
      [companyA.tenantId, companyA.companyId, [original.id, returned.document.id]]);
    expect(events.rows.map((row) => [row.event_type, row.source_entity_id])).toEqual([
      ['fiscal.document.authorized', original.id], ['fiscal.document.returned', returned.document.id],
    ]);
    expect(events.rows[1]!.establishment_id).toBe(companyA.establishmentId);
    expect(JSON.stringify(events.rows[1]!.payload)).toContain(original.id);
    expect(env.finance.calls.filter((call) => call.fiscalDocumentId === returned.document.id)).toHaveLength(1);
  });

  it.each(['venda', 'pdv'] as const)('R-27-37: %s com devolução viva continua travada depois que a nota original é cancelada; cancelada a devolução, libera', async (kind) => {
    const env = setup(companyA);
    const origin = { kind, id: randomUUID() };
    const original = await env.issueOriginal(origin);
    const locked = (scope: Scope) => (kind === 'venda'
      ? postgresSaleFiscalView(database).liveReturnForSale!(scope, origin.id).then((found) => found?.id ?? null)
      : database.withTenantScope(scope, (tx) => assertPosSaleWithoutLiveFiscalDocument(tx, scope, origin.id)).then(() => null, (error: Error) => error.message));
    /** Só a situação importa aqui; o caminho do cancelamento tem testes próprios. */
    const cancelled = async (id: string) => {
      await admin.query('BEGIN');
      await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER USER');
      await admin.query("UPDATE public.fiscal_documents SET canonical_status = 'cancelada' WHERE id = $1", [id]);
      await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    };
    if (kind === 'venda') expect(await locked(companyA)).toBeNull();
    const returned = await env.returnOf(original.id, '3');
    await cancelled(original.id);
    if (kind === 'venda') expect(await locked(companyA)).toBe(returned.document.id);
    else expect(await locked(companyA)).toMatch(/devolução.*duas vezes/u);
    expect(await locked(companyB)).toBeNull();
    await cancelled(returned.document.id);
    expect(await locked(companyA)).toBeNull();
  });

  it('RLS: a empresa B não lê nem grava pedido da A', async () => {
    const env = setup(companyA);
    const original = await env.issueOriginal();
    const result = await env.returnOf(original.id, '1');
    const seen = await asApp(companyB, async () => (await app.query('SELECT id FROM fiscal_return_requests WHERE id = $1', [result.request.id])).rows);
    expect(seen).toEqual([]);
    const own = await asApp(companyA, async () => (await app.query('SELECT id FROM fiscal_return_requests WHERE id = $1', [result.request.id])).rows);
    expect(own).toHaveLength(1);
    const forged = await asApp(companyB, () => pgFailure(app.query(
      `INSERT INTO fiscal_return_requests (id, tenant_id, company_id, kind, source, original_document_id, original_access_key, establishment_id, fact_date,
         operation_rule_id, owner_user_id, original, lines, idempotency_key_hash, request_hash, created_by)
       VALUES ($1, $2, $3, 'devolucao', 'emitida', $4, $5, $6, '2026-12-20', $7, 'intruso', '{}', '[{"itemId":"1","quantity":"1"}]', $8, $8, 'intruso')`,
      [randomUUID(), companyA.tenantId, companyA.companyId, original.id, original.accessKey, companyA.establishmentId, RULE_ID, 'f'.repeat(64)])));
    expect(forged?.code).toBe('42501');
  });

  it('só-inserção: app sem UPDATE/DELETE; migrador recebe DZ23_FISCAL_APPEND_ONLY', async () => {
    const env = setup(companyA);
    const original = await env.issueOriginal();
    const result = await env.returnOf(original.id, '1');
    const update = await asApp(companyA, () => pgFailure(app.query("UPDATE fiscal_return_requests SET owner_user_id = 'outro' WHERE id = $1", [result.request.id])));
    expect(update?.code).toBe('42501');
    const remove = await asApp(companyA, () => pgFailure(app.query('DELETE FROM fiscal_return_requests WHERE id = $1', [result.request.id])));
    expect(remove?.code).toBe('42501');
    const migratorUpdate = await pgFailure(admin.query("UPDATE fiscal_return_requests SET owner_user_id = 'outro' WHERE id = $1", [result.request.id]));
    expect(migratorUpdate?.hint).toBe('DZ23_FISCAL_APPEND_ONLY');
    const migratorDelete = await pgFailure(admin.query('DELETE FROM fiscal_return_requests WHERE id = $1', [result.request.id]));
    expect(migratorDelete?.hint).toBe('DZ23_FISCAL_APPEND_ONLY');
  });

  it('CHECK de coerência (complementar com linhas) e FK da nota recebida', async () => {
    const env = setup(companyA);
    const original = await env.issueOriginal();
    const insert = (kind: string, source: string, documentId: string | null, receivedId: string | null, lines: string, complement: string | null) => pgFailure(admin.query(
      `INSERT INTO fiscal_return_requests (id, tenant_id, company_id, kind, source, original_document_id, original_received_id, original_access_key, establishment_id,
         fact_date, operation_rule_id, owner_user_id, original, lines, complement, idempotency_key_hash, request_hash, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2026-12-20', $10, 'dono-1', '{}', $11::jsonb, $12::jsonb, $13, $13, 'dono-1')`,
      [randomUUID(), companyA.tenantId, companyA.companyId, kind, source, documentId, receivedId, original.accessKey, companyA.establishmentId, RULE_ID, lines, complement,
        randomUUID().replace(/-/gu, '').padEnd(64, '0')]));
    expect((await insert('complementar', 'emitida', original.id, null, '[{"itemId":"1","quantity":"1"}]', '{"kind":"valor"}'))?.constraint).toBe('fiscal_return_requests_kind_payload_check');
    expect((await insert('devolucao', 'recebida', original.id, null, '[{"itemId":"1","quantity":"1"}]', null))?.constraint).toBe('fiscal_return_requests_original_check');
    expect((await insert('devolucao', 'recebida', null, randomUUID(), '[{"itemId":"1","quantity":"1"}]', null))?.constraint).toBe('fiscal_return_requests_received_fkey');
    expect(await insert('complementar', 'emitida', original.id, null, '[]', '{"kind":"valor","itemId":"1","amountCents":100,"reason":"SINTETICO"}')).toBeNull();
  });

  it('nota recebida desconhecida → a fonte do Postgres devolve null (404 no serviço)', async () => {
    const source = postgresReceivedReturnSource(database, undefined);
    await expect(source.load(companyA, randomUUID())).resolves.toBeNull();
  });
});
