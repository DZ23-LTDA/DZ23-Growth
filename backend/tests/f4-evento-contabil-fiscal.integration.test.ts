import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FiscalAccountingRecorder,
  PostgresAccountingEventRepository,
  accountingPayloadSha256,
  fiscalDocumentAccountingEvent,
  postgresEstablishmentTimeZones,
  withholdingRecordedAccountingEvent,
  withholdingReversedAccountingEvent,
} from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, syntheticOriginKind } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AccountingEventPayload } from '../api/src/accounting-events/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-H3 no Postgres real (banco descartável dz23_f4_h3, todas as migrações da pasta, com a 20261210001300):
 *   - a nota autorizada pela emissão grava o AccountingEvent fiscal NA MESMA transação (o CHECK aceita `fiscal`, o
 *     estabelecimento e o ambiente; total = soma das linhas; SHA-256 do texto canônico conferido pelo banco);
 *   - o cancelamento homologado grava a reversão ligada ao original; repetir o fato não grava outro;
 *   - empresa B não lê nem grava evento da A (RLS); o log continua só-inserção;
 *   - o gatilho recusa o que o contrato recusa (papel fiscal fora do fiscal, evento fiscal sem ambiente, estabelecimento
 *     em evento da F3, cancelamento que aponta evento da F3, retenção fora da competência) mesmo por SQL direto;
 *   - os tipos de retenção da H4 entram com a linha de competência e o estorno.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-H3: evento contábil dos fatos fiscais no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;
  const repository = new PostgresAccountingEventRepository();

  async function company(cnpj: string, timeZone: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-H3', 'active')",
      [companyId, tenantId, `company-f4h3-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, $4, 'teste:f4-h3') RETURNING id::text AS id`, [tenantId, companyId, cnpj, timeZone]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  function setup(scope: Scope) {
    // Relógio fixo no dia da autorização SINTETICA (`authorizedOutcome`: 2026-12-10T15:00:01Z): com o relógio real o prazo de 24 h do
  // cancelamento venceu em 11/12/2026 e o teste passou a falhar pela data, não pelo código.
  const clock = { now: () => new Date('2026-12-10T18:00:00.000Z') };
    const provider = new FakeFiscalProvider();
    provider.cancelScript = (_reference, type) => cancelRegistered(type);
    const composer = fakeComposer();
    const backend = postgresFiscalIssuanceBackend(database);
    const providers = fakeResolver(provider);
    const calculations = new PostgresTaxCalculationRepository();
    const accounting = new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones });
    const issuance = new FiscalIssuanceService({ backend, origins: fakeOrigins(), composer, calculations, providers, quota: fakeQuota(), clock, accounting });
    const cancellation = new FiscalCancellationService({ backend, providers, clock, accounting });
    const actor = (): FiscalActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false,
      audit: async () => undefined });
    const issue = async (type: 'nfe' | 'mdfe' = 'nfe') => {
      provider.issueScript = (_reference, kind) => authorizedOutcome(kind);
      const { document } = await issuance.issue(actor(), {
        origin: { kind: syntheticOriginKind(type), id: randomUUID() }, type, establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
        idempotencyKey: `chave-h3-integracao-${randomUUID()}`,
      });
      return document;
    };
    const cancel = async (documentId: string) => {
      const preview = await cancellation.preview(actor(), documentId);
      return cancellation.cancel(actor(), documentId, { justification: 'Pedido SINTETICO cancelado a pedido do cliente', previewHash: preview.previewHash,
        idempotencyKey: `chave-h3-cancelamento-${randomUUID()}` });
    };
    return { issuance, accounting, actor, issue, cancel, backend };
  }

  const eventsOf = async (scope: Scope) => (await admin.query<{
    id: string; event_type: string; source_domain: string; establishment_id: string | null; total_cents: string; sum_lines: string; reversal_of: string | null;
    payload: AccountingEventPayload; payload_sha256: string;
  }>(
    `SELECT e.id::text AS id, e.event_type, e.source_domain, e.establishment_id, e.total_cents::text AS total_cents, e.reversal_of::text AS reversal_of, e.payload,
            e.payload_sha256,
            (SELECT COALESCE(sum((line ->> 'amountCents')::bigint), 0) FROM jsonb_array_elements(e.payload -> 'lines') AS line)::text AS sum_lines
       FROM accounting_events AS e WHERE e.tenant_id = $1 AND e.company_id = $2 ORDER BY e.seq`, [scope.tenantId, scope.companyId])).rows;

  /** Insere pelo SQL direto (sem a validação do TypeScript), para provar que o gatilho do banco recusa sozinho. */
  async function rawInsert(payload: AccountingEventPayload): Promise<{ message?: string; hint?: string } | null> {
    return admin.query(
      `INSERT INTO accounting_events (id, tenant_id, company_id, establishment_id, event_type, type_version, schema_version, occurred_on, competence, timezone,
                                      source_domain, source_entity, source_entity_id, source_event_id, direction, currency, total_cents, payload, payload_sha256,
                                      reversal_of, correlation_id, causation_id, actor_id, actor_kind, created_by)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20::uuid, $21, $22, $23, $24, $23)`,
      [payload.id, payload.tenantId, payload.companyId, payload.establishmentId, payload.type, payload.typeVersion, payload.schemaVersion, payload.occurredOn,
        payload.competence, payload.timezone, payload.source.domain, payload.source.entity, payload.source.entityId, payload.source.eventId, payload.direction,
        payload.currency, payload.totalCents, JSON.stringify(payload), accountingPayloadSha256(payload), payload.reversalOf, payload.correlation.correlationId,
        payload.correlation.causationId, payload.audit.actorId, payload.audit.actorKind],
    ).then(() => null, (error: { message?: string; hint?: string }) => ({ message: error.message, hint: error.hint }));
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-H3', 'active')", [tenantId, `tenant-f4h3-${tenantId}`]);
    companyA = await company('12345678000195', 'America/Sao_Paulo');
    companyB = await company('11222333000181', 'America/Manaus');
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of ['accounting_events', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM accounting_events WHERE tenant_id = $1 AND reversal_of IS NOT NULL', [tenantId]);
      await admin.query('DELETE FROM accounting_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      for (const table of ['accounting_events', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) {
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await admin.end();
  });

  describe('emissão e cancelamento', () => {
    it('o CHECK aceita fiscal; total = soma das linhas; estabelecimento, fuso e SHA-256 conferidos; MDF-e não grava', async () => {
      const env = setup(companyA);
      const document = await env.issue('nfe');
      expect(document.status).toBe('autorizada');
      await env.issue('mdfe');
      const events = await eventsOf(companyA);
      expect(events).toHaveLength(1);
      const [event] = events;
      expect(event).toMatchObject({ event_type: 'fiscal.document.authorized', source_domain: 'fiscal', establishment_id: companyA.establishmentId, reversal_of: null });
      expect(event!.total_cents).toBe(event!.sum_lines);
      expect(event!.payload.refs).toMatchObject({ fiscalDocumentId: document.id, fiscalEnvironment: 'simulacao', fiscalModel: 'nfe' });
      expect(event!.payload.timezone).toBe('America/Sao_Paulo');
      expect(event!.payload.lines.map((line) => [line.role, line.taxKind ?? null, line.amountCents])).toEqual([['valor_documento', null, 10_000], ['tributo_destacado', 'icms', 1_800]]);
      expect(event!.payload_sha256).toBe(accountingPayloadSha256(event!.payload));
    });

    it('cancelada gera reversão ligada ao original; repetir o fato não cria outro evento', async () => {
      const env = setup(companyA);
      const document = await env.issue('nfe');
      await env.cancel(document.id);
      const row = await env.backend.transaction(companyA, (tx) => env.backend.repository.findById(tx, companyA, document.id));
      // Aviso repetido: o mesmo fato bate no único (ON CONFLICT) e confere que é o mesmo.
      await database.withTenantScope(companyA, async (tx) => {
        await expect(env.accounting.onDocumentAuthorized(tx, companyA, row!, { actorId: 'sistema:aviso', actorKind: 'sistema' })).resolves.toMatchObject({ recorded: false });
        await expect(env.accounting.onDocumentCancelled(tx, companyA, row!, { actorId: 'sistema:aviso', actorKind: 'sistema' })).resolves.toMatchObject({ recorded: false });
      });
      const events = (await eventsOf(companyA)).filter((event) => event.payload.refs.fiscalDocumentId === document.id);
      expect(events.map((event) => event.event_type)).toEqual(['fiscal.document.authorized', 'fiscal.document.cancelled']);
      expect(events[1]!.reversal_of).toBe(events[0]!.id);
      expect(Number(events[1]!.total_cents)).toBe(-Number(events[0]!.total_cents));
    });

    it('fuso do estabelecimento (Manaus) no evento da empresa B', async () => {
      const env = setup(companyB);
      await env.issue('nfe');
      const events = await eventsOf(companyB);
      expect(events.map((event) => event.payload.timezone)).toEqual(['America/Manaus']);
    });
  });

  describe('isolamento e imutabilidade', () => {
    it('empresa B não lê nem grava evento da A (RLS); UPDATE e DELETE recusados', async () => {
      const [eventA] = await eventsOf(companyA);
      const seenByB = await database.withTenantScope(companyB, (tx) => repository.list(tx, companyB, { limit: 500 }));
      expect(seenByB.items.map((event) => event.id)).not.toContain(eventA!.id);
      expect(seenByB.items.every((event) => event.companyId === companyB.companyId)).toBe(true);
      const forA = fiscalDocumentAccountingEvent(companyA, {
        document: { id: randomUUID(), establishmentId: companyA.establishmentId, environment: 'producao', type: 'nfe', purpose: 'normal', origin: { kind: 'manual', id: randomUUID() },
          accessKey: null, factDate: '2026-12-10', calculationId: randomUUID(), totals: { documentCents: 100 }, referencedDocumentId: null },
        taxLines: [], timeZone: 'America/Sao_Paulo', actor: { actorId: 'intruso', actorKind: 'pessoa' },
      })!;
      const intrusion = await database.withTenantScope(companyB, (tx) => repository.record(tx, forA))
        .then(() => null, (error: Error & { cause?: { message?: string } }) => error.cause?.message ?? error.message);
      expect(intrusion).toMatch(/row-level security/u);
      expect((await eventsOf(companyA)).some((event) => event.id === forA.id)).toBe(false);
      const update = await admin.query("UPDATE accounting_events SET total_cents = 1 WHERE id = $1", [eventA!.id]).then(() => null, (error: Error) => error.message);
      const remove = await admin.query('DELETE FROM accounting_events WHERE id = $1', [eventA!.id]).then(() => null, (error: Error) => error.message);
      expect(update).not.toBeNull();
      expect(remove).not.toBeNull();
    });
  });

  describe('gatilho do banco (SQL direto, sem o TypeScript)', () => {
    const base = () => fiscalDocumentAccountingEvent(companyA, {
      document: { id: randomUUID(), establishmentId: companyA.establishmentId, environment: 'producao', type: 'nfe', purpose: 'normal', origin: { kind: 'manual', id: randomUUID() },
        accessKey: null, factDate: '2026-12-10', calculationId: randomUUID(), totals: { documentCents: 1_000 }, referencedDocumentId: null },
      taxLines: [{ taxKind: 'icms', amountCents: 180, informative: false, withheld: false }], timeZone: 'America/Sao_Paulo', actor: { actorId: 'teste', actorKind: 'pessoa' },
    })!;

    it('aceita o evento fiscal íntegro e recusa: sem ambiente, papel da F3 no fiscal, tributo sem tipo, estabelecimento em evento da F3', async () => {
      expect(await rawInsert(base())).toBeNull();
      const { fiscalEnvironment: _env, ...refs } = base().refs;
      const event = base();
      const noEnvironment = { ...event, refs };
      expect(await rawInsert(noEnvironment)).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_FISCAL' });
      const f3Role = base();
      expect(await rawInsert({ ...f3Role, lines: [{ ...f3Role.lines[0]!, role: 'principal' }, f3Role.lines[1]!] })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_FISCAL' });
      const untyped = base();
      const { taxKind: _kind, ...line } = untyped.lines[1]!;
      expect(await rawInsert({ ...untyped, lines: [untyped.lines[0]!, line] })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_FISCAL' });
      const withEstablishment = base();
      const settlementId = randomUUID();
      const financeWithEstablishment = { ...withEstablishment, type: 'finance.settlement.created' as const, source: { domain: 'finance' as const, entity: 'fin_settlements', entityId: settlementId, eventId: settlementId } };
      expect(await rawInsert(financeWithEstablishment)).not.toBeNull();
    });

    it('cancelamento só estorna autorização/devolução fiscal; retenção só em competência; estorno da retenção aponta o recorded', async () => {
      const original = base();
      expect(await rawInsert(original)).toBeNull();
      const withholding = withholdingRecordedAccountingEvent(companyA, {
        settlementId: randomUUID(), fiscalDocumentId: randomUUID(), financeDocumentId: randomUUID(), installmentId: randomUUID(), taxKind: 'iss', direction: 'receber',
        occurredOn: '2026-12-10', fiscalEnvironment: 'producao', ledgerEntries: [{ id: randomUUID(), basis: 'competencia', amountCents: -5_000, categoryId: null, costCenterId: null }],
        actor: { actorId: 'teste', actorKind: 'pessoa' },
      });
      expect(await rawInsert(withholding)).toBeNull();
      // Cancelamento fiscal apontando a retenção (outro tipo) → recusado pelo banco.
      const wrongTarget = { ...original, id: randomUUID(), type: 'fiscal.document.cancelled' as const, reversalOf: withholding.id,
        source: { ...original.source, eventId: `${original.source.entityId}:cancelamento` } };
      expect(await rawInsert(wrongTarget)).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE' });
      // Retenção fora da competência.
      const cash = { ...withholding, id: randomUUID(), source: { ...withholding.source, eventId: randomUUID() },
        lines: [{ ...withholding.lines[0]!, basis: 'caixa' as const }] };
      expect(await rawInsert(cash)).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_FISCAL' });
      const reversal = withholdingReversedAccountingEvent(companyA, {
        original: withholding, reversalSettlementId: randomUUID(), occurredOn: '2026-12-20', actor: { actorId: 'teste', actorKind: 'pessoa' },
        ledgerEntries: withholding.lines.map((item) => ({ id: randomUUID(), basis: 'competencia' as const, amountCents: -item.amountCents, categoryId: null, costCenterId: null })),
      });
      expect(await rawInsert(reversal)).toBeNull();
      expect((await eventsOf(companyA)).find((event) => event.id === reversal.id)?.reversal_of).toBe(withholding.id);
    });
  });
});
