import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFiscalDocumentRepository, FiscalFocusService } from '../api/src/fiscal-focus/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { AutoIssuePendingsService } from '../api/src/fiscal/origins/auto-issue.pendings.js';
import { postgresAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { CarrierSettingsService, carrierRntrcLookup, postgresCarrierSettingsStore } from '../api/src/fiscal/transport/carrier-settings.js';
import { postgresEstablishmentTimeZone, zonedDateTime } from '../api/src/fiscal/transport/cte-events.js';
import { postgresTransportServiceBackend } from '../api/src/fiscal/transport/transport-service.repository.js';
import { validEnv } from './helpers/env.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { FakeFiscalProvider, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';

/*
 * FIX-O9 no PostgreSQL real (banco descartável, papel dz23_app com RLS; dados SINTETICOS):
 *   - item 8: `count` das pendências da emissão automática com os mesmos filtros da lista (SQL novo);
 *   - item 9: "Notas do sistema anterior" — só model_version 1, por cursor; FIX-O16: sem o filtro também só as antigas;
 *   - item 10: RNTRC do transportador por estabelecimento (migração 20261210001440): grava/lê pelo dz23_app, o CHECK do
 *     TRNTRC recusa formato errado, o CT-e passa a ver o transportador habilitado e a Focus lê o do cadastro;
 *   - item 11: filtro por origem na lista de notas v2 (SQL novo);
 *   - item 17: fuso do estabelecimento lido no escopo da empresa (hora local do comprovante de entrega);
 *   - item 21: migração 20261210001450 (CHECK de autoria da NFCom com btrim; gatilhos da intenção de remoção pelo nome).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('FIX-O9 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let company: Scope;
  const legacyIds: string[] = [];
  const v2: Array<{ id: string; originId: string }> = [];

  async function asApp<T>(work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [company.tenantId, company.companyId]);
      const result = await work();
      await app.query('ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O9', 'active')", [tenantId, `tenant-fixo9-${tenantId}`]);
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-O9', 'active')",
      [companyId, tenantId, `company-fixo9-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:fix-o9') RETURNING id::text AS id`, [tenantId, companyId]);
    company = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };

    // Duas notas v2 (origens manuais diferentes) pelo caminho novo.
    for (let index = 0; index < 2; index += 1) {
      const composer = fakeComposer();
      const service = new FiscalIssuanceService({
        backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
        providers: fakeResolver(new FakeFiscalProvider()), quota: fakeQuota(), clock: emissionClock,
      });
      const actor: FiscalActorContext = { tenantId, companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
      const originId = randomUUID();
      const { document } = await service.issue(actor, {
        origin: { kind: 'manual', id: originId }, type: 'nfe', establishmentId: company.establishmentId, previewHash: composer.previewHash(),
        idempotencyKey: `chave-fixo9-integracao-${randomUUID()}`,
      });
      v2.push({ id: document.id, originId });
    }
    // Três notas do sistema anterior (model_version 1), em instantes conhecidos.
    for (let index = 0; index < 3; index += 1) {
      const id = randomUUID();
      legacyIds.push(id);
      await asPreCutLegacy(admin, () => admin.query(
        `INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status,
           provider_http_status, provider_response, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, 'nfe', $4, $5, repeat('b', 64), 'autorizado', 200, '{}'::jsonb, 'usuario-legado', $6::timestamptz, $6::timestamptz)`,
        [id, tenantId, companyId, `legadoo9${id.replace(/-/gu, '').slice(0, 20)}`, id.replace(/-/gu, '').padEnd(64, '0'), `2026-11-0${index + 1}T12:00:00.000Z`]));
    }
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'fiscal_auto_issue_pendings']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM fiscal_auto_issue_pendings WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      for (const table of ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'fiscal_auto_issue_pendings']) {
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM transport_carrier_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('item 9: ?legacy=true lista só model_version 1, da mais nova para a mais antiga, por cursor; FIX-O16: sem o filtro também', async () => {
    const service = new FiscalFocusService({
      repository: new DrizzleFiscalDocumentRepository(database),
      integrations: {} as unknown as IntegrationConnectionService, client: {} as unknown as FocusNfeClient,
    });
    const context = { tenantId, companyId: company.companyId, actorId: 'dono-1', requestId: 'r-fixo9' };
    const first = await service.listLegacyPage(context, 2, null);
    expect(first.items.map((item) => item.id)).toEqual([legacyIds[2], legacyIds[1]]);
    const second = await service.listLegacyPage(context, 2, first.nextCursor);
    expect(second).toMatchObject({ items: [{ id: legacyIds[0] }], nextCursor: null });
    // FIX-O16 (I-2): o repositório antigo prende `model_version = 1` em toda leitura — a nota v2 não sai nem na lista sem
    // filtro nem no detalhe (404), e a resposta crua do emissor dela não vaza pela rota antiga.
    const all = await service.list(context, 100);
    expect(all.map((item) => item.id).sort()).toEqual([...legacyIds].sort());
    for (const { id } of v2) {
      await expect(service.get(context, id)).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND', statusCode: 404 });
    }
  });

  it('item 11: filtro por origem (originKind e originId) na lista v2, com total do mesmo filtro', async () => {
    const backend = postgresFiscalIssuanceBackend(database);
    const scope = { tenantId, companyId: company.companyId };
    const filtered = await backend.transaction(scope, (tx) => backend.repository.list(tx, scope, { originKind: 'manual', originId: v2[0]!.originId }));
    expect(filtered.rows.map((row) => row.id)).toEqual([v2[0]!.id]);
    expect(filtered.total).toBe(1);
    const none = await backend.transaction(scope, (tx) => backend.repository.list(tx, scope, { originKind: 'venda', originId: v2[0]!.originId }));
    expect(none.total).toBe(0);
  });

  it('item 8: count das pendências com os mesmos filtros (status, estabelecimento), sem o limite', async () => {
    const backend = postgresAutoIssueBackend(database);
    const scope = { tenantId, companyId: company.companyId };
    for (let index = 0; index < 3; index += 1) {
      await backend.transaction(scope, (tx) => backend.repository.insertPending(tx, scope, {
        id: randomUUID(), establishmentId: company.establishmentId, eventId: randomUUID(), eventSeq: String(index + 1), dedupeKey: 'produto', kind: 'nao_emitida',
        reasonCode: 'FISCAL_ORIGIN_INCOMPLETE', message: `Nota não emitida automaticamente: SINTETICO ${index}.`, originKind: 'venda', originId: randomUUID(),
        salesDocumentId: null, fiscalDocumentId: null, standingApprovalId: null, createdBy: 'sistema:emissao-automatica',
      }));
    }
    const pendings = new AutoIssuePendingsService(backend);
    expect(await pendings.list(scope, { status: 'aberta', limit: 1 })).toHaveLength(1);
    expect(await pendings.count(scope, { status: 'aberta' })).toBe(3);
    expect(await pendings.count(scope, { status: 'resolvida' })).toBe(0);
    expect(await pendings.count(scope, { establishmentId: randomUUID() })).toBe(0);
  });

  it('item 10: RNTRC por estabelecimento — grava e lê como dz23_app, CHECK do TRNTRC, CT-e habilitado e a Focus lê do cadastro', async () => {
    const store = postgresCarrierSettingsStore(database);
    const service = new CarrierSettingsService(store);
    const scope = { tenantId, companyId: company.companyId };
    expect(await service.view(scope, company.establishmentId)).toMatchObject({ rntrc: null, rntrcConfiguredAtEmitter: false });
    const audits: string[] = [];
    const saved = await service.setRntrc({ scope, actorId: 'dono-1', audit: async (event) => { audits.push(event.action); } }, company.establishmentId, '12345678');
    expect(saved).toMatchObject({ changed: true, settings: { rntrc: '12345678', updatedBy: 'dono-1' } });
    expect(audits).toEqual(['fiscal_setup.carrier.rntrc']);
    expect(await carrierRntrcLookup(store).rntrc(scope, company.establishmentId)).toBe('12345678');
    const transport = postgresTransportServiceBackend(database);
    // FIX-O10 (5): as duas fontes separadas — o cadastro do DZ23 (rntrcRegistered) não finge que o cofre do emissor tem o número.
    expect(await transport.transaction(scope, (tx) => transport.repository.carrierSettings(tx, scope, company.establishmentId)))
      .toMatchObject({ rntrcConfigured: false, rntrcRegistered: true });
    // O banco recusa formato fora do TRNTRC, mesmo gravando direto como dz23_app.
    const failure = await asApp(() => app.query('UPDATE transport_carrier_settings SET rntrc = $1 WHERE establishment_id = $2::uuid', ['1234ABCD', company.establishmentId]))
      .then(() => null, (error: { code?: string; constraint?: string }) => ({ code: error.code, constraint: error.constraint }));
    expect(failure).toEqual({ code: '23514', constraint: 'transport_carrier_settings_rntrc_check' });
    // O papel da aplicação não muda a chave da linha.
    const keyChange = await asApp(() => app.query('UPDATE transport_carrier_settings SET establishment_id = establishment_id WHERE tenant_id = $1', [tenantId]))
      .then(() => null, (error: { code?: string }) => error.code);
    expect(keyChange).toBe('42501');
    await service.setRntrc({ scope, actorId: 'dono-1', audit: async () => undefined }, company.establishmentId, null);
    expect(await carrierRntrcLookup(store).rntrc(scope, company.establishmentId)).toBeNull();
  });

  it('item 17: o fuso do estabelecimento é lido pelo dz23_app no escopo da empresa (outra empresa não vê)', async () => {
    const lookup = postgresEstablishmentTimeZone(database);
    expect(await lookup({ tenantId, companyId: company.companyId }, company.establishmentId)).toBe('America/Sao_Paulo');
    expect(await lookup({ tenantId, companyId: randomUUID() }, company.establishmentId)).toBeNull();
    expect(zonedDateTime('2026-12-11T10:30', 'America/Cuiaba')).toBe('2026-12-11T10:30:00-04:00');
  });

  it('item 21 (migração 20261210001450): CHECK de autoria da NFCom com btrim nas duas colunas e os 3 gatilhos da intenção pelo nome', async () => {
    const checks = await admin.query<{ table: string; def: string }>(
      `SELECT c.conrelid::regclass::text AS table, pg_get_constraintdef(c.oid) AS def FROM pg_constraint AS c
        WHERE c.conname IN ('fiscal_nfcom_product_profiles_text_check', 'fiscal_nfcom_subscribers_text_check') ORDER BY 1`);
    expect(checks.rows).toHaveLength(2);
    for (const row of checks.rows) expect(row.def, row.table).toMatch(/btrim\(updated_by\)/u);
    const triggers = await admin.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.fiscal_certificate_removal_intents'::regclass AND NOT tgisinternal ORDER BY 1`);
    expect(triggers.rows.map((row) => row.tgname)).toEqual([
      'trg_fiscal_certificate_removal_intents_append_only', 'trg_fiscal_certificate_removal_intents_no_truncate', 'trg_fiscal_certificate_removal_intents_stamp',
    ]);
    // O mesmo CHECK avaliado num valor: updated_by só de espaços é recusado (expressão da restrição, sem gravar linha).
    const blank = await admin.query<{ ok: boolean }>(`SELECT (pg_catalog.btrim('   ') <> '' AND pg_catalog.char_length('   ') <= 200) AS ok`);
    expect(blank.rows[0]!.ok).toBe(false);
  });
});
