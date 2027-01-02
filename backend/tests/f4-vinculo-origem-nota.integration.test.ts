import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { SaleNoteMarkService, postgresSaleNoteMarks } from '../api/src/fiscal/alerts/sale-note-marks.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  OriginFiscalService,
  PostgresFiscalOriginLinkRepository,
  postgresFiscalOriginSources,
  postgresOriginDraftDependencies,
  salesFiscalOriginReaders,
  withOriginDrafts,
} from '../api/src/fiscal/origins/index.js';
import { postgresAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { posConsumerPartyId } from '../api/src/pos/pos-consumer.js';
import { POS_SYSTEM_ACTOR, posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { postgresSaleFiscalView } from '../api/src/sales/sales-fiscal-view.js';
import { DrizzleSalesRepository } from '../api/src/sales/sales.repository.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeQuota, fakeResolver, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { POS_SALE_TABLES, insertPosSale } from './helpers/pos-sale-row.js';

import type { FiscalActorContext, FiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import type { FiscalOriginLinkRepository } from '../api/src/fiscal/origins/index.js';

/*
 * F4-H1 no Postgres real (banco descartável dz23_f4_h1, migrações até a 20261210000800 + a 000850):
 *   - leitor da venda (travada), emissão da D4 (compositor SINTETICO da D4 atrás do rascunho por modelo da H1; provedor
 *     falso) e o vínculo nota ↔ venda ↔ parcelas em fiscal_document_origins;
 *   - B não emite nem lê a venda/vínculo da A (RLS + escopo);
 *   - duas emissões concorrentes da mesma venda → uma nota (a outra 409);
 *   - guarda do banco: venda com nota viva não cancela nem troca a regra de operação (SALE_LOCKED_BY_FISCAL_DOCUMENT), mesmo
 *     por SQL direto; sem nota viva, a regra de operação da venda confirmada muda; o espelho do PDV também trava (vínculo);
 *   - PEND-226: marcar a venda como sem nota pelo DZ23 e emitir a nota dela entram em fila, e vale quem chegou primeiro;
 *   - PEND-393: a venda marcada não guarda aviso aberto de "nota não emitida", em qualquer ordem entre marcar e registrar o aviso;
 *   - vínculo só-inserção (UPDATE/DELETE recusados).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Company = { tenantId: string; companyId: string; establishmentId: string; customerId: string; productId: string };

describeWithDatabase('F4-H1: nota a partir da venda no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Company;
  let companyB: Company;
  const actor = 'vendedor-sintetico-1';

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { message?: string; code?: string }) => ({ message: failure.message, code: failure.code }));
  const failure = (promise: Promise<unknown>) => promise.then(() => null, (error: Error & { code?: string; statusCode?: number }) => error);

  async function company(cnpj: string): Promise<Company> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-H1', 'active')", [companyId, tenantId, `company-f4h1-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:f4-h1', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
       RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const scope = { tenantId, companyId };
    const parties = new DrizzlePartiesRepository(database);
    const catalog = new DrizzleCatalogRepository(database);
    const customer = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, {
      kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', document: { kind: 'cnpj', value: '11222333000181' }, taxpayerIndicator: 'nao_contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }],
    }, actor));
    await database.withTenantScope(scope, (tx) => parties.create(tx, scope, {
      id: posConsumerPartyId(scope), kind: 'pf', roles: ['customer'], name: 'Consumidor final',
    }, POS_SYSTEM_ACTOR));
    const product = await database.withTenantScope(scope, (tx) => catalog.create(tx, scope, {
      type: 'produto', format: 'simples', name: 'Mesa SINTETICO', sku: `MESA-${companyId.slice(0, 8)}`, unit: 'UN', salePriceCents: 10000,
      fiscal: { ncm: '94036000', origin: 0 },
    }, actor));
    return { ...scope, establishmentId: establishment.rows[0]!.id, customerId: customer.id, productId: product.id };
  }

  let number = 0;
  async function sale(scope: Company, options: { id?: string; origin?: 'manual' | 'pdv'; partyId?: string } = {}) {
    number += 1;
    return database.withTenantScope(scope, (tx) => new DrizzleSalesRepository(database).create(tx, scope, {
      ...(options.id ? { id: options.id } : {}), kind: 'venda', number, partyId: options.partyId ?? scope.customerId, issueDate: '2026-12-10',
      items: [{ itemId: scope.productId, description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 10000 }],
      installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 10000, method: 'pix' }], ownerId: actor, origin: options.origin ?? 'manual',
    }, actor));
  }

  function setup(scope: Company) {
    const backend = postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>;
    const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(postgresFiscalOriginSources(database)), manualFiscalOriginReader());
    const clock = { now: () => new Date() };
    // Estabelecimento real (na transação da emissão); regras de operação SINTETICAS (a C2 tem a integração dela).
    const drafts = { ...postgresOriginDraftDependencies(database, clock),
      operationRules: async () => [operationFor({ name: 'Venda SINTETICO' }), operationFor({ id: '0c5a0000-0000-4000-8000-00000000b002', documentType: 'nfce' })] };
    const composer = fakeComposer();
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const issuance = new FiscalIssuanceService({
      backend, origins, composer: withOriginDrafts(composer, drafts), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider),
      quota: fakeQuota(), clock: emissionClock,
    });
    const service = new OriginFiscalService({
      backend, origins, drafts, preview: { preview: async () => { throw new Error('prévia da C5 fora deste teste'); } }, issuance, clock,
      links: new PostgresFiscalOriginLinkRepository() as unknown as FiscalOriginLinkRepository<unknown>,
    });
    const ctx = (actorId = actor): FiscalActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly: false,
      audit: async () => undefined });
    return { service, ctx, composer, provider };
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

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-H1', 'active')", [tenantId, `tenant-f4h1-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11444777000161');
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const tables = ['fiscal_auto_issue_pendings', 'fiscal_sale_note_marks', 'fiscal_document_origins', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'sales_documents',
        'sales_document_items', 'sales_document_installments', 'sales_document_events', ...POS_SALE_TABLES];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM fiscal_auto_issue_pendings WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_sale_note_marks WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_document_origins WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_document_installments WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_document_items WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM sales_documents WHERE tenant_id = $1', [tenantId]);
      for (const table of POS_SALE_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['catalog_items', 'party_addresses', 'parties', 'company_establishments', 'companies']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('venda confirmada → nota viva ligada à venda e às parcelas; B não emite nem lê a venda da A', async () => {
    const env = setup(companyA);
    const created = await sale(companyA);
    const issued = await env.service.issue(env.ctx(), { kind: 'venda', id: created.id }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-integracao-${randomUUID()}` });
    expect(issued.document).toMatchObject({ status: 'autorizada', type: 'nfe', origin: { kind: 'venda', id: created.id }, originOwnerId: actor,
      establishmentId: companyA.establishmentId });
    const links = await asApp(companyA, () => app.query('SELECT origin_kind, sales_document_id::text AS sale, installments, total_cents::text AS total FROM fiscal_document_origins WHERE fiscal_document_id = $1', [issued.document.id]));
    expect(links.rows).toEqual([{ origin_kind: 'venda', sale: created.id, installments: [{ number: 1, dueDate: '2027-01-10', amountCents: 10000 }], total: '10000' }]);
    const view = await postgresSaleFiscalView(database).documentsForSale(companyA, created.id);
    expect(view).toEqual([expect.objectContaining({ id: issued.document.id, status: 'autorizada', live: true })]);

    const fromB = setup(companyB);
    expect(await failure(fromB.service.issue(fromB.ctx(), { kind: 'venda', id: created.id }, { type: 'nfe', previewHash: fromB.composer.previewHash(),
      idempotencyKey: `chave-h1-integracao-${randomUUID()}` }))).toMatchObject({ code: 'FISCAL_ORIGIN_NOT_FOUND', statusCode: 404 });
    expect((await asApp(companyB, () => app.query('SELECT count(*)::int AS n FROM fiscal_document_origins'))).rows[0]).toEqual({ n: 0 });
    expect(await postgresSaleFiscalView(database).documentsForSale(companyB, created.id)).toEqual([]);
  });

  it('duas emissões concorrentes da mesma venda → uma nota', async () => {
    const env = setup(companyA);
    const created = await sale(companyA);
    const attempts = await Promise.allSettled([1, 2, 3].map(() => env.service.issue(env.ctx(), { kind: 'venda', id: created.id },
      { type: 'nfe', previewHash: env.composer.previewHash(), idempotencyKey: `chave-h1-concorrente-${randomUUID()}` })));
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.filter((attempt): attempt is PromiseRejectedResult => attempt.status === 'rejected');
    const reasons = rejected.map((attempt) => attempt.reason as { code?: string; message?: string });
    expect(reasons.map((reason) => reason.code), JSON.stringify(reasons.map((reason) => reason.message))).toEqual(['FISCAL_DOCUMENT_ALREADY_ISSUED', 'FISCAL_DOCUMENT_ALREADY_ISSUED']);
    const count = await admin.query("SELECT count(*)::int AS n FROM fiscal_documents WHERE origin_kind = 'venda' AND origin_id = $1", [created.id]);
    expect(count.rows[0]).toEqual({ n: 1 });
    expect(env.provider.issued).toHaveLength(1);
  });

  describe('PEND-226: marcar a venda e emitir a nota entram em fila', () => {
    const marks = () => new SaleNoteMarkService(postgresSaleNoteMarks(database), { now: () => new Date('2026-12-26T15:00:00.000Z') });
    const owner = (scope: Company) => ({ scope, actorId: actor, businessUnitIds: null, audit: async () => undefined });
    const outside = (saleId: string) => ({ source: 'vendas' as const, saleId, kind: 'outro_sistema' as const, reason: 'Nota do sistema antigo SINTETICO' });
    const emit = (env: ReturnType<typeof setup>, saleId: string, ctx = env.ctx()) => env.service.issue(ctx, { kind: 'venda', id: saleId }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-p226-${randomUUID()}` });
    const notesOf = async (saleId: string) => (await admin.query("SELECT count(*)::int AS n FROM fiscal_documents WHERE origin_kind = 'venda' AND origin_id = $1", [saleId])).rows[0].n as number;

    /** Quantas transações estão paradas na trava desta venda (`lockSaleNote`). A chave de 64 bits aparece em `pg_locks` em duas metades. */
    const waitingForSale = async (scope: Company, saleId: string) => (await admin.query(`SELECT count(*)::int AS n FROM pg_locks AS l
      WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND NOT l.granted AND l.database = (SELECT d.oid FROM pg_database AS d WHERE d.datname = current_database())
        AND (l.classid::bigint << 32 | l.objid::bigint) = hashtextextended($1, 0)`, [`dz23:fiscal_sale_note:${scope.tenantId}:${scope.companyId}:${saleId}`])).rows[0].n as number;

    it('marcada não emite; desfeita, a pessoa emite e a automática não; a nota que já saiu aparece para quem marca', async () => {
      const env = setup(companyA);
      const { id } = await sale(companyA);
      const mark = await marks().mark(owner(companyA), outside(id));
      expect(mark.notesHere).toEqual([]);
      expect(await failure(emit(env, id))).toMatchObject({ code: 'FISCAL_SALE_MARKED', statusCode: 409 });
      await marks().undo(owner(companyA), mark.id, 'Marquei a venda errada');
      expect(await failure(emit(env, id, { ...env.ctx(), actorKind: 'sistema' }))).toMatchObject({ code: 'FISCAL_SALE_MARK_UNDONE' });
      expect([env.provider.issued.length, await notesOf(id)]).toEqual([0, 0]);
      const issued = await emit(env, id);
      expect((await marks().mark(owner(companyA), outside(id))).notesHere).toEqual([expect.objectContaining({ id: issued.document.id, type: 'nfe', status: 'autorizada' })]);
      // A marcação da outra empresa não alcança esta venda.
      expect(await failure(marks().mark(owner(companyB), outside(id)))).toMatchObject({ statusCode: 404 });
    });

    it('a venda do caixa é a mesma nos dois lados', async () => {
      const env = setup(companyA);
      const posSaleId = randomUUID();
      await insertPosSale(admin, companyA, posSaleId, 10_000);
      await sale(companyA, { id: posMirrorSaleId(companyA, posSaleId), origin: 'pdv', partyId: posConsumerPartyId(companyA) });
      const mark = await marks().mark(owner(companyA), { ...outside(posSaleId), source: 'caixa' });
      const pdv = () => env.service.issue(env.ctx(), { kind: 'pdv', id: posSaleId }, { type: 'nfce', previewHash: env.composer.previewHash(), idempotencyKey: `chave-p226-${randomUUID()}` });
      expect(await failure(pdv())).toMatchObject({ code: 'FISCAL_SALE_MARKED' });
      await marks().undo(owner(companyA), mark.id, 'A nota sai por aqui');
      const issued = await pdv();
      expect((await marks().mark(owner(companyA), { ...outside(posSaleId), source: 'caixa' })).notesHere.map((note) => note.id)).toEqual([issued.document.id]);
    });

    it('a marca que ainda está sendo gravada segura a emissão até terminar', async () => {
      const env = setup(companyA);
      const { id } = await sale(companyA);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let inserted!: () => void;
      const ready = new Promise<void>((resolve) => { inserted = resolve; });
      const marking = marks().mark({ ...owner(companyA), audit: async () => { inserted(); await held; } }, outside(id));
      await ready;
      let finished = false;
      const emission = failure(emit(env, id)).finally(() => { finished = true; });
      // A prova vem do Postgres, não do relógio: a emissão está parada na trava desta venda, ou termina sem ter esperado.
      let waiting = 0;
      try {
        while (waiting === 0 && !finished) waiting = await waitingForSale(companyA, id);
      } finally {
        release();
      }
      expect(waiting).toBe(1);
      await marking;
      expect(await emission).toMatchObject({ code: 'FISCAL_SALE_MARKED' });
      expect([env.provider.issued.length, await notesOf(id)]).toEqual([0, 0]);
    });

    it('marca e pagamento ao mesmo tempo, em 20 vendas: ou a nota não sai, ou quem marcou recebe a nota que saiu', async () => {
      for (let round = 0; round < 20; round += 1) {
        const env = setup(companyA);
        const { id } = await sale(companyA);
        const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
        const [marked, emitted] = await Promise.all([
          wait((round % 5) * 8).then(() => marks().mark(owner(companyA), outside(id))),
          emit(env, id).then((result) => ({ id: result.document.id as string | null, code: null as string | null }), (error: { code?: string }) => ({ id: null, code: error.code ?? 'sem código' })),
        ]);
        if (emitted.id === null) expect(emitted.code).toBe('FISCAL_SALE_MARKED');
        expect(marked.notesHere.map((note) => note.id)).toEqual(emitted.id === null ? [] : [emitted.id]);
        expect([env.provider.issued.length, await notesOf(id)]).toEqual(emitted.id === null ? [0, 0] : [1, 1]);
      }
    });
  });

  describe('PEND-393: a venda marcada não guarda aviso aberto de nota não emitida', () => {
    const marks = () => new SaleNoteMarkService(postgresSaleNoteMarks(database), { now: () => new Date('2026-12-26T15:00:00.000Z') });
    const owner = (scope: Company) => ({ scope, actorId: actor, businessUnitIds: null, audit: async (_event: { after?: Record<string, unknown> }) => undefined as void });
    const outside = (saleId: string) => ({ source: 'vendas' as const, saleId, kind: 'outro_sistema' as const, reason: 'Nota do sistema antigo SINTETICO' });
    const auto = () => postgresAutoIssueBackend(database);
    const pending = (saleId: string, kind: 'nao_emitida' | 'estorno_avaliar' = 'nao_emitida') => ({
      id: randomUUID(), establishmentId: null, eventId: randomUUID(), eventSeq: '1', dedupeKey: 'produto', kind, reasonCode: 'TESTE_SINTETICO', message: 'Nota não emitida automaticamente: motivo SINTETICO.',
      originKind: 'venda' as const, originId: saleId, salesDocumentId: saleId, fiscalDocumentId: null, standingApprovalId: null, createdBy: 'teste:f4-h1',
    });
    const warn = (scope: Company, row: ReturnType<typeof pending>, before: () => Promise<void> = async () => undefined) =>
      auto().transaction(scope, async (tx) => { const saved = await auto().repository.insertPending(tx, scope, row); await before(); return saved; });
    const warningsOf = async (saleId: string) => (await admin.query('SELECT kind, status, resolution, resolved_by FROM fiscal_auto_issue_pendings WHERE sales_document_id = $1 ORDER BY kind', [saleId])).rows;
    const waiting = async (scope: Company, saleId: string) => (await admin.query(`SELECT count(*)::int AS n FROM pg_locks AS l
      WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND NOT l.granted AND l.database = (SELECT d.oid FROM pg_database AS d WHERE d.datname = current_database())
        AND (l.classid::bigint << 32 | l.objid::bigint) = hashtextextended($1, 0)`, [`dz23:fiscal_sale_note:${scope.tenantId}:${scope.companyId}:${saleId}`])).rows[0].n as number;
    /** Segura a primeira transação aberta até o Postgres mostrar a segunda parada na trava da venda (ou ela terminar sem esperar). */
    async function queued<A, B>(saleId: string, first: (hold: () => Promise<void>) => Promise<A>, second: () => Promise<B>) {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let arrived!: () => void;
      const ready = new Promise<void>((resolve) => { arrived = resolve; });
      const one = first(async () => { arrived(); await held; });
      await Promise.race([ready, one]);
      let finished = false;
      const two = second().finally(() => { finished = true; });
      let waited = 0;
      try {
        while (waited === 0 && !finished) waited = await waiting(companyA, saleId);
      } finally {
        release();
      }
      const results = [await one, await two] as const;
      expect(waited).toBe(1);
      return results;
    }

    it('marcar fecha o aviso aberto, com quem marcou e o motivo; o de estorno fica; desfeita, aviso novo volta a entrar', async () => {
      const { id } = await sale(companyA);
      const other = await sale(companyA);
      expect([await warn(companyA, pending(id)), await warn(companyA, pending(id, 'estorno_avaliar')), await warn(companyA, pending(other.id))]).toEqual([true, true, true]);
      const trail: Array<Record<string, unknown> | undefined> = [];
      const mark = await marks().mark({ ...owner(companyA), audit: async (event) => { trail.push(event.after); } }, outside(id));
      expect(await warningsOf(id)).toEqual([{ kind: 'estorno_avaliar', status: 'aberta', resolution: null, resolved_by: null },
        { kind: 'nao_emitida', status: 'resolvida', resolution: 'Venda marcada: nota emitida por outro sistema.', resolved_by: actor }]);
      expect(await warningsOf(other.id)).toEqual([expect.objectContaining({ status: 'aberta' })]);
      expect(trail).toEqual([expect.objectContaining({ closedPendings: [expect.any(String)] })]);
      expect([await warn(companyA, pending(id)), await warn(companyA, pending(id, 'estorno_avaliar'))]).toEqual([false, true]);
      await marks().undo(owner(companyA), mark.id, 'Marquei a venda errada');
      expect(await warn(companyA, pending(id))).toBe(true);
    });

    it('a marca sendo gravada segura o aviso, que depois não entra', async () => {
      const { id } = await sale(companyA);
      const [, saved] = await queued(id, (hold) => marks().mark({ ...owner(companyA), audit: hold }, outside(id)), () => warn(companyA, pending(id)));
      expect(saved).toBe(false);
      expect(await warningsOf(id)).toEqual([]);
    });

    it('o aviso sendo gravado segura a marca, que depois fecha esse aviso', async () => {
      const { id } = await sale(companyA);
      const [saved] = await queued(id, (hold) => warn(companyA, pending(id), hold), () => marks().mark(owner(companyA), outside(id)));
      expect(saved).toBe(true);
      expect(await warningsOf(id)).toEqual([expect.objectContaining({ status: 'resolvida', resolved_by: actor })]);
    });
  });

  it('guarda do banco: nota viva trava cancelar e trocar a regra da venda (também o espelho do PDV, pelo vínculo); sem nota, a regra muda', async () => {
    const env = setup(companyA);
    const free = await sale(companyA);
    const rule = '0c5a0000-0000-4000-8000-00000000b001';
    await asApp(companyA, () => app.query('UPDATE sales_documents SET fiscal_operation_rule_id = $1 WHERE id = $2', [rule, free.id]));

    const locked = await sale(companyA);
    await env.service.issue(env.ctx(), { kind: 'venda', id: locked.id }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-trava-${randomUUID()}` });
    for (const statement of ["UPDATE sales_documents SET status = 'cancelada' WHERE id = $1", `UPDATE sales_documents SET fiscal_operation_rule_id = '${rule}' WHERE id = $1`]) {
      const refused = await asApp(companyA, () => pgFailure(app.query(statement, [locked.id])));
      expect(refused?.message).toBe('SALE_LOCKED_BY_FISCAL_DOCUMENT');
    }
    // Observações continuam livres.
    await asApp(companyA, () => app.query("UPDATE sales_documents SET notes = 'entregar SINTETICO' WHERE id = $1", [locked.id]));

    const posSaleId = randomUUID();
    await insertPosSale(admin, companyA, posSaleId, 10_000);
    const mirror = await sale(companyA, { id: posMirrorSaleId(companyA, posSaleId), origin: 'pdv', partyId: posConsumerPartyId(companyA) });
    const nfce = await env.service.issue(env.ctx(), { kind: 'pdv', id: posSaleId }, { type: 'nfce', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-pdv-${randomUUID()}` });
    expect(nfce.document).toMatchObject({ type: 'nfce', recipientPartyId: null });
    const mirrorRefused = await asApp(companyA, () => pgFailure(app.query("UPDATE sales_documents SET status = 'cancelada' WHERE id = $1", [mirror.id])));
    expect(mirrorRefused?.message).toBe('SALE_LOCKED_BY_FISCAL_DOCUMENT');
  });

  it('vínculo só-inserção: UPDATE e DELETE recusados; app sem privilégio de DELETE', async () => {
    const env = setup(companyA);
    const created = await sale(companyA);
    const issued = await env.service.issue(env.ctx(), { kind: 'venda', id: created.id }, { type: 'nfe', previewHash: env.composer.previewHash(),
      idempotencyKey: `chave-h1-vinculo-${randomUUID()}` });
    const update = await pgFailure(admin.query('UPDATE fiscal_document_origins SET total_cents = 1 WHERE fiscal_document_id = $1', [issued.document.id]));
    expect(update).not.toBeNull();
    const del = await asApp(companyA, () => pgFailure(app.query('DELETE FROM fiscal_document_origins WHERE fiscal_document_id = $1', [issued.document.id])));
    expect(del?.code).toBe('42501');
    const privileges = await admin.query("SELECT has_table_privilege('dz23_app', 'public.fiscal_document_origins', 'DELETE') AS del, has_table_privilege('dz23_app', 'public.fiscal_document_origins', 'UPDATE') AS upd");
    expect(privileges.rows[0]).toEqual({ del: false, upd: false });
  });
});
