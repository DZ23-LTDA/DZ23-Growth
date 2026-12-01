import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';
import { OnboardingMissionsService } from '../api/src/onboarding-missions/missions.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PoolClient } from 'pg';
import type { MissionId, MissionsResponse } from '../shared/src/onboarding-missions.js';

/*
 * F1-F2 no Postgres real (banco descartável dz23_f1_f2), com o papel da aplicação (dz23_app) e RLS:
 *   - empresa comércio sem nada: 6 a fazer;
 *   - contato de demonstração (data.__demo = true) não conta; contato real conta; apagado não conta;
 *   - serviço (catalogType = service) não conta como produto, e vice-versa;
 *   - venda concluída do PDV, compromisso, compra, equipe (2º membro ou convite) e WhatsApp conectado;
 *   - empresa = razão social + cidade + ramo confirmado;
 *   - risco 1: nada da empresa B conta para a A (mesmo inquilino);
 *   - dispensar grava em onboarding_state.dismissedMissions (sem repetir, sem apagar o resto do jsonb),
 *     restaurar retira; duas dispensas ao mesmo tempo não se perdem; empresa sem configurações ganha a linha.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const companyNoSettings = randomUUID();
const owner = `u-dono-${run}`;

const statusOf = (response: MissionsResponse, id: MissionId) => response.missions.find((mission) => mission.id === id)?.status;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

describeWithDatabase('missões de primeiro uso no banco real com RLS (F1-F2)', () => {
  let fixtures: Pool;
  let database: DatabaseService;
  let service: OnboardingMissionsService;

  const scope = (companyId: string) => ({ tenantId, companyId, businessUnitIds: [] as string[] });
  const actorScope = (companyId: string) => ({ ...scope(companyId), actorId: owner });

  async function withScope<T>(companyId: string, handler: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await fixtures.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await handler(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function record(companyId: string, resource: string, data: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)`,
      [id, tenantId, companyId, resource, JSON.stringify(data), owner],
    );
    return id;
  }

  async function settings(companyId: string, values: { branch?: string | null; confirmed?: boolean; legalName?: string | null; city?: string | null; state?: Record<string, unknown> }) {
    await fixtures.query(
      `INSERT INTO public.company_settings (id, tenant_id, company_id, business_branch, branch_confirmed_at, legal_name, city, onboarding_state)
       VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() ELSE NULL END, $6, $7, $8::jsonb)
       ON CONFLICT (tenant_id, company_id) WHERE deleted_at IS NULL DO UPDATE SET
         business_branch = EXCLUDED.business_branch, branch_confirmed_at = EXCLUDED.branch_confirmed_at,
         legal_name = EXCLUDED.legal_name, city = EXCLUDED.city, onboarding_state = EXCLUDED.onboarding_state`,
      [randomUUID(), tenantId, companyId, values.branch ?? null, values.confirmed ?? false, values.legalName ?? null, values.city ?? null,
        JSON.stringify(values.state ?? {})],
    );
  }

  async function member(companyId: string, userId: string, status: string) {
    await fixtures.query(
      `INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', $5)`,
      [randomUUID(), tenantId, companyId, userId, status],
    );
  }

  async function posSale(companyId: string, status: 'concluida' | 'cancelada') {
    await withScope(companyId, async (client) => {
      const register = randomUUID();
      await client.query(
        `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, operator, status, initial_amount, opened_at)
         VALUES ($1, $2, $3, 'Operador F2', 'fechado', 0, now())`,
        [register, tenantId, companyId],
      );
      await client.query(
        `INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount, subtotal, total, status)
         VALUES ($1, $2, $3, $4, 0, 10, 10, $5)`,
        [randomUUID(), tenantId, companyId, register, status],
      );
    });
  }

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 3 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    service = new OnboardingMissionsService({ repository: new PostgresMissionsRepository(database) });

    await fixtures.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `f2-${run}`, 'Inquilino F2', 'active']);
    await fixtures.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES
         ($1, $4, $5, 'Empresa A F2', 'active'), ($2, $4, $6, 'Empresa B F2', 'active'), ($3, $4, $7, 'Empresa sem config F2', 'active')`,
      [companyA, companyB, companyNoSettings, tenantId, `f2-a-${run}`, `f2-b-${run}`, `f2-c-${run}`],
    );
    await settings(companyA, { branch: 'comercio', confirmed: true, state: { demoBatchId: 'lote-x', outraChave: 1 } });
    await member(companyA, owner, 'active');

    // Empresa B (mesmo inquilino): tudo feito. Nada disto pode contar para a A.
    await settings(companyB, { branch: 'comercio', confirmed: true, legalName: 'B Ltda', city: 'Campinas' });
    await member(companyB, owner, 'active');
    await member(companyB, `u-colega-b-${run}`, 'active');
    await record(companyB, 'contacts', { name: 'Cliente da B' });
    await record(companyB, 'products', { name: 'Produto da B' });
    await posSale(companyB, 'concluida');
    await fixtures.query(
      `INSERT INTO public.evolution_tenant_instances (tenant_id, company_id, instance_name, lifecycle_status, connection_state)
       VALUES ($1, $2, $3, 'ready', 'open')`,
      [tenantId, companyB, `f2-b-${run}`],
    );
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown();
    await fixtures?.end();
  });

  it('empresa comércio sem nada: 6 a fazer (nada da B conta)', async () => {
    const response = await service.list(scope(companyA));
    expect(response.missions.map((mission) => mission.id)).toEqual([
      'empresa', 'equipe', 'primeiro_cliente', 'whatsapp', 'primeiro_produto', 'primeira_venda_caixa',
    ]);
    expect(response.missions.every((mission) => mission.status === 'a_fazer')).toBe(true);
    expect(response).toMatchObject({ done: 0, total: 6 });
    // A própria B vê o progresso dela.
    expect(await service.list(scope(companyB))).toMatchObject({ done: 6, total: 6 });
  });

  it('contato de demonstração e contato apagado não contam; contato real conta', async () => {
    await record(companyA, 'contacts', { name: 'Cliente Exemplo 1', __demo: true, __demoBatchId: 'lote-x' });
    const deleted = await record(companyA, 'contacts', { name: 'Cliente apagado' });
    await fixtures.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [deleted]);
    expect(statusOf(await service.list(scope(companyA)), 'primeiro_cliente')).toBe('a_fazer');

    await record(companyA, 'contacts', { name: 'Cliente de verdade' });
    const response = await service.list(scope(companyA));
    expect(statusOf(response, 'primeiro_cliente')).toBe('feita');
    expect(response).toMatchObject({ done: 1, total: 6 });
  });

  it('serviço não conta como produto; produto de demonstração não conta', async () => {
    await record(companyA, 'products', { name: 'Instalação', catalogType: 'service' });
    await record(companyA, 'products', { name: 'Produto Exemplo', catalogType: 'product', __demo: true });
    expect(statusOf(await service.list(scope(companyA)), 'primeiro_produto')).toBe('a_fazer');

    await record(companyA, 'products', { name: 'Parafuso' });
    expect(statusOf(await service.list(scope(companyA)), 'primeiro_produto')).toBe('feita');
  });

  it('venda cancelada não conta; concluída conta', async () => {
    await posSale(companyA, 'cancelada');
    expect(statusOf(await service.list(scope(companyA)), 'primeira_venda_caixa')).toBe('a_fazer');
    await posSale(companyA, 'concluida');
    expect(statusOf(await service.list(scope(companyA)), 'primeira_venda_caixa')).toBe('feita');
  });

  it('empresa: razão social + cidade + ramo confirmado', async () => {
    await settings(companyA, { branch: 'comercio', confirmed: true, legalName: 'A Comércio Ltda', city: null });
    expect(statusOf(await service.list(scope(companyA)), 'empresa')).toBe('a_fazer');
    await settings(companyA, { branch: 'comercio', confirmed: false, legalName: 'A Comércio Ltda', city: 'São Paulo' });
    // Ramo sem confirmação: só as missões comuns, e "empresa" ainda a fazer.
    const unconfirmed = await service.list(scope(companyA));
    expect(unconfirmed.missions.map((mission) => mission.id)).toEqual(['empresa', 'equipe', 'primeiro_cliente', 'whatsapp']);
    expect(statusOf(unconfirmed, 'empresa')).toBe('a_fazer');
    await settings(companyA, { branch: 'comercio', confirmed: true, legalName: 'A Comércio Ltda', city: 'São Paulo' });
    expect(statusOf(await service.list(scope(companyA)), 'empresa')).toBe('feita');
  });

  it('equipe: convite pendente vencido não conta; pendente válido conta; segundo membro ativo conta', async () => {
    const invite = (status: string, expires: string) => fixtures.query(
      `INSERT INTO public.auth_team_invitations (id, token_hash, tenant_id, company_id, user_id, invited_email_hash, invited_by_user_id, role, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'operator', $8, now() + $9::interval)`,
      [randomUUID(), hash(`${randomUUID()}-t`), tenantId, companyA, randomUUID(), hash(`${randomUUID()}-e`), randomUUID(), status, expires],
    );
    await invite('pending', '-1 day');
    await invite('revoked', '7 days');
    await member(companyA, `u-suspenso-${run}`, 'suspended');
    expect(statusOf(await service.list(scope(companyA)), 'equipe')).toBe('a_fazer');
    await invite('pending', '7 days');
    expect(statusOf(await service.list(scope(companyA)), 'equipe')).toBe('feita');
    await fixtures.query("UPDATE public.auth_team_invitations SET status = 'revoked' WHERE company_id = $1", [companyA]);
    await member(companyA, `u-colega-${run}`, 'active');
    expect(statusOf(await service.list(scope(companyA)), 'equipe')).toBe('feita');
  });

  it('WhatsApp: instância fechada não conta; conexão Meta conectada conta', async () => {
    await fixtures.query(
      `INSERT INTO public.evolution_tenant_instances (tenant_id, company_id, instance_name, lifecycle_status, connection_state)
       VALUES ($1, $2, $3, 'ready', 'close')`,
      [tenantId, companyA, `f2-a-${run}`],
    );
    expect(statusOf(await service.list(scope(companyA)), 'whatsapp')).toBe('a_fazer');
    await fixtures.query(
      `INSERT INTO public.integration_connections (id, tenant_id, company_id, provider_id, credential_envelope, status, last_tested_at)
       VALUES ($1, $2, $3, 'meta_whatsapp', '{}'::jsonb, 'connected', now())`,
      [randomUUID(), tenantId, companyA],
    );
    expect(statusOf(await service.list(scope(companyA)), 'whatsapp')).toBe('feita');
  });

  it('serviços: compromisso e serviço; indústria: compra (demonstração não conta)', async () => {
    await settings(companyA, { branch: 'servicos', confirmed: true, legalName: 'A Comércio Ltda', city: 'São Paulo' });
    await record(companyA, 'calendar', { title: 'Visita exemplo', __demo: true });
    let response = await service.list(scope(companyA));
    expect(statusOf(response, 'primeiro_compromisso')).toBe('a_fazer');
    expect(statusOf(response, 'primeiro_servico')).toBe('feita');
    await record(companyA, 'calendar', { title: 'Visita ao cliente' });
    expect(statusOf(await service.list(scope(companyA)), 'primeiro_compromisso')).toBe('feita');

    await settings(companyA, { branch: 'industria', confirmed: true, legalName: 'A Comércio Ltda', city: 'São Paulo' });
    expect(statusOf(await service.list(scope(companyA)), 'primeira_compra')).toBe('a_fazer');
    await record(companyA, 'purchases', { number: 'PC-1' });
    response = await service.list(scope(companyA));
    expect(statusOf(response, 'primeira_compra')).toBe('feita');
    await settings(companyA, { branch: 'comercio', confirmed: true, legalName: 'A Comércio Ltda', city: 'São Paulo', state: { demoBatchId: 'lote-x', outraChave: 1 } });
  });

  it('dispensar grava sem repetir e sem apagar o resto do estado; restaurar retira', async () => {
    await fixtures.query(
      "DELETE FROM public.integration_connections WHERE company_id = $1",
      [companyA],
    );
    const before = await service.list(scope(companyA));
    expect(statusOf(before, 'whatsapp')).toBe('a_fazer');
    const total = before.total;

    const dismissed = await service.dismiss(actorScope(companyA), 'whatsapp');
    await service.dismiss(actorScope(companyA), 'whatsapp');
    expect(statusOf(dismissed, 'whatsapp')).toBe('dispensada');
    expect(dismissed.total).toBe(total - 1);
    const stored = await fixtures.query<{ state: Record<string, unknown>; updated_by: string }>(
      'SELECT onboarding_state AS state, updated_by FROM public.company_settings WHERE company_id = $1 AND deleted_at IS NULL', [companyA],
    );
    expect(stored.rows[0]!.state).toEqual({ demoBatchId: 'lote-x', outraChave: 1, dismissedMissions: ['whatsapp'] });
    expect(stored.rows[0]!.updated_by).toBe(owner);

    const restored = await service.restore(actorScope(companyA), 'whatsapp');
    expect(restored.total).toBe(total);
    const after = await fixtures.query<{ state: Record<string, unknown> }>(
      'SELECT onboarding_state AS state FROM public.company_settings WHERE company_id = $1 AND deleted_at IS NULL', [companyA],
    );
    expect(after.rows[0]!.state).toEqual({ demoBatchId: 'lote-x', outraChave: 1, dismissedMissions: [] });
    // A B não foi tocada.
    const other = await fixtures.query<{ state: Record<string, unknown> }>(
      'SELECT onboarding_state AS state FROM public.company_settings WHERE company_id = $1 AND deleted_at IS NULL', [companyB],
    );
    expect(other.rows[0]!.state).toEqual({});
  });

  it('duas dispensas ao mesmo tempo: as duas ficam', async () => {
    await Promise.all([
      service.dismiss(actorScope(companyA), 'equipe'),
      service.dismiss(actorScope(companyA), 'primeiro_produto'),
      service.dismiss(actorScope(companyA), 'empresa'),
    ]);
    const stored = await fixtures.query<{ dismissed: string[] }>(
      "SELECT onboarding_state -> 'dismissedMissions' AS dismissed FROM public.company_settings WHERE company_id = $1 AND deleted_at IS NULL", [companyA],
    );
    expect([...stored.rows[0]!.dismissed].sort()).toEqual(['empresa', 'equipe', 'primeiro_produto']);
    for (const id of ['equipe', 'primeiro_produto', 'empresa'] as const) await service.restore(actorScope(companyA), id);
  });

  it('empresa sem configurações: lista só as comuns; dispensar cria a linha; restaurar sem linha não falha', async () => {
    await service.restore(actorScope(companyNoSettings), 'whatsapp');
    expect((await fixtures.query('SELECT 1 FROM public.company_settings WHERE company_id = $1', [companyNoSettings])).rowCount).toBe(0);
    expect(await service.list(scope(companyNoSettings))).toMatchObject({ total: 4 });
    const response = await service.dismiss(actorScope(companyNoSettings), 'whatsapp');
    expect(response).toMatchObject({ total: 3 });
    const stored = await fixtures.query<{ state: Record<string, unknown>; created_by: string }>(
      'SELECT onboarding_state AS state, created_by FROM public.company_settings WHERE company_id = $1', [companyNoSettings],
    );
    expect(stored.rows).toEqual([{ state: { dismissedMissions: ['whatsapp'] }, created_by: owner }]);
  });

  it('RLS: a sessão da A não grava na B (escopo é sempre o da sessão)', async () => {
    // O repositório só escreve com o escopo recebido; com o papel da aplicação, o UPDATE na linha
    // de outra empresa não acha nada (RLS), mesmo forçando o company_id no WHERE.
    const touched = await database.withTenantScope({ tenantId, companyId: companyA }, (transaction) => transaction.execute(
      sql`UPDATE public.company_settings SET updated_by = 'invasor' WHERE company_id = ${companyB} RETURNING id`,
    ));
    expect(touched.rows).toEqual([]);
    const other = await fixtures.query<{ updated_by: string | null }>('SELECT updated_by FROM public.company_settings WHERE company_id = $1', [companyB]);
    expect(other.rows[0]!.updated_by).not.toBe('invasor');
  });
});
