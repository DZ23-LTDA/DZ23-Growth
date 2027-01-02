import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import {
  SINTETICO_CANCEL_AT,
  cancelRejected,
  cancelRegistered,
  cancelWithoutProtocol,
  cancelledConsult,
  eventProtocol,
} from './helpers/fiscal-cancellation-fakes.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, syntheticOriginKind } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-E1 no Postgres real (banco descartável dz23_f4_e1, todas as migrações da pasta; a E1 não tem migração — usa as
 * colunas cancel_idempotency_key_hash, cancel_request_hash e cancelled_at que já existem em fiscal_documents e o gatilho
 * da 000550, que confere a transição e a prova do modelo):
 *   - 2xx sem protocolo do evento → cancelamento_pendente, cancelled_at NULL; a reconsulta com a prova → cancelada com o
 *     instante do registro, evento `cancelamento` com o protocolo e a chamada `cancel` em fiscal_audit_events;
 *   - idempotência pelo banco (mesma chave = mesma nota; chave em outra nota = 409) e RLS (empresa B não cancela a da A);
 *   - recusa da autoridade volta a autorizada (gatilho aceita cancelamento_pendente → autorizada) e "não saiu" limpa o pedido.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const JUST = 'Pedido SINTETICO cancelado a pedido do cliente';
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-E1: cancelamento no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-E1', 'active')",
      [companyId, tenantId, `company-f4e1-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-e1') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  function setup(scope: Scope) {
    let now = new Date();
    const clock = { now: () => new Date(now.getTime()) };
    const provider = new FakeFiscalProvider();
    provider.cancelScript = (_reference, type) => cancelRegistered(type);
    const composer = fakeComposer();
    const backend = postgresFiscalIssuanceBackend(database);
    const providers = fakeResolver(provider);
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend, origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers, quota: fakeQuota(), clock,
    });
    const service = new FiscalCancellationService({ backend, providers, clock });
    const actor = (actorId = 'dono-1'): FiscalActorContext => ({
      tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined,
    });
    let seq = 0;
    const issue = async (type: 'nfe' | 'cte' = 'nfe') => {
      provider.issueScript = (_reference, kind) => authorizedOutcome(kind, 1, { authorizedAt: new Date(now.getTime()).toISOString() });
      const { document } = await issuance.issue(actor(), {
        origin: { kind: syntheticOriginKind(type), id: randomUUID() }, type, establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
        idempotencyKey: `chave-e1-integracao-${randomUUID()}-${++seq}`,
      });
      return document;
    };
    const cancel = async (documentId: string, key = `chave-e1-cancelamento-${randomUUID()}`, justification = JUST, who = actor()) => {
      const preview = await service.preview(who, documentId);
      return service.cancel(who, documentId, { justification, previewHash: preview.previewHash, idempotencyKey: key });
    };
    const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
    return { provider, issuance, service, actor, issue, cancel, advance };
  }

  const row = async (id: string) => (await admin.query(
    `SELECT canonical_status, cancelled_at, cancel_idempotency_key_hash, cancel_request_hash, protocol FROM fiscal_documents WHERE id = $1`, [id])).rows[0];
  const cancelEvents = async (id: string) => (await admin.query(
    "SELECT result, protocol, sequence, status_before, status_after FROM fiscal_document_events WHERE document_id = $1 AND kind = 'cancelamento' ORDER BY sequence", [id])).rows;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-E1', 'active')", [tenantId, `tenant-f4e1-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) {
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

  it('2xx sem protocolo → cancelamento_pendente sem cancelled_at; a reconsulta com a prova grava cancelada', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    env.provider.cancelScript = () => cancelWithoutProtocol();
    const pending = await env.cancel(document.id);
    expect(pending.status).toBe('cancelamento_pendente');
    const stored = await row(document.id);
    expect(stored).toMatchObject({ canonical_status: 'cancelamento_pendente', cancelled_at: null, protocol: document.protocol });
    expect(stored.cancel_idempotency_key_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(stored.cancel_request_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(await cancelEvents(document.id)).toEqual([]);

    env.provider.consultScript = (_reference, type) => cancelledConsult(type, 1);
    const done = await env.issuance.refresh(env.actor('contador-1'), document.id);
    expect(done).toMatchObject({ status: 'cancelada', cancelledAt: SINTETICO_CANCEL_AT });
    const final = await row(document.id);
    expect(final.canonical_status).toBe('cancelada');
    expect(new Date(final.cancelled_at).toISOString()).toBe(SINTETICO_CANCEL_AT);
    expect(await cancelEvents(document.id)).toEqual([
      { result: 'sucesso', protocol: eventProtocol('nfe'), sequence: 1, status_before: 'cancelamento_pendente', status_after: 'cancelada' },
    ]);
    const calls = await admin.query("SELECT operation, outcome FROM fiscal_audit_events WHERE document_id = $1 ORDER BY occurred_at, operation", [document.id]);
    expect(calls.rows.map((item) => item.operation)).toEqual(expect.arrayContaining(['issue', 'cancel', 'consult']));
  });

  it('protocolo na resposta: cancelada na hora; mesma chave devolve o mesmo; chave em outra nota → 409', async () => {
    const env = setup(companyA);
    const document = await env.issue('cte');
    const key = `chave-e1-repetida-${randomUUID()}`;
    const first = await env.cancel(document.id, key);
    expect(first).toMatchObject({ status: 'cancelada', cancelledAt: SINTETICO_CANCEL_AT });
    const second = await env.cancel(document.id, key);
    expect(second).toEqual(first);
    expect(env.provider.cancelled).toHaveLength(1);
    const other = await env.issue('cte');
    const reused = await env.cancel(other.id, key).then(() => null, (error: { code?: string }) => error.code);
    expect(reused).toBe('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
    const conflict = await env.cancel(document.id, `chave-e1-outra-${randomUUID()}`, `${JUST} (outro motivo)`).then(() => null, (error: { code?: string }) => error.code);
    expect(conflict).toBe('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
  });

  it('empresa B não vê nem cancela a nota da A', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    const fromB = setup(companyB);
    const error = await fromB.service.preview(fromB.actor(), document.id).then(() => null, (failure: { code?: string }) => failure.code);
    expect(error).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect((await row(document.id)).canonical_status).toBe('autorizada');
  });

  it('recusa da autoridade volta a autorizada (com o evento rejeitado); "não saiu" limpa o pedido', async () => {
    const env = setup(companyA);
    const document = await env.issue();
    env.provider.cancelScript = () => cancelRejected();
    const rejected = await env.cancel(document.id).then(() => null, (error: { code?: string }) => error.code);
    expect(rejected).toBe('FISCAL_CANCEL_REJECTED');
    // FIX-DS-B (B-04): a recusa também apaga o pedido (a mesma chave pede de novo ao emissor).
    expect(await row(document.id)).toMatchObject({ canonical_status: 'autorizada', cancelled_at: null, cancel_idempotency_key_hash: null, cancel_request_hash: null });
    expect((await cancelEvents(document.id)).map((event) => event.result)).toEqual(['rejeitado']);

    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const notSent = await env.cancel(document.id).then(() => null, (error: { code?: string }) => error.code);
    expect(notSent).toBe('FISCAL_CANCEL_NOT_SENT');
    expect(await row(document.id)).toMatchObject({ canonical_status: 'autorizada', cancel_idempotency_key_hash: null, cancel_request_hash: null });
  });
});
