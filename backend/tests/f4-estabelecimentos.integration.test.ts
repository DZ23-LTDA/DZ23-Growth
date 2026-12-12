import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { EstablishmentError, EstablishmentService, postgresEstablishmentBackend } from '../api/src/establishments/index.js';
import { normalizeCnpj } from '../shared/src/cnpj.js';
import { validEnv } from './helpers/env.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { EstablishmentActorContext } from '../api/src/establishments/index.js';

/*
 * F4-A3 no Postgres real (banco descartável dz23_f4_a3, migrações até a 20261210000200):
 *   - backfill: uma "Matriz" por empresa com CNPJ, IE, IM, município, UF e endereço de company_settings e o fuso de
 *     companies.timezone; empresa sem CNPJ válido não ganha estabelecimento e entra em legacy_migration_reports;
 *   - RLS: a empresa B não lê nem grava linha da A como dz23_app; sem DELETE; colunas fixas não mudam;
 *   - o banco recusa segunda matriz, CNPJ inválido, matriz inativa e fuso inválido;
 *   - a regra do CNPJ no banco é a mesma do TS (NTC 2025.001);
 *   - serviço com o backend Postgres: cria, lista, usa o fuso da empresa e trava o CNPJ depois da primeira nota.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const MIGRATION = '20261210000200';
const down = readFileSync(new URL(`../api/src/database/migration/scripts/down/${MIGRATION}_f4_estabelecimentos.sql`, import.meta.url), 'utf8');

describeWithDatabase('F4-A3: estabelecimentos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;

  type Settings = Partial<Record<'cnpj' | 'state_registration' | 'municipal_registration' | 'municipality_code' | 'state' | 'address'
    | 'address_number' | 'neighborhood' | 'postal_code' | 'complement', string | null>>;

  async function company(options: { timeZone?: string; settings?: Settings | null } = {}): Promise<{ tenantId: string; companyId: string }> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-A3', 'active')",
      [scope.companyId, scope.tenantId, `company-f4a3-${scope.companyId}`]);
    if (options.timeZone) await admin.query('UPDATE companies SET timezone = $1 WHERE id = $2', [options.timeZone, scope.companyId]);
    if (options.settings !== null) {
      const settings = options.settings ?? {};
      const columns = Object.keys(settings);
      await admin.query(
        `INSERT INTO company_settings (id, tenant_id, company_id${columns.map((column) => `, ${column}`).join('')})
         VALUES ($1, $2, $3${columns.map((_, index) => `, $${index + 4}`).join('')})`,
        [randomUUID(), scope.tenantId, scope.companyId, ...columns.map((column) => settings[column as keyof Settings])],
      );
    }
    return scope;
  }

  const backfill = async () => Number((await admin.query<{ created: number }>(
    'SELECT dz23_private.f4_a3_backfill_establishments($1) AS created', [tenantId],
  )).rows[0]!.created);

  /** dz23_app no escopo da empresa, numa transação desfeita no fim (ou confirmada com `commit`). */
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

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null, (failure: { code?: string; constraint?: string }) => ({ code: failure.code, constraint: failure.constraint }));

  async function insertAsMigrator(scope: { tenantId: string; companyId: string }, values: Record<string, unknown>) {
    const row = { name: 'Unidade SINTETICO', is_head_office: false, time_zone: 'America/Sao_Paulo', created_by: 'teste:f4-a3', ...values };
    const columns = Object.keys(row);
    return admin.query(
      `INSERT INTO company_establishments (tenant_id, company_id, ${columns.join(', ')}) VALUES ($1, $2, ${columns.map((_, index) => `$${index + 3}`).join(', ')}) RETURNING id`,
      [scope.tenantId, scope.companyId, ...Object.values(row)],
    );
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-A3', 'active')", [tenantId, `tenant-f4a3-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1::uuid', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM legacy_migration_reports WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('BEGIN');
    try {
      const { rows } = await admin.query<{ target: string; trigger: string }>(`
        SELECT format('%I.%I', n.nspname, c.relname) AS target, quote_ident(t.tgname) AS trigger
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE p.proname = 'reject_audit_mutation' AND NOT t.tgisinternal AND c.relname = 'audit_trail'`);
      for (const row of rows) await admin.query(`ALTER TABLE ${row.target} DISABLE TRIGGER ${row.trigger}`);
      await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]);
      for (const row of rows) await admin.query(`ALTER TABLE ${row.target} ENABLE TRIGGER ${row.trigger}`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  it('backfill cria uma matriz por empresa com o CNPJ e o fuso da empresa', async () => {
    const full = await company({
      timeZone: 'America/Manaus',
      settings: {
        cnpj: '12.345.678/0001-95', state_registration: '04.123.456-1', municipal_registration: 'IM-SINTETICO', municipality_code: '1302603',
        state: 'am', address: 'Rua SINTETICO', address_number: '10', neighborhood: 'Centro', postal_code: '69005-000', complement: 'Sala 1',
      },
    });
    const alfa = await company({ settings: { cnpj: '12.abc.345/01de-35', state: 'São Paulo', municipality_code: '1302603' } });
    expect(await backfill()).toBeGreaterThanOrEqual(2);

    const { rows } = await admin.query('SELECT * FROM company_establishments WHERE tenant_id = $1 AND company_id = ANY($2::text[]) ORDER BY cnpj',
      [tenantId, [full.companyId, alfa.companyId]]);
    expect(rows).toHaveLength(2);
    const [matriz, alfaMatriz] = rows as Array<Record<string, unknown>>;
    expect(matriz).toMatchObject({
      company_id: full.companyId, is_head_office: true, name: 'Matriz', cnpj: '12345678000195', state_registration: '041234561',
      state_registration_uf: 'AM', municipal_registration: 'IM-SINTETICO', city_ibge: '1302603', uf: 'AM', street: 'Rua SINTETICO',
      address_number: '10', district: 'Centro', postal_code: '69005000', complement: 'Sala 1', time_zone: 'America/Manaus', active: true,
      legacy_source: 'company_settings', created_by: 'system:migracao-f4-a3',
    });
    // UF por extenso não é sigla: fica em branco; município de outra UF não é aceito sem UF conferida.
    expect(alfaMatriz).toMatchObject({ company_id: alfa.companyId, cnpj: '12ABC34501DE35', uf: null, city_ibge: null, time_zone: 'America/Sao_Paulo' });
    const audit = await admin.query("SELECT count(*)::int AS n FROM audit_trail WHERE tenant_id = $1 AND action = 'fiscal_setup.establishment.backfill'", [tenantId]);
    expect(audit.rows[0].n).toBe(2);
    const warnings = await admin.query('SELECT warnings FROM legacy_migration_reports WHERE company_id = $1 AND migration = $2', [alfa.companyId, MIGRATION]);
    expect(JSON.stringify(warnings.rows[0]?.warnings ?? [])).toContain('UF_INVALIDA');
  });

  it('empresa sem CNPJ válido entra no relatório e não ganha estabelecimento', async () => {
    const invalid = await company({ settings: { cnpj: '12.345.678/0001-96' } });
    const blank = await company({ settings: { cnpj: null } });
    const withoutSettings = await company({ settings: null });
    await backfill();
    for (const [scope, reason] of [[invalid, 'CNPJ_INVALIDO'], [blank, 'CNPJ_AUSENTE'], [withoutSettings, 'CNPJ_AUSENTE']] as const) {
      const established = await admin.query('SELECT count(*)::int AS n FROM company_establishments WHERE company_id = $1', [scope.companyId]);
      expect(established.rows[0].n, reason).toBe(0);
      const report = await admin.query('SELECT not_migrated, not_migrated_count FROM legacy_migration_reports WHERE company_id = $1 AND migration = $2',
        [scope.companyId, MIGRATION]);
      expect(report.rows[0], reason).toMatchObject({ not_migrated_count: 1, not_migrated: [{ resource: 'company_establishments', reason }] });
      expect(JSON.stringify(report.rows[0].not_migrated)).not.toContain('12.345.678');
    }
    // De novo: idempotente (nada duplica).
    const before = await admin.query('SELECT count(*)::int AS n FROM company_establishments WHERE tenant_id = $1', [tenantId]);
    expect(await backfill()).toBe(0);
    const after = await admin.query('SELECT count(*)::int AS n FROM company_establishments WHERE tenant_id = $1', [tenantId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('empresa B não lê nem grava estabelecimento da A como dz23_app; sem DELETE; colunas fixas não mudam', async () => {
    const a = await company({ settings: { cnpj: '98.765.432/0001-98' } });
    const b = await company({ settings: { cnpj: '11.222.333/0001-81' } });
    await backfill();
    const idA = (await admin.query('SELECT id FROM company_establishments WHERE company_id = $1', [a.companyId])).rows[0].id as string;
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);

    await asApp(b, async () => {
      expect((await app.query('SELECT id FROM company_establishments WHERE id = $1', [idA])).rowCount).toBe(0);
      expect((await app.query("UPDATE company_establishments SET name = 'Invadido' WHERE id = $1", [idA])).rowCount).toBe(0);
    });
    expect(await asApp(b, () => pgFailure(app.query(
      "INSERT INTO company_establishments (tenant_id, company_id, name, cnpj, time_zone, created_by) VALUES ($1, $2, 'X', '12345678000276', 'America/Sao_Paulo', 'teste')",
      [a.tenantId, a.companyId],
    )))).toMatchObject({ code: '42501' });
    await asApp(a, async () => {
      expect((await app.query('SELECT name FROM company_establishments WHERE id = $1', [idA])).rows).toEqual([{ name: 'Matriz' }]);
    });
    expect(await asApp(a, () => pgFailure(app.query('DELETE FROM company_establishments WHERE id = $1', [idA])))).toMatchObject({ code: '42501' });
    expect(await asApp(a, () => pgFailure(app.query('UPDATE company_establishments SET is_head_office = false WHERE id = $1', [idA])))).toMatchObject({ code: '42501' });
    expect(await asApp(a, () => pgFailure(app.query("UPDATE company_establishments SET company_id = 'outra' WHERE id = $1", [idA])))).toMatchObject({ code: '42501' });
    // Nem o dono da tabela muda a chave (gatilho).
    expect(await pgFailure(admin.query("UPDATE company_establishments SET created_by = 'outro' WHERE id = $1", [idA]))).toMatchObject({ code: '42501' });
  });

  it('o banco recusa segunda matriz, CNPJ inválido, matriz inativa, fuso inválido e CNPJ repetido na empresa', async () => {
    const scope = await company({ settings: { cnpj: '44.555.666/0001-81' } });
    await backfill();
    expect(await pgFailure(insertAsMigrator(scope, { is_head_office: true, cnpj: '44555666000262' })))
      .toMatchObject({ code: '23505', constraint: 'company_establishments_head_office_key' });
    expect(await pgFailure(insertAsMigrator(scope, { cnpj: '44.555.666/0002-62' })))
      .toMatchObject({ code: '23514', constraint: 'company_establishments_cnpj_check' });
    expect(await pgFailure(insertAsMigrator(scope, { cnpj: '44555666000263' })))
      .toMatchObject({ code: '23514', constraint: 'company_establishments_cnpj_check' });
    expect(await pgFailure(insertAsMigrator(scope, { cnpj: '44555666000262', time_zone: 'BRT' })))
      .toMatchObject({ code: '23514', constraint: 'company_establishments_time_zone_check' });
    expect(await pgFailure(insertAsMigrator(scope, { cnpj: '44555666000181' })))
      .toMatchObject({ code: '23505', constraint: 'company_establishments_cnpj_key' });
    const matriz = (await admin.query('SELECT id FROM company_establishments WHERE company_id = $1 AND is_head_office', [scope.companyId])).rows[0].id;
    expect(await pgFailure(admin.query('UPDATE company_establishments SET active = false WHERE id = $1', [matriz])))
      .toMatchObject({ code: '23514', constraint: 'company_establishments_head_office_active_check' });
  });

  it('a regra do CNPJ no banco é a mesma do TS (numérico e alfanumérico)', async () => {
    const samples = ['12.345.678/0001-95', '12345678000196', '12.abc.345/01de-35', '12ABC345000269', '12ABC34501DEAB', '00000000000000',
      '00.000.000/0001-91', 'AAAAAAAAAAAA00', '', '1234567800019', '12ABC34501DE35 ', 'ZZZZZZZZZZZZ00'];
    for (const sample of samples) {
      const { rows } = await admin.query('SELECT dz23_private.f4_cnpj_normalized($1) AS value', [sample]);
      expect(rows[0].value, sample).toBe(normalizeCnpj(sample));
    }
    // dz23_app executa (o CHECK roda com o papel de quem grava).
    expect((await app.query('SELECT dz23_private.f4_cnpj_normalized($1) AS value', ['12ABC34501DE35'])).rows[0].value).toBe('12ABC34501DE35');
  });

  it('serviço no Postgres: cria filial com o fuso da empresa e trava o CNPJ da matriz depois da primeira nota', async () => {
    const scope = await company({ timeZone: 'America/Rio_Branco', settings: { cnpj: '77.888.999/0001-81' } });
    await backfill();
    const service = new EstablishmentService(postgresEstablishmentBackend(database));
    const events: AuditEvent[] = [];
    const ctx: EstablishmentActorContext = { scope, actorId: 'dono-sintetico', audit: async (event) => { events.push(event); } };

    const matriz = await service.headOffice(scope);
    expect(matriz).toMatchObject({ cnpj: '77888999000181', timeZone: 'America/Rio_Branco', missingFiscalData: ['cityIbge', 'uf', 'street', 'number', 'district', 'postalCode'] });
    const filial = await service.create(ctx, {
      name: 'Filial SINTETICO', cnpj: '77.888.999/0002-62', isHeadOffice: false, stateRegistration: 'ISENTO', municipalRegistration: null,
      cityIbge: '1200401', uf: 'AC', address: { street: 'Rua SINTETICO', number: '1', district: 'Centro', postalCode: '69900000', complement: null },
    }, 'chave-integracao-a3-filial-0001');
    expect(filial).toMatchObject({ timeZone: 'America/Rio_Branco', isHeadOffice: false, stateRegistrationUf: 'AC', missingFiscalData: [] });
    expect((await service.list(scope)).map((item) => item.id).sort()).toEqual([matriz.id, filial.id].sort());

    // Antes da nota: alterar a matriz reenviando o mesmo CNPJ (com ou sem máscara) passa.
    expect((await service.update(ctx, matriz.id, { cnpj: '77888999000181', name: 'Matriz SINTETICO' })).name).toBe('Matriz SINTETICO');
    // F4-L1: nota antiga (de antes do corte do caminho antigo): só o migrador grava, com o gatilho do corte desligado na transação.
    await asPreCutLegacy(admin, () => admin.query(
      `INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status,
         provider_http_status, created_by, created_at, updated_at)
       VALUES ($1, $2::uuid, $3::uuid, 'nfe', 'SINTETICOA3', repeat('a', 64), repeat('b', 64), 'processando_autorizacao', 202, 'teste:f4-a3', now(), now())`,
      [randomUUID(), scope.tenantId, scope.companyId],
    ));
    const locked = await service.update(ctx, matriz.id, { cnpj: '12ABC34501DE35' }).then(() => null, (error: unknown) => error);
    expect(locked).toBeInstanceOf(EstablishmentError);
    expect((locked as EstablishmentError).code).toBe('ESTABLISHMENT_CNPJ_LOCKED');
    expect(events.map((event) => event.action)).toEqual(['fiscal_setup.establishment.create', 'fiscal_setup.establishment.update']);
  });

  it('down/ recusa (e não muda nada) enquanto houver estabelecimento cadastrado ou alterado pela API', async () => {
    // Os testes anteriores deixaram filial criada pela API e matriz alterada: o down precisa recusar.
    const api = await admin.query('SELECT count(*)::int AS n FROM company_establishments WHERE tenant_id = $1 AND legacy_source IS NULL', [tenantId]);
    expect(api.rows[0].n).toBeGreaterThan(0);
    await admin.query('BEGIN');
    try {
      const failure = await admin.query(down).then(() => null, (error: { message?: string }) => error.message ?? 'erro sem mensagem');
      expect(failure).toContain('DZ23_F4_ESTABELECIMENTOS_DOWN_HAS_ROWS');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await admin.query("SELECT to_regclass('public.company_establishments') IS NOT NULL AS present").then((result) => result.rows[0].present)).toBe(true);
  });
});
