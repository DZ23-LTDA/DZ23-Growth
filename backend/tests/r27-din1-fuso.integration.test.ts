import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { CompanySettingsRepository } from '../api/src/companies/settings/company-settings.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinancePeriodService, postgresFinancePeriodBackend } from '../api/src/finance/period-lock/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { PeriodAction } from '../api/src/finance/period-lock/index.js';

/*
 * R27 DIN-1 (R-DIN-08), Postgres real: com mês fechado no financeiro, o fuso da empresa não troca por nenhum caminho (rota da empresa, sessão
 * da administração master e gravação direta), e a troca não corre contra um fechamento. O banco só fecha mês terminado no relógio real:
 * dezembro de 2025. Dados SINTETICO.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MANAGER = 'pessoa-da-empresa';
const MASTER = 'pessoa-da-plataforma';
const OWNER = { profileId: 'p', profileName: 'Perfil SINTETICO', isOwner: true, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: [] } as unknown as EffectiveAccess;
const SAO_PAULO = 'America/Sao_Paulo';
const MANAUS = 'America/Manaus';
type Scope = { tenantId: string; companyId: string };
type Body = { data?: { businessTimezone?: string }; error?: { code: string; message: string } };

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

describeWithDatabase('R27 DIN-1: troca de fuso com mês fechado', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  let database: DatabaseService;
  let settings: CompanySettingsRepository;

  const zoneOf = async (scope: Scope) => (await admin.query<{ timezone: string }>('SELECT timezone FROM companies WHERE id = $1', [scope.companyId])).rows[0]!.timezone;
  const closedThrough = async (scope: Scope) => (await admin.query<{ day: string | null }>('SELECT closed_through::text AS day FROM fin_period_locks WHERE company_id = $1', [scope.companyId])).rows[0]?.day ?? null;
  async function company(): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO DIN-1', 'active')", [companyId, tenantId, `din1-fuso-${companyId}`]);
    return { tenantId, companyId };
  }
  async function change(scope: Scope, action: PeriodAction, to: string | null, options: { now?: Date; inside?: () => Promise<void> } = {}) {
    const periods = new FinancePeriodService(postgresFinancePeriodBackend(database), () => options.now ?? new Date('2026-01-10T15:00:00.000Z'));
    const { previewHash } = await periods.preview(scope, action, to);
    return periods.change({ scope, actorId: 'gestora', audit: async () => { await options.inside?.(); } }, action,
      { closedThrough: to, previewHash, idempotencyKey: `fuso-${randomUUID()}`, ...(action === 'reabrir' ? { reason: 'Trocar o fuso' } : {}) });
  }
  const save = (scope: Scope, businessTimezone: string, inside?: () => Promise<void>) =>
    settings.upsert({ ...scope, actorId: MANAGER, patch: { businessTimezone }, ...(inside ? { afterWrite: inside } : {}) });
  /** Espera alguém ficar parado na trava do mês desta empresa. */
  const someoneWaits = (scope: Scope) => vi.waitFor(async () => {
    const waiting = await admin.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
      AND ((classid::bigint << 32) | objid::bigint) = dz23_private.fin_period_lock_key($1, $2)`, [scope.tenantId, scope.companyId]);
    expect(waiting.rowCount).toBeGreaterThan(0);
  }, { timeout: 4_000, interval: 25 });

  async function openApp(scope: Scope) {
    const stamp = '2025-12-01T00:00:00.000Z';
    const people = [{ id: MANAGER, tenantRole: 'operator', role: 'manager' }, { id: MASTER, tenantRole: 'platform_owner', role: 'platform_owner' }] as const;
    const context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      companySettingsRepository: settings,
      usersFallbackData: { users: people.map(({ id }) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: 'Pessoa SINTETICO' }, createdAt: stamp, updatedAt: stamp })) },
      companiesFallbackData: { companies: [{ id: scope.companyId, tenantId, slug: `din1-${scope.companyId.slice(0, 8)}`, name: 'Empresa SINTETICO', status: 'active', type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: { tenantMemberships: people.map(({ id, tenantRole }) => ({ actorId: id, tenantId, role: tenantRole, status: 'active' as const })),
        companyMemberships: people.map(({ id, role }) => ({ actorId: id, tenantId, companyId: scope.companyId, role, status: 'active' as const })) },
    });
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => OWNER);
    const issued = Math.floor(Date.now() / 1_000);
    const patch = async (who: typeof MANAGER | typeof MASTER, payload: object) => {
      const role = people.find(({ id }) => id === who)!.role;
      const token = await new SignJWT({ tenantId, role, allowedRoles: [role], allowedCompanyIds: [{ tenantId, companyId: scope.companyId }],
        ...(role === 'platform_owner' ? { isPlatformActor: true, amr: ['webauthn'], auth_time: issued } : {}) }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test')
        .setAudience('dz23-api-test').setSubject(who).setIssuedAt(issued).setExpirationTime(issued + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
      const response = await context.app.inject({ method: 'PATCH', url: `/api/companies/${scope.companyId}/settings`, headers: { authorization: `Bearer ${token}` }, payload });
      return { status: response.statusCode, body: JSON.parse(response.body) as Body };
    };
    return { context, patch };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    settings = new CompanySettingsRepository(database);
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO DIN-1', 'active')", [tenantId, `tenant-din1-fuso-${tenantId}`]);
  }, 60_000);
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('rota: com mês fechado, a empresa e a administração master recebem 409 com o motivo e nada do pedido fica; reabrir tudo libera', async () => {
    const scope = await company();
    await change(scope, 'fechar', '2025-12-31');
    const { context, patch } = await openApp(scope);
    try {
      for (const who of [MANAGER, MASTER] as const) {
        const refused = await patch(who, { tradeName: 'Nome que nao fica', businessTimezone: MANAUS });
        expect(refused, who).toMatchObject({ status: 409, body: { error: { code: 'FINANCE_PERIOD_TIMEZONE_LOCKED' } } });
        expect(refused.body.error!.message).toMatch(/fechado até 31\/12\/2025.*reabra todos os meses/u);
        expect(await zoneOf(scope)).toBe(SAO_PAULO);
        expect((await settings.get(scope))?.tradeName).toBeUndefined();
      }
      // O resto das configurações continua livre, também quando o pedido repete o fuso que já vale.
      expect(await patch(MANAGER, { tradeName: 'Loja SINTETICO', businessTimezone: SAO_PAULO })).toMatchObject({ status: 200 });
      expect((await settings.get(scope))?.tradeName).toBe('Loja SINTETICO');

      await change(scope, 'reabrir', '2025-11-30');
      expect((await patch(MANAGER, { businessTimezone: MANAUS })).status).toBe(409);
      await change(scope, 'reabrir', null);
      expect(await patch(MANAGER, { businessTimezone: MANAUS })).toMatchObject({ status: 200, body: { data: { businessTimezone: MANAUS } } });
      expect(await patch(MASTER, { businessTimezone: SAO_PAULO })).toMatchObject({ status: 200 });
      expect(await zoneOf(scope)).toBe(SAO_PAULO);
    } finally {
      await context.app.close();
    }
  });

  it('gravação direta no banco também é recusada; empresa vizinha sem mês fechado troca à vontade', async () => {
    const closed = await company();
    const neighbour = await company();
    await change(closed, 'fechar', '2025-12-31');
    const direct = (scope: Scope) => admin.query('UPDATE companies SET timezone = $2 WHERE id = $1', [scope.companyId, MANAUS]);
    await expect(direct(closed)).rejects.toMatchObject({ code: '23514', hint: 'DZ23_FINANCE_PERIOD_TIMEZONE_LOCKED' });
    // Quem grava sem a empresa na sessão não enxerga a trava; o banco confere assim mesmo.
    await expect(admin.query("UPDATE companies SET timezone = $2, name = 'Outro nome' WHERE tenant_id = $1", [tenantId, MANAUS])).rejects.toMatchObject({ hint: 'DZ23_FINANCE_PERIOD_TIMEZONE_LOCKED' });
    expect(await zoneOf(neighbour)).toBe(SAO_PAULO);
    await save(neighbour, MANAUS);
    expect([await zoneOf(closed), await zoneOf(neighbour)]).toEqual([SAO_PAULO, MANAUS]);
    await admin.query("UPDATE companies SET name = 'Nome novo SINTETICO', timezone = timezone WHERE id = $1", [closed.companyId]);
  });

  it('fechamento em andamento: a troca espera e é recusada quando ele termina', async () => {
    const scope = await company();
    const [inside, finish] = [gate(), gate()];
    const closing = change(scope, 'fechar', '2025-12-31', { inside: async () => { inside.open(); await finish.opened; } });
    await inside.opened;
    const saving = save(scope, MANAUS).then(() => null, (error: unknown) => error);
    try {
      await someoneWaits(scope);
    } finally {
      finish.open();
      await closing;
    }
    expect(await saving).toMatchObject({ code: 'FINANCE_PERIOD_TIMEZONE_LOCKED', statusCode: 409 });
    expect([await zoneOf(scope), await closedThrough(scope)]).toEqual([SAO_PAULO, '2025-12-31']);
  });

  it('troca em andamento: o fechamento espera e já confere o mês no fuso novo', async () => {
    const scope = await company();
    // 01/01 00:30 em São Paulo, 31/12 23:30 em Manaus: no fuso novo dezembro ainda não terminou.
    const now = new Date('2026-01-01T03:30:00.000Z');
    const [inside, finish] = [gate(), gate()];
    const saving = save(scope, MANAUS, async () => { inside.open(); await finish.opened; });
    await inside.opened;
    const closing = change(scope, 'fechar', '2025-12-31', { now }).then(() => null, (error: unknown) => error);
    try {
      await someoneWaits(scope);
    } finally {
      finish.open();
      await saving;
    }
    expect(await closing).toMatchObject({ code: 'FINANCE_PERIOD_INVALID' });
    expect([await zoneOf(scope), await closedThrough(scope)]).toEqual([MANAUS, null]);
  });
});
