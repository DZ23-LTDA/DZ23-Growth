import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DriverService, VehicleService } from '../api/src/fiscal/fleet/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  ManifestService,
  MdfeEventsService,
  createMdfeDocumentComposer,
  createMdfeOriginReader,
  inMemoryMunicipalityNames,
  postgresManifestBackend,
  previewMdfeIssue,
  scanOpenManifests,
} from '../api/src/fiscal/manifest/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { CPF_1, CPF_2, CTE_1, FakeMdfeProvider, NFE_1, NFE_2, registeredEvent } from './helpers/manifest-fixtures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FleetActorContext } from '../api/src/fiscal/fleet/index.js';
import type { ManifestActorContext, ManifestError, ManifestInput } from '../api/src/fiscal/manifest/index.js';

/*
 * F4-M3 no Postgres real (banco descartável dz23_f4_m3, migrações gravadas até a 20261210000720; as em andamento das
 * outras tarefas da onda — 000660 E2 e 000800 F2 — NÃO estão aplicadas):
 *   - frota e manifesto no Postgres (dz23_app, RLS): B não lê veículo, condutor nem manifesto da A; CPF e placa únicos;
 *     edição grava versão nova e guarda o histórico; vendedor "só os seus";
 *   - banco: CPF com DV pelo CHECK; descarregamento sem documento, chave inválida e município de outra UF recusados;
 *     listas só-inserção; alerta um por MDF-e por dia;
 *   - ponta a ponta: manifesto → MDF-e autorizado pela D4 (leitor e compositor da M3, provedor falso) → trava no serviço e
 *     no gatilho → inclusão de condutor (110114) → encerramento (110112) → alerta só enquanto aberto.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const GOIANIA = '5208707';
const APARECIDA = '5201405';
const NAMES = inMemoryMunicipalityNames({ [GOIANIA]: 'Goiania', [APARECIDA]: 'Aparecida de Goiania' });
type Scope = { tenantId: string; companyId: string; establishmentId: string; contractor: string };

describeWithDatabase('F4-M3: manifestos e frota no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let a: Scope;
  let b: Scope;
  let now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; hint?: string }) => ({ code: failure.code, constraint: failure.constraint, hint: failure.hint }));
  const rejection = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as ManifestError);

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Transportadora SINTETICA F4-M3', 'active')",
      [companyId, tenantId, `company-f4m3-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, state_registration, state_registration_uf, city_ibge, uf, street,
         address_number, district, postal_code, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICA', $3, '101234567', 'GO', $4, 'GO', 'Av. SINTETICA', '1', 'Setor SINTETICO', '74000000', 'America/Sao_Paulo',
         'teste:f4-m3') RETURNING id::text AS id`, [tenantId, companyId, cnpj, GOIANIA]);
    const contractor = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, state_registration, taxpayer_indicator,
        owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Contratante SINTETICO', 'cnpj', '11444777000161', '109876543', 'contribuinte',
        'teste-m3', 'teste-m3', 'teste-m3')`, [contractor, tenantId, companyId]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id, contractor };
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
  const key = () => `chave-m3-int-${++seq}-${randomUUID()}`;
  const fleetCtx = (scope: Scope): FleetActorContext => ({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'financeiro-1', audit: async () => undefined });
  const manifestCtx = (scope: Scope, actorId = 'financeiro-1', ownOnly = false): ManifestActorContext => ({
    tenantId: scope.tenantId, companyId: scope.companyId, actorId, ownOnly, audit: async () => undefined,
  });
  const fiscalCtx = (scope: Scope): FiscalActorContext => ({
    tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined,
  });

  const backend = () => postgresManifestBackend(database, NAMES);
  const fleetOf = () => ({ fleet: backend().fleet, transaction: backend().transaction });
  async function seedFleet(scope: Scope, plate: string, cpf: string) {
    const vehicles = new VehicleService({ backend: fleetOf(), clock });
    const drivers = new DriverService({ backend: fleetOf(), clock });
    const tractor = (await vehicles.create(fleetCtx(scope), {
      idempotencyKey: key(), establishmentId: scope.establishmentId, kind: 'tracao', plate, tareKg: 8_000, capacityKg: 20_000, bodyType: '02', wheelType: '03',
      ownership: 'proprio', uf: 'GO',
    })).vehicle;
    const driver = (await drivers.create(fleetCtx(scope), { idempotencyKey: key(), name: 'Condutor SINTETICO', cpf })).driver;
    return { vehicles, drivers, tractor, driver };
  }
  const carga = (scope: Scope, ids: { tractor: string; driver: string }, overrides: Partial<ManifestInput> = {}): ManifestInput => ({
    establishmentId: scope.establishmentId, emitterType: 'carga_propria', startUf: 'GO', endUf: 'GO', loadingCities: [GOIANIA],
    unloading: [{ cityIbge: APARECIDA, cteKeys: [], nfeKeys: [NFE_1, NFE_2] }], vehicleId: ids.tractor, driverIds: [ids.driver],
    cargo: { valueCents: 1_000_000, quantityDec: '1500.25', unit: 'KG', predominantProduct: 'Produtos SINTETICOS', cargoType: '05' }, factDate: '2026-12-10',
    ...overrides,
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-M3', 'active')", [tenantId, `tenant-f4m3-${tenantId}`]);
    a = await company('12345678000195');
    b = await company('11222333000181');
  }, 60_000);

  afterAll(async () => {
    await admin.query('BEGIN');
    try {
      const tables = ['fiscal_manifest_dfe_inclusions', 'fiscal_manifest_open_alerts', 'fiscal_manifest_contractors', 'fiscal_manifest_drivers', 'fiscal_manifest_trailers', 'fiscal_manifest_unloadings',
        'fiscal_manifests', 'transport_drivers', 'transport_vehicles', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id::text = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id::text = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id::text = $1', [tenantId]);
      for (const table of tables.slice(0, 9)) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  it('frota no Postgres: B não lê veículo nem condutor da A; placa e CPF únicos; CPF só mascarado; CHECK do CPF e da placa', async () => {
    const { vehicles, drivers, tractor, driver } = await seedFleet(a, 'INT1A23', CPF_1);
    expect(driver.cpfMasked).toBe('***.982.247-**');
    expect((await rejection(vehicles.get(b, tractor.id)))?.code).toBe('FLEET_VEHICLE_NOT_FOUND');
    expect((await rejection(drivers.get(b, driver.id)))?.code).toBe('FLEET_DRIVER_NOT_FOUND');
    expect((await rejection(drivers.create(fleetCtx(a), { idempotencyKey: key(), name: 'Outro SINTETICO', cpf: CPF_1 })))?.code).toBe('FLEET_DRIVER_DUPLICATED');
    expect((await rejection(vehicles.create(fleetCtx(a), {
      idempotencyKey: key(), establishmentId: a.establishmentId, kind: 'tracao', plate: 'INT1A23', tareKg: 1, bodyType: '00', wheelType: '06', ownership: 'proprio',
    })))?.code).toBe('FLEET_VEHICLE_DUPLICATED');
    const seen = await asApp(b, async () => (await app.query('SELECT count(*)::int AS total FROM transport_drivers WHERE id = $1', [driver.id])).rows[0]);
    expect(seen).toEqual({ total: 0 });
    const badCpf = await asApp(a, () => pgFailure(app.query(`INSERT INTO transport_drivers (id, tenant_id, company_id, name, cpf, create_idempotency_key_hash,
        create_request_hash, created_by) VALUES ($1, $2, $3, 'Condutor SINTETICO', '52998224700', repeat('a', 64), repeat('b', 64), 'x')`, [randomUUID(), a.tenantId, a.companyId])));
    expect(badCpf).toMatchObject({ code: '23514', constraint: 'transport_drivers_cpf_check' });
    const badPlate = await asApp(a, () => pgFailure(app.query(`INSERT INTO transport_vehicles (id, tenant_id, company_id, establishment_id, kind, plate, tare_kg,
        body_type, wheel_type, ownership, create_idempotency_key_hash, create_request_hash, created_by)
      VALUES ($1, $2, $3, $4, 'tracao', 'AB12', 1, '00', '01', 'proprio', repeat('a', 64), repeat('b', 64), 'x')`, [randomUUID(), a.tenantId, a.companyId, a.establishmentId])));
    expect(badPlate).toMatchObject({ code: '23514', constraint: 'transport_vehicles_plate_check' });
    // O CPF não muda nem pelo dono da tabela (gatilho) e o app não tem UPDATE na coluna.
    expect((await asApp(a, () => pgFailure(app.query("UPDATE transport_drivers SET cpf = '11144477735' WHERE id = $1", [driver.id]))))?.code).toBe('42501');
  });

  it('manifesto no Postgres: listas por versão, histórico preservado, B não lê, "só os seus"', async () => {
    const { tractor, driver } = await seedFleet(a, 'INT2B34', CPF_2);
    const service = new ManifestService({ backend: backend(), clock });
    const { manifest } = await service.create(manifestCtx(a), { ...carga(a, { tractor: tractor.id, driver: driver.id }), idempotencyKey: key() });
    expect(manifest).toMatchObject({ status: 'pronto', loadingCities: [GOIANIA], driverIds: [driver.id], cargo: { quantityDec: '1500.2500' } });
    expect(manifest.unloading).toEqual([{ cityIbge: APARECIDA, cteKeys: [], nfeKeys: [NFE_1, NFE_2] }]);
    const updated = await service.update(manifestCtx(a), manifest.id, { unloading: [{ cityIbge: APARECIDA, cteKeys: [], nfeKeys: [NFE_1] }], expectedRowVersion: 1 }, key());
    expect(updated.rowVersion).toBe(2);
    expect(updated.unloading[0]!.nfeKeys).toEqual([NFE_1]);
    const versions = await admin.query<{ manifest_version: number; keys: number }>(
      'SELECT manifest_version, cardinality(nfe_keys) AS keys FROM fiscal_manifest_unloadings WHERE manifest_id = $1 ORDER BY 1', [manifest.id]);
    expect(versions.rows).toEqual([{ manifest_version: 1, keys: 2 }, { manifest_version: 2, keys: 1 }]);
    expect((await rejection(service.get(manifestCtx(b), manifest.id)))?.code).toBe('MDFE_MANIFEST_NOT_FOUND');
    expect((await rejection(service.get(manifestCtx(a, 'vendedor-m3', true), manifest.id)))?.code).toBe('MDFE_MANIFEST_NOT_FOUND');
    const seen = await asApp(b, async () => (await app.query('SELECT count(*)::int AS total FROM fiscal_manifests WHERE id = $1', [manifest.id])).rows[0]);
    expect(seen).toEqual({ total: 0 });
  });

  it('fiscal_manifests com descarregamento sem documento recusado; chave inválida e município de outra UF recusados; listas só-inserção', async () => {
    const { tractor, driver } = await seedFleet(a, 'INT3C45', '12345678909');
    const { manifest } = await new ManifestService({ backend: backend(), clock }).create(manifestCtx(a), { ...carga(a, { tractor: tractor.id, driver: driver.id }), idempotencyKey: key() });
    const insert = (city: string, ctes: string[], nfes: string[], position: number) => asApp(a, () => pgFailure(app.query(`INSERT INTO fiscal_manifest_unloadings
        (tenant_id, company_id, manifest_id, manifest_version, position, city_ibge, cte_keys, nfe_keys, created_by) VALUES ($1, $2, $3, 1, $4, $5, $6, $7, 'teste-m3')`,
    [a.tenantId, a.companyId, manifest.id, position, city, ctes, nfes])));
    // F26 na guarda dos filhos (000730): sem carregamento posterior, ao menos um documento.
    expect(await insert('5201500', [], [], 5)).toMatchObject({ code: '23514', hint: 'DZ23_FISCAL_MANIFEST_UNLOADING_WITHOUT_DOCUMENT' });
    const badKey = `${NFE_1.slice(0, 43)}${(Number(NFE_1[43]) + 1) % 10}`;
    expect(await insert('5201500', [], [badKey], 6)).toMatchObject({ code: '23514', constraint: 'fiscal_manifest_unloadings_keys_check' });
    expect(await insert('5201500', [], [CTE_1], 7)).toMatchObject({ code: '23514', constraint: 'fiscal_manifest_unloadings_keys_check' });
    expect((await insert('5300108', [], [NFE_2], 8))?.hint).toBe('DZ23_FISCAL_MANIFEST_UNLOADING_UF');
    expect(await insert('5201500', [], [NFE_2], 9)).toBeNull();
    expect((await asApp(a, () => pgFailure(app.query('DELETE FROM fiscal_manifest_unloadings WHERE manifest_id = $1', [manifest.id]))))?.code).toBe('42501');
    expect(await pgFailure(admin.query("UPDATE fiscal_manifest_drivers SET created_by = 'x' WHERE manifest_id = $1", [manifest.id]))).not.toBeNull();
  });

  it('ponta a ponta: MDF-e autorizado trava o manifesto; inclusão de condutor e encerramento com protocolo; alerta só enquanto aberto, um por dia', async () => {
    now = new Date('2026-12-10T15:00:00.000Z');
    const { tractor, driver } = await seedFleet(a, 'INT4D56', '98765432100');
    const extra = (await new DriverService({ backend: fleetOf(), clock }).create(fleetCtx(a), { idempotencyKey: key(), name: 'Condutor Extra SINTETICO', cpf: '39053344705' })).driver;
    const manifests = backend();
    const service = new ManifestService({ backend: manifests, clock });
    const { manifest } = await service.create(manifestCtx(a), { ...carga(a, { tractor: tractor.id, driver: driver.id }), idempotencyKey: key() });
    const provider = new FakeMdfeProvider();
    const providers = fakeResolver(provider);
    const documents = postgresFiscalIssuanceBackend(database);
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: documents, origins: createMdfeOriginReader(manifests), composer: createMdfeDocumentComposer(), calculations: new PostgresTaxCalculationRepository(),
      providers, quota: fakeQuota(), clock,
    });
    const preview = await previewMdfeIssue(manifests, manifestCtx(a), manifest.id);
    const { document } = await issuance.issue(fiscalCtx(a), {
      origin: preview.origin, type: 'mdfe', establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: key(),
    });
    expect(document.status).toBe('autorizada');
    const sent = provider.issued.at(-1)!.document as { documento: { infModal: { rodo: { veicTracao: { condutor: unknown } } }; tot: unknown } };
    expect(sent.documento.infModal.rodo.veicTracao.condutor).toEqual([{ xNome: 'Condutor SINTETICO', CPF: '98765432100' }]);
    expect(sent.documento.tot).toMatchObject({ qNFe: 2, qCarga_dec: '1500.2500' });
    // O snapshot do cálculo não guarda CPF.
    const calc = await admin.query<{ r: unknown }>('SELECT row_to_json(c) AS r FROM fiscal_tax_calculations AS c WHERE c.id = $1', [document.calculationId]);
    expect(calc.rows).toHaveLength(1);
    expect(JSON.stringify(calc.rows)).not.toContain('98765432100');
    // Trava: serviço e gatilho.
    expect((await service.get(manifestCtx(a), manifest.id)).status).toBe('emitido');
    expect((await rejection(service.update(manifestCtx(a), manifest.id, { factDate: '2026-12-11', expectedRowVersion: 1 }, key())))?.code).toBe('FISCAL_ORIGIN_LOCKED');
    const direct = await asApp(a, () => pgFailure(app.query("UPDATE fiscal_manifests SET fact_date = '2026-12-11', row_version = row_version + 1 WHERE id = $1", [manifest.id])));
    expect(direct?.hint).toBe('DZ23_FISCAL_ORIGIN_LOCKED');

    now = new Date('2026-12-11T13:00:00.000Z');
    const events = new MdfeEventsService({ backend: documents, manifests, providers, clock });
    const driverPreview = await events.previewAddDriver(fiscalCtx(a), document.id, { driverId: extra.id });
    const added = await events.addDriver(fiscalCtx(a), document.id, { driverId: extra.id, previewHash: driverPreview.previewHash, idempotencyKey: key() });
    expect(added.event).toMatchObject({ kind: 'inclusao_condutor', result: 'registrado' });
    const rows = await admin.query<{ source: string; driver_id: string; fiscal_document_id: string | null }>(
      'SELECT source, driver_id::text AS driver_id, fiscal_document_id::text AS fiscal_document_id FROM fiscal_manifest_drivers WHERE manifest_id = $1 ORDER BY position', [manifest.id]);
    expect(rows.rows).toEqual([
      { source: 'manifesto', driver_id: driver.id, fiscal_document_id: null },
      { source: 'evento', driver_id: extra.id, fiscal_document_id: document.id },
    ]);
    const eventMessages = await admin.query<{ message: string | null }>('SELECT message FROM fiscal_document_events WHERE document_id = $1', [document.id]);
    expect(JSON.stringify(eventMessages.rows)).not.toContain('39053344705');

    // Aberto há 2 dias: um alerta hoje; a 2ª rodada do mesmo dia não duplica.
    const scan = (at: string, today: string) => scanOpenManifests({ backend: documents, manifests }, { tenantId: a.tenantId, companyId: a.companyId }, new Date(at), today);
    expect(await scan('2026-12-12T16:00:00.000Z', '2026-12-12')).toEqual({ open: 1, alerted: 1, source: 'dz23' });
    expect(await scan('2026-12-12T18:00:00.000Z', '2026-12-12')).toEqual({ open: 1, alerted: 0, source: 'dz23' });
    const seenByB = await asApp(b, async () => (await app.query('SELECT count(*)::int AS total FROM fiscal_manifest_open_alerts')).rows[0]);
    expect(seenByB).toEqual({ total: 0 });

    const closePreview = await events.previewClose(fiscalCtx(a), document.id, { uf: 'GO', cityIbge: APARECIDA, closedOn: '2026-12-11' });
    const closed = await events.close(fiscalCtx(a), document.id, { uf: 'GO', cityIbge: APARECIDA, closedOn: '2026-12-11', previewHash: closePreview.previewHash, idempotencyKey: key() });
    expect(closed.closure.state).toBe('encerrado');
    expect(closed.closure.protocol).toMatch(/^\d{15}$/u);
    expect(await scan('2026-12-13T16:00:00.000Z', '2026-12-13')).toEqual({ open: 0, alerted: 0, source: 'dz23' });
    const alerts = await admin.query<{ alert_date: string; open_days: number }>(
      'SELECT alert_date::text AS alert_date, open_days FROM fiscal_manifest_open_alerts WHERE fiscal_document_id = $1', [document.id]);
    expect(alerts.rows).toEqual([{ alert_date: '2026-12-12', open_days: 2 }]);
  });

  it('F4-FIX-DS-C (C-03): clique duplo no encerramento (dois pedidos juntos, mesma chave) chama o emissor uma vez; o outro é repetição', async () => {
    now = new Date();
    const { tractor, driver } = await seedFleet(a, 'INT7G89', '71428793860');
    const manifests = backend();
    const { manifest } = await new ManifestService({ backend: manifests, clock }).create(manifestCtx(a), { ...carga(a, { tractor: tractor.id, driver: driver.id }), idempotencyKey: key() });
    const provider = new FakeMdfeProvider();
    const providers = fakeResolver(provider);
    const documents = postgresFiscalIssuanceBackend(database);
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: documents, origins: createMdfeOriginReader(manifests), composer: createMdfeDocumentComposer(), calculations: new PostgresTaxCalculationRepository(),
      providers, quota: fakeQuota(), clock,
    });
    const preview = await previewMdfeIssue(manifests, manifestCtx(a), manifest.id);
    const { document } = await issuance.issue(fiscalCtx(a), { origin: preview.origin, type: 'mdfe', establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: key() });
    const events = new MdfeEventsService({ backend: documents, manifests, providers, clock });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(now);
    const closeInput = { uf: 'GO', cityIbge: APARECIDA, closedOn: today };
    const closePreview = await events.previewClose(fiscalCtx(a), document.id, closeInput);
    const input = { ...closeInput, previewHash: closePreview.previewHash, idempotencyKey: key() };
    // O emissor responde processando na 1ª chamada: o evento fica pendente para a rotina (C-07) confirmar depois.
    provider.eventScript = (kind, call) => (call === 1 ? { status: 'processando', raw: { estado: 'processando' } } : registeredEvent(kind));
    const results = await Promise.allSettled([events.close(fiscalCtx(a), document.id, input), events.close(fiscalCtx(a), document.id, input)]);
    expect(results.map((result) => result.status), JSON.stringify(results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'ok'))))
      .toEqual(['fulfilled', 'fulfilled']);
    expect(provider.events.filter((event) => event.kind === 'encerramento')).toHaveLength(1);
    const values = results.map((result) => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof events.close>>>).value);
    expect(values.map((value) => value.replayed).sort()).toEqual([false, true]);
    // C-07 no banco: uma consulta acha só o MDF-e com evento pendente; a rotina confirma e ele sai da lista.
    const pendingOf = () => manifests.transaction(a, (tx) => manifests.repository.mdfesWithPendingEvents(tx, a, 50));
    expect(await pendingOf()).toEqual([document.id]);
    const report = await events.reconcilePending({ tenantId: a.tenantId, companyId: a.companyId }, { audit: async () => undefined });
    expect(report).toEqual({ processed: 1, registered: 1, failed: 0 });
    expect(await pendingOf()).toEqual([]);
    expect(provider.events.filter((event) => event.kind === 'encerramento').map((event) => event.idempotencyKey)).toEqual([provider.events[0]!.idempotencyKey, provider.events[0]!.idempotencyKey]);
    const stored = await admin.query<{ result: string }>("SELECT result FROM fiscal_document_events WHERE document_id = $1 AND kind = 'encerramento' ORDER BY sequence", [document.id]);
    expect(stored.rows.map((row) => row.result)).toEqual(['processando', 'processando', 'registrado']);
    expect((await events.status(fiscalCtx(a), document.id)).closure.state).toBe('encerrado');
  });

  it('achado 8 (Codex, TRADUTOR-2): reserva vencida + dois pedidos repetidos juntos (mesma chave) → um retoma com a MESMA chave no emissor, o outro é repetição', async () => {
    now = new Date();
    const { tractor, driver } = await seedFleet(a, 'INT8H90', '48392017650');
    const manifests = backend();
    const { manifest } = await new ManifestService({ backend: manifests, clock }).create(manifestCtx(a), { ...carga(a, { tractor: tractor.id, driver: driver.id }), idempotencyKey: key() });
    const provider = new FakeMdfeProvider();
    const providers = fakeResolver(provider);
    const documents = postgresFiscalIssuanceBackend(database);
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: documents, origins: createMdfeOriginReader(manifests), composer: createMdfeDocumentComposer(), calculations: new PostgresTaxCalculationRepository(),
      providers, quota: fakeQuota(), clock,
    });
    const preview = await previewMdfeIssue(manifests, manifestCtx(a), manifest.id);
    const { document } = await issuance.issue(fiscalCtx(a), { origin: preview.origin, type: 'mdfe', establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: key() });
    const events = new MdfeEventsService({ backend: documents, manifests, providers, clock });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(now);
    const closeInput = { uf: 'GO', cityIbge: APARECIDA, closedOn: today };
    const closePreview = await events.previewClose(fiscalCtx(a), document.id, closeInput);
    const input = { ...closeInput, previewHash: closePreview.previewHash, idempotencyKey: key() };
    // 1ª chamada: a reserva é gravada e a conexão cai antes da resposta do emissor (nada gravado além da reserva).
    provider.eventScript = (kind, call) => {
      if (call === 1) throw new Error('conexão caiu antes da resposta SINTETICO');
      return registeredEvent(kind);
    };
    await expect(events.close(fiscalCtx(a), document.id, input)).rejects.toThrow('conexão caiu');
    // Dentro do prazo, a repetição não reenvia.
    expect((await events.close(fiscalCtx(a), document.id, input)).replayed).toBe(true);
    expect(provider.events.filter((event) => event.kind === 'encerramento')).toHaveLength(1);
    // 3 minutos depois (reserva vencida), dois pedidos repetidos ao mesmo tempo.
    now = new Date(now.getTime() + 3 * 60 * 1000);
    const results = await Promise.allSettled([events.close(fiscalCtx(a), document.id, input), events.close(fiscalCtx(a), document.id, input)]);
    expect(results.map((result) => result.status), JSON.stringify(results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'ok'))))
      .toEqual(['fulfilled', 'fulfilled']);
    const sent = provider.events.filter((event) => event.kind === 'encerramento');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    const values = results.map((result) => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof events.close>>>).value);
    expect(values.map((value) => value.replayed).sort()).toEqual([false, true]);
    const stored = await admin.query<{ result: string }>("SELECT result FROM fiscal_document_events WHERE document_id = $1 AND kind = 'encerramento' ORDER BY sequence", [document.id]);
    expect(stored.rows.map((row) => row.result)).toEqual(['processando', 'processando', 'registrado']);
    expect((await events.status(fiscalCtx(a), document.id)).closure.state).toBe('encerrado');
    expect((await events.reconcilePending({ tenantId: a.tenantId, companyId: a.companyId }, { audit: async () => undefined })).processed).toBe(0);
  });

  it('carregamento posterior no Postgres: guarda F21/F27, inclusão de DF-e (110115) só com protocolo, encerramento depois', async () => {
    now = new Date('2026-12-10T15:00:00.000Z');
    const { tractor, driver } = await seedFleet(a, 'INT5E67', '26144563814');
    const manifests = backend();
    const service = new ManifestService({ backend: manifests, clock });
    const later = (overrides: Partial<ManifestInput> = {}) => carga(a, { tractor: tractor.id, driver: driver.id }, {
      laterLoading: true, loadingCities: [GOIANIA], unloading: [{ cityIbge: GOIANIA, cteKeys: [], nfeKeys: [] }], ...overrides,
    });
    const { manifest } = await service.create(manifestCtx(a), { ...later(), idempotencyKey: key() });
    expect(manifest.laterLoading).toBe(true);
    // O banco confere de novo: com carregamento posterior, nada de documento nem segundo município (F21/F27).
    const insert = (city: string, nfes: string[], position: number) => asApp(a, () => pgFailure(app.query(`INSERT INTO fiscal_manifest_unloadings
        (tenant_id, company_id, manifest_id, manifest_version, position, city_ibge, cte_keys, nfe_keys, created_by) VALUES ($1, $2, $3, 1, $4, $5, '{}', $6, 'teste-m3')`,
    [a.tenantId, a.companyId, manifest.id, position, city, nfes])));
    expect((await insert(APARECIDA, [], 5))?.hint).toBe('DZ23_FISCAL_MANIFEST_LATER_LOADING');
    const wrongType = await asApp(a, () => pgFailure(app.query(
      "UPDATE fiscal_manifests SET emitter_type = 'prestador_servico', row_version = row_version + 1 WHERE id = $1", [manifest.id])));
    expect(wrongType).toMatchObject({ code: '23514', constraint: 'fiscal_manifests_later_loading_check' });

    const provider = new FakeMdfeProvider();
    const providers = fakeResolver(provider);
    const documents = postgresFiscalIssuanceBackend(database);
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: documents, origins: createMdfeOriginReader(manifests), composer: createMdfeDocumentComposer(), calculations: new PostgresTaxCalculationRepository(),
      providers, quota: fakeQuota(), clock,
    });
    const preview = await previewMdfeIssue(manifests, manifestCtx(a), manifest.id);
    const { document } = await issuance.issue(fiscalCtx(a), {
      origin: preview.origin, type: 'mdfe', establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: key(),
    });
    expect((provider.issued.at(-1)!.document as { documento: { ide: { indCarregaPosterior: string } } }).documento.ide.indCarregaPosterior).toBe('1');
    now = new Date('2026-12-11T13:00:00.000Z');
    const events = new MdfeEventsService({ backend: documents, manifests, providers, clock });
    const close = { uf: 'GO', cityIbge: GOIANIA, closedOn: '2026-12-11' };
    expect((await rejection(events.previewClose(fiscalCtx(a), document.id, close)))?.code).toBe('MDFE_CLOSE_WITHOUT_DFE');
    const input = { loadingCityIbge: APARECIDA, cityIbge: GOIANIA, keys: [NFE_1, NFE_2] };
    const dfePreview = await events.previewAddDocuments(fiscalCtx(a), document.id, input);
    const added = await events.addDocuments(fiscalCtx(a), document.id, { ...input, previewHash: dfePreview.previewHash, idempotencyKey: key() });
    expect(added.event).toMatchObject({ kind: 'inclusao_dfe', result: 'registrado' });
    const rows = await admin.query<{ loading_city_ibge: string; unloading_city_ibge: string; nfe_keys: string[] }>(
      'SELECT loading_city_ibge, unloading_city_ibge, nfe_keys FROM fiscal_manifest_dfe_inclusions WHERE fiscal_document_id = $1', [document.id]);
    expect(rows.rows).toEqual([{ loading_city_ibge: APARECIDA, unloading_city_ibge: GOIANIA, nfe_keys: [NFE_1, NFE_2] }]);
    expect((await events.status(fiscalCtx(a), document.id)).includedDocuments.map((item) => item.keys)).toEqual([[NFE_1, NFE_2]]);
    // Só-inserção, e B não vê.
    expect((await asApp(a, () => pgFailure(app.query('DELETE FROM fiscal_manifest_dfe_inclusions WHERE fiscal_document_id = $1', [document.id]))))?.code).toBe('42501');
    const seenByB = await asApp(b, async () => (await app.query('SELECT count(*)::int AS total FROM fiscal_manifest_dfe_inclusions')).rows[0]);
    expect(seenByB).toEqual({ total: 0 });
    const closePreview = await events.previewClose(fiscalCtx(a), document.id, close);
    const closed = await events.close(fiscalCtx(a), document.id, { ...close, previewHash: closePreview.previewHash, idempotencyKey: key() });
    expect(closed.closure.state).toBe('encerrado');
  });
});