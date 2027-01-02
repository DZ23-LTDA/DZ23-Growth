import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { postgresFiscalRecheckRequests } from '../api/src/fiscal/providers/webhook-recheck.postgres.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, outcome } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-D5 no Postgres real (banco descartável dz23_f4_d5, todas as migrações da pasta até a 20261210000560):
 *   - o roteador da D5 entra na emissão v2 da D4 por injeção (provedor falso SINTETICO no lugar do open_notas_br);
 *   - o aviso do provedor só adianta `next_check_at` da nota pendente (papel dz23_app, RLS da empresa do token): estado,
 *     prova e resposta do provedor não mudam; repetido não grava; nota final e nota de outra empresa ficam como estão;
 *   - o worker da D4 encontra a nota na próxima rodada.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-D5: roteador na emissão v2 e aviso que só agenda reconsulta (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-D5', 'active')",
      [companyId, tenantId, `company-f4d5-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-d5') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  function setup(scope: Scope) {
    const provider = new FakeFiscalProvider();
    const composer = fakeComposer();
    // Roteador da D5 com as fontes em memória (o provedor SINTETICO no papel do open_notas_br, em simulação).
    const router = createFiscalProviderRouter({
      providers: { get: (id) => (id === 'open_notas_br' ? provider : null), isSimulator: () => true },
      connections: { credential: async (_scope, id) => (id === 'open_notas_br' ? { apiKey: 'chave-SINTETICA-d5' } : null) },
      establishments: { find: async (s, id) => (s.companyId === scope.companyId && id === scope.establishmentId ? { id, cnpj: '12345678000195', active: true } : null) },
      profiles: { current: async () => null },
    });
    const service = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: router, quota: fakeQuota(), clock: { now: () => new Date() },
    });
    const actor: FiscalActorContext = { tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'financeiro-d5', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const issue = (originId: string) => service.issue(actor, {
      origin: { kind: 'manual', id: originId }, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
      idempotencyKey: `chave-d5-integracao-${randomUUID()}`,
    });
    return { provider, service, issue };
  }

  const row = async (id: string) => (await admin.query<{
    canonical_status: string; protocol: string | null; provider_response: unknown; next_check_at: Date | null; row_version: number; check_count: number;
  }>('SELECT canonical_status, protocol, provider_response, next_check_at, row_version, check_count FROM fiscal_documents WHERE id = $1', [id])).rows[0]!;

  // Relógio do PRÓPRIO banco. `next_check_at` é gravado com `pg_catalog.now()`, que vem do relógio do contêiner, e o
  // contêiner anda de 0,2 a 1,7 ms à frente do Node (FIX-O18A). Por isso o teste compara banco com banco, nunca com
  // `Date.now()`. `clock_timestamp()` é lido numa consulta própria, sempre depois ou antes da gravação que se mede.
  const databaseNow = async (): Promise<number> =>
    (await admin.query<{ at: Date }>('SELECT pg_catalog.clock_timestamp() AS at')).rows[0]!.at.getTime();

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-D5', 'active')", [tenantId, `tenant-f4d5-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
  });

  afterAll(async () => {
    try {
      await admin.query('BEGIN');
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ['fiscal_document_events', 'fiscal_audit_events', 'fiscal_documents', 'fiscal_tax_calculations']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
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

  it('a D4 emite pelo roteador da D5 (open_notas_br padrão, simulação, contexto com o CNPJ do estabelecimento)', async () => {
    const { issue, provider } = setup(companyA);
    const result = await issue(randomUUID());
    expect(result.document).toMatchObject({ providerId: 'open_notas_br', environment: 'simulacao', status: 'autorizada' });
    expect(provider.issued).toHaveLength(1);
  });

  it('aviso válido só agenda reconsulta: next_check_at = agora, estado e prova intactos; repetido não grava', async () => {
    const { issue, provider, service } = setup(companyA);
    provider.issueScript = () => outcome('processando');
    const { document } = await issue(randomUUID());
    expect(document.status).toBe('processando');
    const before = await row(document.id);
    expect(before.next_check_at!.getTime()).toBeGreaterThan(await databaseNow());

    const rechecks = postgresFiscalRecheckRequests(database);
    const beforeRequest = await databaseNow();
    expect(await rechecks.request(companyA, { providerId: 'open_notas_br', reference: document.reference })).toBe('agendada');
    const afterRequest = await databaseNow();
    const after = await row(document.id);
    expect(after.canonical_status).toBe('processando');
    expect(after.protocol).toBe(before.protocol);
    expect(after.provider_response).toEqual(before.provider_response);
    expect(after.check_count).toBe(before.check_count);
    expect(after.row_version).toBe(before.row_version + 1);
    // "= agora": o horário gravado cai entre a leitura do relógio do banco antes e depois do pedido (o mesmo relógio que o gravou).
    expect(after.next_check_at!.getTime()).toBeGreaterThanOrEqual(beforeRequest);
    expect(after.next_check_at!.getTime()).toBeLessThanOrEqual(afterRequest);

    expect(await rechecks.request(companyA, { providerId: 'open_notas_br', reference: document.reference })).toBe('ja_agendada');
    expect((await row(document.id)).row_version).toBe(after.row_version);

    // O worker da D4 acha a nota na próxima rodada e só então consulta o provedor.
    provider.consultScript = (_reference, type) => authorizedOutcome(type, 7);
    const report = await service.recheckDue(companyA, { audit: async () => undefined });
    expect(report.processed).toBeGreaterThanOrEqual(1);
    expect((await row(document.id)).canonical_status).toBe('autorizada');
  });

  it('outra empresa, outro provedor, referência desconhecida e nota final: nada muda', async () => {
    const { issue, provider } = setup(companyA);
    provider.issueScript = () => outcome('processando');
    const pending = (await issue(randomUUID())).document;
    provider.issueScript = (_reference, type) => authorizedOutcome(type, 9);
    const authorized = (await issue(randomUUID())).document;
    const rechecks = postgresFiscalRecheckRequests(database);
    const before = await row(pending.id);
    expect(await rechecks.request({ tenantId, companyId: companyB.companyId }, { providerId: 'open_notas_br', reference: pending.reference })).toBe('desconhecida');
    expect(await rechecks.request(companyA, { providerId: 'focus_nfe', reference: pending.reference })).toBe('desconhecida');
    expect(await rechecks.request(companyA, { providerId: 'open_notas_br', reference: 'REFERENCIASINTETICAINEXISTENTE01' })).toBe('desconhecida');
    expect(await rechecks.request(companyA, { providerId: 'open_notas_br', reference: authorized.reference })).toBe('sem_pendencia');
    expect((await row(pending.id)).row_version).toBe(before.row_version);
  });
});
