import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import {
  TransportServiceService,
  cteOriginReader,
  createCteDocumentComposer,
  postgresTransportServiceBackend,
  registerDeliveryProof,
  routeFiscalOriginReaders,
} from '../api/src/fiscal/transport/index.js';
import { FakeFiscalProvider, fakeQuota, fakeResolver, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { NFE_1, NFE_2, NFE_3, syntheticTransportTax } from './helpers/transport-fixtures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/** FIX-O15 (R-F4-31): o "RNTRC no cofre" vem do que o open_notas_br declara nas capacidades — aqui, o emissor declarado (ou não). */
const emitterDeclaring = (declared: boolean) => ({ providerFor: async () => 'open_notas_br' as const, openNotasRntrcConfigured: async () => declared });
import type { TransportActorContext, TransportServiceError, TransportServiceInput } from '../api/src/fiscal/transport/index.js';

/*
 * F4-M1 no Postgres real (banco descartável dz23_f4_m1, migrações até a 20261210000620; a G1 000600, a M7 000615 e a
 * M4 000625 da mesma onda NÃO estão aplicadas):
 *   - serviço no Postgres (dz23_app, RLS): cria com listas por versão, edita (versão nova, histórico preservado), a
 *     empresa B não lê prestação da A, vendedor "só os seus" só vê as próprias;
 *   - banco: chave de NF-e inválida recusada pelo CHECK de transport_service_documents; listas só-inserção; CFOP fora
 *     da matriz e vRec > vTPrest recusados; B não grava na A (RLS);
 *   - ponta a ponta: prestação → emissão da D4 no Postgres (leitor de origem da M1, compositor do CT-e com cálculo
 *     SINTETICO, provedor falso) → CT-e autorizado → a prestação trava no serviço (409 FISCAL_ORIGIN_LOCKED) e no banco
 *     (gatilho, HINT DZ23_FISCAL_ORIGIN_LOCKED).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string; parties: Record<'rem' | 'dest' | 'dest2', string> };

describeWithDatabase('F4-M1: prestações de transporte no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: TransportServiceService;
  let a: Scope;
  let b: Scope;
  const clock = { now: () => new Date() };

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; hint?: string }) => ({ code: failure.code, constraint: failure.constraint, hint: failure.hint }));
  const rejection = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as TransportServiceError);

  async function party(scope: { tenantId: string; companyId: string }, name: string, cnpj: string, city: string, uf: string): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, state_registration, taxpayer_indicator,
        owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, 'cnpj', $5, '109876543', 'contribuinte', 'teste-m1', 'teste-m1', 'teste-m1')`,
    [id, scope.tenantId, scope.companyId, name, cnpj]);
    await admin.query(`INSERT INTO party_addresses (tenant_id, company_id, party_id, kind, postal_code, street, number, district, city, city_ibge, state, created_by, updated_by)
      VALUES ($1, $2, $3, 'principal', '74000000', 'Rua SINTETICA', '100', 'Centro', 'Cidade SINTETICA', $4, $5, 'teste-m1', 'teste-m1')`,
    [scope.tenantId, scope.companyId, id, city, uf]);
    return id;
  }

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Transportadora SINTETICA F4-M1', 'active')",
      [companyId, tenantId, `company-f4m1-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, state_registration, state_registration_uf, city_ibge, uf, street,
         address_number, district, postal_code, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICA', $3, '101234567', 'GO', '5208707', 'GO', 'Av. SINTETICA', '1', 'Setor SINTETICO', '74000000', 'America/Sao_Paulo',
         'teste:f4-m1') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const scope = { tenantId, companyId };
    await admin.query(`INSERT INTO transport_carrier_settings (tenant_id, company_id, establishment_id, rntrc_configured, os_registration_configured, created_by)
      VALUES ($1, $2, $3, true, true, 'teste:f4-m1')`, [tenantId, companyId, establishment.rows[0]!.id]);
    return {
      ...scope, establishmentId: establishment.rows[0]!.id,
      parties: {
        rem: await party(scope, 'Remetente SINTETICO', '11444777000161', '5208707', 'GO'),
        dest: await party(scope, 'Destinatario SINTETICO', '12345678000195', '5300108', 'DF'),
        dest2: await party(scope, 'Destinatario 2 SINTETICO', '11222333000181', '5201405', 'GO'),
      },
    };
  }

  /** dz23_app no escopo da empresa, numa transação desfeita no fim. */
  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const ctx = (scope: Scope, actorId = 'financeiro-1', ownOnly = false): TransportActorContext => ({
    tenantId: scope.tenantId, companyId: scope.companyId, actorId, ownOnly, audit: async () => undefined,
  });
  let seq = 0;
  const key = () => `chave-m1-int-${++seq}-${randomUUID()}`;
  const carga = (scope: Scope, overrides: Partial<TransportServiceInput> = {}): TransportServiceInput => ({
    establishmentId: scope.establishmentId, kind: 'carga', cfop: '5353', modal: 'rodoviario', serviceType: 'normal', startUf: 'GO', startCityIbge: '5208707',
    endUf: 'GO', endCityIbge: '5201405', taker: 'remetente',
    parties: [{ partyId: scope.parties.rem, role: 'remetente' }, { partyId: scope.parties.dest2, role: 'destinatario' }],
    serviceValueCents: 120_000, receivableCents: 120_000, components: [{ name: 'FRETE PESO', valueCents: 100_000 }, { name: 'PEDAGIO', valueCents: 20_000 }],
    cargo: { valueCents: 500_000, predominantProduct: 'Produtos SINTETICOS', quantities: [{ unit: '01', type: 'PESO BRUTO', quantityDec: '1250.5000' }] },
    transportedKeys: [NFE_1, NFE_2], factDate: '2026-12-10', ...overrides,
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new TransportServiceService({ backend: postgresTransportServiceBackend(database), clock });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-M1', 'active')", [tenantId, `tenant-f4m1-${tenantId}`]);
    a = await company('12345678000195');
    b = await company('11222333000181');
  }, 60_000);

  afterAll(async () => {
    await admin.query('BEGIN');
    try {
      const tables = ['transport_service_documents', 'transport_service_deliveries', 'transport_service_components', 'transport_service_parties', 'transport_services',
        'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id::text = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id::text = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id::text = $1', [tenantId]);
      for (const table of tables.slice(0, 5)) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      await admin.query('DELETE FROM transport_carrier_settings WHERE tenant_id = $1', [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM party_addresses WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  it('serviço no Postgres: cria com as listas, edita em versão nova e guarda o histórico', async () => {
    const { service: created } = await service.create(ctx(a), { ...carga(a), idempotencyKey: key() });
    expect(created.status).toBe('pronta');
    expect(created.transportedKeys).toEqual([NFE_1, NFE_2]);
    expect(created.parties.map((item) => item.role)).toEqual(['remetente', 'destinatario']);
    expect(created.components).toHaveLength(2);
    const updated = await service.update(ctx(a), created.id, { receivableCents: 100_000, transportedKeys: [NFE_3], expectedRowVersion: 1 }, key());
    expect(updated.rowVersion).toBe(2);
    expect(updated.transportedKeys).toEqual([NFE_3]);
    const versions = await admin.query<{ service_version: number; total: string }>(
      'SELECT service_version, count(*)::text AS total FROM transport_service_documents WHERE transport_service_id = $1 GROUP BY 1 ORDER BY 1', [created.id]);
    expect(versions.rows).toEqual([{ service_version: 1, total: '2' }, { service_version: 2, total: '1' }]);
  });

  it('simplificado no Postgres: entregas com as NF-e de cada uma', async () => {
    const { service: created } = await service.create(ctx(a), {
      ...carga(a, {
        kind: 'carga_simplificado', cfop: '6353', endUf: 'DF', endCityIbge: '5300108', components: [], serviceValueCents: 90_001, receivableCents: 90_001,
        parties: [{ partyId: a.parties.rem, role: 'remetente' }, { partyId: a.parties.dest, role: 'destinatario' }, { partyId: a.parties.dest2, role: 'destinatario' }],
        transportedKeys: [],
        deliveries: [
          { recipientPartyId: a.parties.dest, transportedKeys: [NFE_1], valueCents: 60_000, endCityIbge: '5300108' },
          { recipientPartyId: a.parties.dest2, transportedKeys: [NFE_2, NFE_3], valueCents: 30_001, endCityIbge: '5201405' },
        ],
      }),
      idempotencyKey: key(),
    });
    const read = await service.get(ctx(a), created.id);
    expect(read.deliveries.map((item) => item.transportedKeys)).toEqual([[NFE_1], [NFE_2, NFE_3]]);
    expect(read.transportedKeys).toEqual([NFE_1, NFE_2, NFE_3]);
  });

  it('empresa B não lê prestação da A; vendedor "só os seus" só vê as próprias', async () => {
    const { service: fromSeller } = await service.create(ctx(a, 'vendedor-m1', true), { ...carga(a), idempotencyKey: key() });
    const { service: fromOther } = await service.create(ctx(a, 'financeiro-1'), { ...carga(a), idempotencyKey: key() });
    expect((await rejection(service.get(ctx(b), fromOther.id)))?.code).toBe('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    expect((await service.list(ctx(b), {})).items.map((item) => item.id)).not.toContain(fromOther.id);
    const own = await service.list(ctx(a, 'vendedor-m1', true), {});
    expect(own.items.map((item) => item.id)).toEqual([fromSeller.id]);
    expect((await rejection(service.get(ctx(a, 'vendedor-m1', true), fromOther.id)))?.code).toBe('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    // Pela RLS, como dz23_app no escopo da B: nenhuma linha da A.
    const seen = await asApp(b, async () => (await app.query('SELECT count(*)::int AS total FROM transport_services WHERE id = $1', [fromOther.id])).rows[0]);
    expect(seen).toEqual({ total: 0 });
  });

  it('transport_service_documents recusa chave inválida pelo CHECK; listas são só-inserção; B não grava na A', async () => {
    const { service: created } = await service.create(ctx(a), { ...carga(a), idempotencyKey: key() });
    const badKey = `${NFE_1.slice(0, 43)}${(Number(NFE_1[43]) + 1) % 10}`;
    const invalid = await asApp(a, () => pgFailure(app.query(`INSERT INTO transport_service_documents
      (tenant_id, company_id, transport_service_id, service_version, position, access_key, created_by) VALUES ($1, $2, $3, 1, 99, $4, 'teste-m1')`,
    [a.tenantId, a.companyId, created.id, badKey])));
    expect(invalid).toMatchObject({ code: '23514', constraint: 'transport_service_documents_access_key_check' });
    const cteKeyAsNfe = await asApp(a, () => pgFailure(app.query(`INSERT INTO transport_service_documents
      (tenant_id, company_id, transport_service_id, service_version, position, access_key, created_by) VALUES ($1, $2, $3, 1, 98, $4, 'teste-m1')`,
    [a.tenantId, a.companyId, created.id, `${NFE_1.slice(0, 20)}57${NFE_1.slice(22)}`])));
    expect(cteKeyAsNfe?.code).toBe('23514');
    // Lista de versão velha não entra.
    await service.update(ctx(a), created.id, { receivableCents: 1, expectedRowVersion: 1 }, key());
    const oldVersion = await asApp(a, () => pgFailure(app.query(`INSERT INTO transport_service_components
      (tenant_id, company_id, transport_service_id, service_version, position, name, value_cents, created_by) VALUES ($1, $2, $3, 1, 50, 'EXTRA', 1, 'teste-m1')`,
    [a.tenantId, a.companyId, created.id])));
    expect(oldVersion?.hint).toBe('DZ23_TRANSPORT_SERVICE_CHILD_VERSION');
    // Só-inserção: o app não tem UPDATE/DELETE; nem o dono da tabela muda (gatilho).
    expect((await asApp(a, () => pgFailure(app.query('DELETE FROM transport_service_documents WHERE transport_service_id = $1', [created.id]))))?.code).toBe('42501');
    expect(await pgFailure(admin.query("UPDATE transport_service_documents SET created_by = 'x' WHERE transport_service_id = $1", [created.id]))).not.toBeNull();
    expect(await pgFailure(admin.query('DELETE FROM transport_service_parties WHERE transport_service_id = $1', [created.id]))).not.toBeNull();
    expect((await asApp(a, () => pgFailure(app.query('DELETE FROM transport_services WHERE id = $1', [created.id]))))?.code).toBe('42501');
    // A empresa B não grava prestação com o escopo da A (RLS).
    const crossTenant = await asApp(b, () => pgFailure(app.query(`INSERT INTO transport_services (id, tenant_id, company_id, establishment_id, kind, cfop,
        operation_nature, modal, service_type, start_uf, start_city_ibge, end_uf, end_city_ibge, taker, service_value_cents, receivable_cents, cargo_value_cents,
        cargo_product, cargo_quantities, fact_date, owner_id, create_idempotency_key_hash, create_request_hash, created_by)
      VALUES ($1, $2, $3, $4, 'carga', '5353', 'X', 'rodoviario', 'normal', 'GO', '5208707', 'GO', '5201405', 'remetente', 1, 1, 1, 'P', '[{}]', '2026-12-10',
        'x', repeat('a', 64), repeat('b', 64), 'x')`, [randomUUID(), a.tenantId, a.companyId, a.establishmentId])));
    expect(crossTenant?.code).toBe('42501');
  });

  it('o banco recusa CFOP fora da matriz, vRec maior que vTPrest e município de outra UF', async () => {
    const insert = (overrides: { cfop?: string; receivable?: number; endCity?: string }) => asApp(a, () => pgFailure(app.query(`INSERT INTO transport_services
        (id, tenant_id, company_id, establishment_id, kind, cfop, operation_nature, modal, service_type, start_uf, start_city_ibge, end_uf, end_city_ibge, taker,
         service_value_cents, receivable_cents, cargo_value_cents, cargo_product, cargo_quantities, fact_date, owner_id, create_idempotency_key_hash, create_request_hash, created_by)
      VALUES ($1, $2, $3, $4, 'carga', $5, 'X', 'rodoviario', 'normal', 'GO', '5208707', 'GO', $6, 'remetente', 100, $7, 1, 'P', '[{}]', '2026-12-10',
        'x', repeat('a', 64), repeat('b', 64), 'x')`,
    [randomUUID(), a.tenantId, a.companyId, a.establishmentId, overrides.cfop ?? '5353', overrides.endCity ?? '5201405', overrides.receivable ?? 100])));
    expect((await insert({ cfop: '6353' }))?.constraint).toBe('transport_services_cfop_matrix_check');
    expect((await insert({ cfop: '5102' }))?.constraint).toBe('transport_services_cfop_check');
    expect((await insert({ receivable: 101 }))?.constraint).toBe('transport_services_values_check');
    expect((await insert({ endCity: '5300108' }))?.constraint).toBe('transport_services_city_check');
    expect(await insert({})).toBeNull();
  });

  it('F4-FIX-DS-C (C-02): pessoa anonimizada (LGPD) depois da prestação não vai para o CT-e — a emissão recusa antes do emissor', async () => {
    const holder = await party(a, 'Titular SINTETICO', '27865757000102', '5201405', 'GO');
    const { service: created } = await service.create(ctx(a), {
      ...carga(a, { parties: [{ partyId: a.parties.rem, role: 'remetente' }, { partyId: holder, role: 'destinatario' }] }), idempotencyKey: key(),
    });
    expect((await admin.query('UPDATE parties SET anonymized_at = now() WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [a.tenantId, a.companyId, holder])).rowCount).toBe(1);
    const provider = new FakeFiscalProvider();
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: routeFiscalOriginReaders({ prestacao_transporte: cteOriginReader }),
      composer: createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: emitterDeclaring(true) }), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider),
      quota: fakeQuota(), clock: emissionClock,
    });
    const refused = await issuance.issue({ tenantId: a.tenantId, companyId: a.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, {
      origin: { kind: 'prestacao_transporte', id: created.id }, type: 'cte', establishmentId: a.establishmentId, previewHash: 'ab'.repeat(32), idempotencyKey: key(),
    }).then(() => null, (error: { code?: string; details?: { missing?: string[] } }) => error);
    expect(refused).toMatchObject({ code: 'FISCAL_ORIGIN_NOT_FOUND', details: { missing: [holder] } });
    expect(provider.issued).toHaveLength(0);
  });

  it('F4-FIX-DS-C (C-03): clique duplo no comprovante de entrega (dois pedidos juntos, mesma chave) chama o emissor uma vez', async () => {
    const { service: created } = await service.create(ctx(a), { ...carga(a), idempotencyKey: key() });
    const provider = new FakeFiscalProvider();
    const backend = postgresFiscalIssuanceBackend(database);
    const issuance = new FiscalIssuanceService({
      backend, origins: routeFiscalOriginReaders({ prestacao_transporte: cteOriginReader }), composer: createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: emitterDeclaring(true) }),
      calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock: emissionClock,
    });
    const fiscalCtx: FiscalActorContext = { tenantId: a.tenantId, companyId: a.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const { document } = await issuance.issue(fiscalCtx, {
      origin: { kind: 'prestacao_transporte', id: created.id }, type: 'cte', establishmentId: a.establishmentId, previewHash: 'ab'.repeat(32), idempotencyKey: key(),
    });
    const sent: string[] = [];
    const client = {
      capabilities: () => ({ ...provider.capabilities(), byModel: { cte: { events: ['comprovante_entrega'] } } }),
      registerEvent: async (_context: unknown, request: { idempotencyKey: string }) => {
        sent.push(request.idempotencyKey);
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        return { status: 'registrado' as const, protocol: '135261200000777', sequence: 1, raw: { marca: 'SINTETICO' } };
      },
    };
    const providers = { ...fakeResolver(provider), forDocument: async () => ({ client, providerId: 'open_notas_br', environment: 'simulacao', context: {} }) };
    const deps = { backend, providers: providers as unknown as Parameters<typeof registerDeliveryProof>[0]['providers'], clock };
    const input = {
      idempotencyKey: key(), deliveredAt: '2026-12-11T10:30:00-03:00', receiverDocument: '12345678909', receiverName: 'Recebedor SINTETICO',
      deliveryHash: 'qUqP5cyxm6YcTAhz05Hph5gvu9M=', deliveryHashAt: '2026-12-11T10:31:00-03:00', deliveredKeys: [NFE_1],
    };
    const results = await Promise.allSettled([registerDeliveryProof(deps, fiscalCtx, document.id, input), registerDeliveryProof(deps, fiscalCtx, document.id, input)]);
    expect(results.map((result) => result.status), JSON.stringify(results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'ok'))))
      .toEqual(['fulfilled', 'fulfilled']);
    expect(sent).toHaveLength(1);
    const values = results.map((result) => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof registerDeliveryProof>>>).value);
    expect(values.map((value) => value.replayed).sort()).toEqual([false, true]);
    const stored = await admin.query<{ result: string }>("SELECT result FROM fiscal_document_events WHERE document_id = $1 AND kind = 'comprovante_entrega'", [document.id]);
    expect(stored.rows.filter((row) => row.result === 'registrado')).toHaveLength(1);
    // Depois de gravado, a mesma chave devolve o registrado sem chamar o emissor.
    const again = await registerDeliveryProof(deps, fiscalCtx, document.id, input);
    expect(again).toMatchObject({ replayed: true, outcome: { status: 'registrado', protocol: '135261200000777' } });
    expect(sent).toHaveLength(1);
  });

  it('FIX-O15: a coluna rntrc_configured = true no banco NÃO libera o CT-e; só o que o emissor declara vale (nada enviado)', async () => {
    const { service: created } = await service.create(ctx(a), { ...carga(a), idempotencyKey: key() });
    const stored = await admin.query<{ rntrc_configured: boolean }>('SELECT rntrc_configured FROM transport_carrier_settings WHERE establishment_id = $1', [a.establishmentId]);
    expect(stored.rows[0]?.rntrc_configured).toBe(true);
    const provider = new FakeFiscalProvider();
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: routeFiscalOriginReaders({ prestacao_transporte: cteOriginReader }),
      composer: createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: emitterDeclaring(false) }), calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota: fakeQuota(), clock: emissionClock,
    });
    const refused = await issuance.issue({ tenantId: a.tenantId, companyId: a.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, {
      origin: { kind: 'prestacao_transporte', id: created.id }, type: 'cte', establishmentId: a.establishmentId, previewHash: 'ab'.repeat(32), idempotencyKey: key(),
    }).then(() => null, (error: { code?: string }) => error);
    expect(refused).toMatchObject({ code: 'FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED' });
    expect(provider.issued).toHaveLength(0);
  });

  it('ponta a ponta: prestação → CT-e autorizado pela D4 (leitor e compositor da M1) → a prestação trava no serviço e no banco', async () => {
    const { service: created } = await service.create(ctx(a), { ...carga(a), idempotencyKey: key() });
    const provider = new FakeFiscalProvider();
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database),
      origins: routeFiscalOriginReaders({ prestacao_transporte: cteOriginReader }),
      composer: createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: emitterDeclaring(true) }),
      calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider),
      quota: fakeQuota(),
      clock: emissionClock,
    });
    const fiscalCtx: FiscalActorContext = {
      tenantId: a.tenantId, companyId: a.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined,
    };
    const { document } = await issuance.issue(fiscalCtx, {
      origin: { kind: 'prestacao_transporte', id: created.id }, type: 'cte', establishmentId: a.establishmentId, previewHash: 'ab'.repeat(32), idempotencyKey: key(),
    });
    expect(document.status).toBe('autorizada');
    expect(document.origin).toEqual({ kind: 'prestacao_transporte', id: created.id });
    expect(document.recipientPartyId).toBe(a.parties.rem);
    const sent = provider.issued.at(-1)!.document as { documento: { ide: { toma3: unknown }; rem: { xNome: string } }; emitente: { CNPJ: string } };
    expect(sent.documento.ide.toma3).toEqual({ toma: '0' });
    expect(sent.documento.rem.xNome).toBe('Remetente SINTETICO');
    expect(sent.emitente.CNPJ).toBe('12345678000195');
    expect((await service.get(ctx(a), created.id)).status).toBe('faturada');
    expect((await rejection(service.update(ctx(a), created.id, { receivableCents: 1, expectedRowVersion: 1 }, key())))?.code).toBe('FISCAL_ORIGIN_LOCKED');
    const direct = await asApp(a, () => pgFailure(app.query('UPDATE transport_services SET receivable_cents = 1, row_version = row_version + 1 WHERE id = $1', [created.id])));
    expect(direct?.hint).toBe('DZ23_FISCAL_ORIGIN_LOCKED');
    // Uma nota viva por origem (a regra da D4 vale para a prestação).
    const twice = await issuance.issue(fiscalCtx, {
      origin: { kind: 'prestacao_transporte', id: created.id }, type: 'cte', establishmentId: a.establishmentId, previewHash: 'ab'.repeat(32), idempotencyKey: key(),
    }).then(() => null, (error: { code?: string }) => error);
    expect(twice?.code).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
  });
});
