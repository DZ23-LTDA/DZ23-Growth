import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionCompanyAccessPresets } from '../api/src/access-control/access.repository.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/setup.repository.js';
import { posConsumerPartyId } from '../api/src/pos/pos-sales.bridge.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';
import { OwnerMissionsService } from './helpers/owner-missions.js';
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
 * F2-I1 (banco dz23_f2_i1): cliente, produto e serviço contam no domínio novo (`parties`, `catalog_items`,
 * `is_demo` não conta); `primeiro_orcamento` fica feita com orçamento real e não com o de demonstração;
 * `primeira_venda` só com venda confirmada; módulo desligado (`module_state`) tira a missão do total.
 * Junção O9 (F5-L1): compromisso = agendamento (`appointments`) e compra = pedido de compra (`purchase_orders`); o JSON antigo
 * (`calendar`, `purchases`) não conta mais. O turno da fixture tem terminal (NOT NULL desde a L1) e grava em centavos.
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
  let service: OwnerMissionsService;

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

  /** F2-I1: pessoa (papel de cliente por padrão) no domínio novo. */
  async function party(companyId: string, name: string, options: { demo?: boolean; roles?: string[] } = {}): Promise<string> {
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, is_demo, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', $4::text[], $5, $6, $7, $6, $6)`,
      [id, tenantId, companyId, options.roles ?? ['customer'], name, owner, options.demo ?? false],
    );
    return id;
  }

  /** F2-I1: item do catálogo (produto, serviço ou kit). */
  async function item(companyId: string, name: string, type: 'produto' | 'servico' | 'kit', demo = false): Promise<string> {
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, is_demo, kit_pricing)
       VALUES ($1, $2, $3, $4, $5, $6, 10.00, $7, $8, CASE WHEN $4 = 'kit' THEN 'soma' END)`,
      [id, tenantId, companyId, type, name, `SKU-I1-${randomUUID()}`, owner, demo],
    );
    return id;
  }

  /** F2-I1: documento de venda com uma linha (o gatilho adiado confere os totais no COMMIT). */
  let documentNumber = 0;
  async function salesDocument(companyId: string, kind: 'orcamento' | 'venda', status: string, demo = false): Promise<string> {
    const id = randomUUID();
    const customer = await party(companyId, `Cliente do documento ${randomUUID().slice(0, 6)}`, { demo });
    const product = await item(companyId, 'Item do documento', 'produto', demo);
    await withScope(companyId, async (client) => {
      documentNumber += 1;
      await client.query(
        `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, is_demo, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-02', 10.00, 10.00, $8, $9, $8, $8)`,
        [id, tenantId, companyId, kind, documentNumber, status, customer, owner, demo],
      );
      await client.query(
        `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, 1, $4, 'Item', 1, 10.00, 10.00)`,
        [tenantId, companyId, id, product],
      );
    });
    return id;
  }

  async function moduleState(companyId: string, moduleId: string, enabled: boolean) {
    await record(companyId, 'modules', { recordType: 'module_state', moduleId, enabled });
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

  /**
   * Junção O9 (F5-L1): o turno exige o terminal (`pos_cash_registers.terminal_id NOT NULL`, sem o gatilho que criava o
   * "Caixa 1") e as colunas antigas em reais do PDV só leem — a fixture grava em centavos. Um terminal por empresa.
   */
  const terminals = new Map<string, string>();
  async function terminal(companyId: string): Promise<string> {
    const existing = terminals.get(companyId);
    if (existing) return existing;
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
       VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, $5, $5)`,
      [id, tenantId, companyId, `T-${id.slice(0, 6).toUpperCase()}`, owner],
    );
    terminals.set(companyId, id);
    return id;
  }

  async function posSale(companyId: string, status: 'concluida' | 'cancelada') {
    const terminalId = await terminal(companyId);
    await withScope(companyId, async (client) => {
      const register = randomUUID();
      await client.query(
        `INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by)
         VALUES ($1, $2, $3, $4, 'Operador F2', 'fechado', 0, now(), $5)`,
        [register, tenantId, companyId, terminalId, owner],
      );
      await client.query(
        `INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status)
         VALUES ($1, $2, $3, $4, 0, 1000, 1000, $5)`,
        [randomUUID(), tenantId, companyId, register, status],
      );
    });
  }

  /** Junção O9 (F5-L1): compromisso = agendamento tipado da agenda (`appointments`); o JSON antigo `calendar` não aceita mais escrita. */
  async function appointment(companyId: string, title: string, status = 'agendado'): Promise<string> {
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.appointments (id, tenant_id, company_id, professional_member_id, starts_at, ends_at, status, type, title, created_by)
       VALUES ($1, $2, $3, $4, '2026-12-21T13:00:00Z', '2026-12-21T14:00:00Z', $5, 'visita', $6, $4)`,
      [id, tenantId, companyId, owner, status, title],
    );
    return id;
  }

  /** Junção O9 (F5-L1): compra = pedido de compra da F5 (`purchase_orders`); o JSON antigo `purchases` não aceita mais escrita. */
  let purchaseSequence = 0;
  async function purchaseOrder(companyId: string): Promise<string> {
    const supplier = await party(companyId, `Fornecedor SINTETICO ${randomUUID().slice(0, 6)}`, { roles: ['supplier'] });
    const location = (await fixtures.query<{ id: string }>(
      `INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'Depósito SINTETICO', $4) RETURNING id::text AS id`,
      [tenantId, companyId, `DEP-${randomUUID().slice(0, 6).toUpperCase()}`, owner],
    )).rows[0]!.id;
    purchaseSequence += 1;
    const id = randomUUID();
    await fixtures.query(
      `INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, location_id, payment_terms, goods_cents, total_cents, legacy_source, created_by)
       VALUES ($1, $2, $3, $4, $5, 'rascunho', $6, $7, '[{"days": 30, "percentPpm": 1000000}]'::jsonb, 0, 0, 'teste-juncao-o9', $8)`,
      [id, tenantId, companyId, `PC-${String(purchaseSequence).padStart(6, '0')}`, purchaseSequence, supplier, location, owner],
    );
    return id;
  }

  beforeAll(async () => {
    fixtures = new Pool({ connectionString: migrationUrl, max: 3 });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    // F2-J1: a fase padrão virou F2; este arquivo prova as regras da F1 com a fase explícita (a F2 usa `f2`).
    service = new OwnerMissionsService({ repository: new PostgresMissionsRepository(database), phase: 'F1' });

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
    await party(companyB, 'Cliente da B');
    await item(companyB, 'Produto da B', 'produto');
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

  it('cliente de demonstração, apagado, só fornecedor ou no recurso antigo não contam; cliente real em parties conta', async () => {
    await party(companyA, 'Cliente Exemplo 1', { demo: true });
    const deleted = await party(companyA, 'Cliente apagado');
    await fixtures.query('UPDATE public.parties SET deleted_at = now() WHERE id = $1', [deleted]);
    await party(companyA, 'Fornecedor de verdade', { roles: ['supplier'] });
    // F2-I1: o recurso antigo `contacts` não conta mais (a fonte da verdade é parties).
    await record(companyA, 'contacts', { name: 'Contato antigo' });
    expect(statusOf(await service.list(scope(companyA)), 'primeiro_cliente')).toBe('a_fazer');

    await party(companyA, 'Cliente de verdade', { roles: ['customer', 'supplier'] });
    const response = await service.list(scope(companyA));
    expect(statusOf(response, 'primeiro_cliente')).toBe('feita');
    expect(response).toMatchObject({ done: 1, total: 6 });
  });

  it('serviço não conta como produto; produto de demonstração e produto antigo não contam; kit conta', async () => {
    await item(companyA, 'Instalação', 'servico');
    await item(companyA, 'Produto Exemplo', 'produto', true);
    await record(companyA, 'products', { name: 'Produto antigo' });
    expect(statusOf(await service.list(scope(companyA)), 'primeiro_produto')).toBe('a_fazer');

    await item(companyA, 'Kit de parafusos', 'kit');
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

  it('F2-I1: primeiro_orcamento feita com orçamento real, não com o de demonstração; primeira_venda só com venda confirmada', async () => {
    const f2 = new OwnerMissionsService({ repository: new PostgresMissionsRepository(database), phase: 'F2' });
    // Na F1 as duas nem aparecem.
    expect((await service.list(scope(companyA))).missions.map((mission) => mission.id)).not.toContain('primeiro_orcamento');

    await salesDocument(companyA, 'orcamento', 'enviado', true);
    let response = await f2.list(scope(companyA));
    expect(statusOf(response, 'primeiro_orcamento')).toBe('a_fazer');
    expect(statusOf(response, 'primeira_venda')).toBe('a_fazer');

    await salesDocument(companyA, 'orcamento', 'rascunho');
    response = await f2.list(scope(companyA));
    expect(statusOf(response, 'primeiro_orcamento')).toBe('feita');
    expect(statusOf(response, 'primeira_venda')).toBe('a_fazer');

    await salesDocument(companyA, 'venda', 'cancelada');
    expect(statusOf(await f2.list(scope(companyA)), 'primeira_venda')).toBe('a_fazer');
    await salesDocument(companyA, 'venda', 'confirmada');
    expect(statusOf(await f2.list(scope(companyA)), 'primeira_venda')).toBe('feita');
    // Nada da A conta para a B (a B tem só PDV, cliente e produto).
    expect(statusOf(await f2.list(scope(companyB)), 'primeiro_orcamento')).toBe('a_fazer');
  });

  it('F2-I1: módulo desligado tira a missão da lista e do total; religado, ela volta', async () => {
    const before = await service.list(scope(companyA));
    expect(before.missions.map((mission) => mission.id)).toContain('primeira_venda_caixa');
    await moduleState(companyA, 'pos', false);
    const after = await service.list(scope(companyA));
    expect(after.missions.map((mission) => mission.id)).not.toContain('primeira_venda_caixa');
    expect(after.total).toBe(before.total - 1);
    // Estado salvo desligado de módulo essencial não vale (o servidor nem deixa desligar).
    await moduleState(companyA, 'contacts', false);
    expect((await service.list(scope(companyA))).missions.map((mission) => mission.id)).toContain('primeiro_cliente');
    // Desligado na B não mexe na A, e vice-versa.
    expect((await service.list(scope(companyB))).missions.map((mission) => mission.id)).toContain('primeira_venda_caixa');
    await fixtures.query(
      `UPDATE public.workspace_records SET data = data || '{"enabled": true}'::jsonb
        WHERE tenant_id = $1 AND company_id = $2 AND resource = 'modules'`,
      [tenantId, companyA],
    );
    expect(await service.list(scope(companyA))).toMatchObject({ total: before.total });
  });

  it('serviços: compromisso e serviço; indústria: compra (JSON antigo e a outra empresa não contam)', async () => {
    await settings(companyA, { branch: 'servicos', confirmed: true, legalName: 'A Comércio Ltda', city: 'São Paulo' });
    // Junção O9 (F5-L1): compromisso e compra contam só no domínio novo. Registro antigo do JSON (gravado pelo migrador,
    // como os que já existiam antes do corte; a aplicação não grava mais nesses recursos) não conta, nem o de demonstração.
    await record(companyA, 'calendar', { title: 'Visita no JSON antigo' });
    await record(companyA, 'calendar', { title: 'Visita exemplo', __demo: true });
    await record(companyA, 'purchases', { number: 'PC-JSON' });
    // Agendamento e pedido da empresa B (mesmo inquilino) não contam para a A.
    await appointment(companyB, 'Visita da B SINTETICO');
    await purchaseOrder(companyB);
    let response = await service.list(scope(companyA));
    expect(statusOf(response, 'primeiro_compromisso')).toBe('a_fazer');
    expect(statusOf(response, 'primeiro_servico')).toBe('feita');
    await appointment(companyA, 'Visita ao cliente SINTETICO');
    expect(statusOf(await service.list(scope(companyA)), 'primeiro_compromisso')).toBe('feita');

    await settings(companyA, { branch: 'industria', confirmed: true, legalName: 'A Comércio Ltda', city: 'São Paulo' });
    expect(statusOf(await service.list(scope(companyA)), 'primeira_compra')).toBe('a_fazer');
    await purchaseOrder(companyA);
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

  /* F6-J1: a visão de relatório salva (e não apagada) conclui a missão, só na empresa que a salvou. */
  it('F6-J1: visão de relatório salva conta; a apagada (arquivada) não conta; a da outra empresa também não', async () => {
    const companyV = randomUUID();
    const companyW = randomUUID();
    await fixtures.query(`INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $3, $4, 'Empresa F6 SINTETICO', 'active'), ($2, $3, $5, 'Empresa F6 outra SINTETICO', 'active')`,
      [companyV, companyW, tenantId, `f6-v-${run}`, `f6-w-${run}`]);
    await settings(companyV, { branch: 'servicos', confirmed: true });
    await settings(companyW, { branch: 'servicos', confirmed: true });
    const f6 = new OwnerMissionsService({ repository: new PostgresMissionsRepository(database), phase: 'F6' });
    const granted = new Set<MissionId>(['primeira_visao_relatorio']);
    const status = async (companyId: string) => statusOf(await f6.list(scope(companyId), granted), 'primeira_visao_relatorio');
    const save = (companyId: string, archived: boolean) => withScope(companyId, (client) => client.query(
      `INSERT INTO public.report_saved_views (tenant_id, company_id, owner_id, name, target_kind, report_key, created_by, archived_at)
        VALUES ($1, $2, $3, $4, 'biblioteca', 'compras', $3, $5)`, [tenantId, companyId, owner, 'Compras do mês SINTETICO', archived ? new Date().toISOString() : null]));
    expect(await status(companyV)).toBe('a_fazer');
    await save(companyV, true);
    expect(await status(companyV)).toBe('a_fazer');
    await save(companyV, false);
    expect(await status(companyV)).toBe('feita');
    expect(await status(companyW)).toBe('a_fazer');
    // Sem a permissão dita, a missão nem aparece, mesmo feita.
    expect(statusOf(await f6.list(scope(companyV)), 'primeira_visao_relatorio')).toBeUndefined();
  });

  /* F3-FIX11 item 1 (junção J1 da I8): os quatro fatos do financeiro no Postgres, com o papel da aplicação e RLS. */
  it('F3-FIX11: conta ativa, extrato, conciliação (desfeita e ignorada não contam) e cobrança (criando/falhou não contam)', async () => {
    const f3 = new OwnerMissionsService({ repository: new PostgresMissionsRepository(database), phase: 'F3' });
    const companyF = randomUUID();
    const companyG = randomUUID();
    await fixtures.query(`INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $3, $4, 'Empresa F3', 'active'), ($2, $3, $5, 'Empresa F3 outra', 'active')`,
      [companyF, companyG, tenantId, `f3-f-${run}`, `f3-g-${run}`]);
    await settings(companyF, { branch: 'servicos', confirmed: true });
    await settings(companyG, { branch: 'servicos', confirmed: true });
    const F3_IDS = ['conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca'] as const;
    const f3Status = async (companyId: string) => {
      const response = await f3.list(scope(companyId));
      return Object.fromEntries(F3_IDS.map((id) => [id, statusOf(response, id)]));
    };
    expect(await f3Status(companyF)).toEqual({ conta_bancaria: 'a_fazer', extrato_importado: 'a_fazer', primeiras_conciliadas: 'a_fazer', primeira_cobranca: 'a_fazer' });

    /** Grava como dono, sem as guardas (só nesta transação): aqui só importa o fato, não o caminho. */
    const GUARDED = ['fin_statement_imports', 'fin_bank_transactions', 'fin_reconciliations', 'fin_reconciliation_undos', 'fin_documents', 'fin_installments', 'fin_charges'];
    const bare = async (work: (client: PoolClient) => Promise<void>) => {
      const client = await fixtures.connect();
      try {
        await client.query('BEGIN');
        for (const table of GUARDED) await client.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await work(client);
        for (const table of GUARDED) await client.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };
    const account = async (companyId: string, active: boolean) => {
      const id = randomUUID();
      await fixtures.query(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, active, created_by)
        VALUES ($1, $2, $3, $4, 'corrente', '2026-01-01', $5, $6)`, [id, tenantId, companyId, `Conta ${id.slice(0, 6)}`, active, owner]);
      return id;
    };
    const line = async (companyId: string, accountId: string) => {
      const importId = randomUUID();
      const lineId = randomUUID();
      await bare(async (client) => {
        await client.query(`INSERT INTO public.fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
          VALUES ($1, $2, $3, $4, 'ofx', 'extrato.ofx', $5, '2026-12-01', '2026-12-01', 1, 1, 0, $6)`, [importId, tenantId, companyId, accountId, hash(importId), owner]);
        await client.query(`INSERT INTO public.fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, created_by)
          VALUES ($1, $2, $3, $4, $5, '2026-12-01', 1000, 'PIX RECEBIDO', $6, $7)`, [lineId, tenantId, companyId, accountId, importId, `fitid:${lineId}`, owner]);
      });
      return lineId;
    };
    const reconcile = async (companyId: string, lineId: string, kind: 'baixa_existente' | 'ignorada', undo: boolean) => {
      const id = randomUUID();
      await bare(async (client) => {
        await client.query(`INSERT INTO public.fin_reconciliations (id, tenant_id, company_id, bank_transaction_id, group_id, kind, note, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, tenantId, companyId, lineId, randomUUID(), kind, kind === 'ignorada' ? 'tarifa do banco' : null, owner]);
        if (undo) {
          await client.query(`INSERT INTO public.fin_reconciliation_undos (reconciliation_id, tenant_id, company_id, reason, undone_by) VALUES ($1, $2, $3, 'conciliei errado', $4)`,
            [id, tenantId, companyId, owner]);
        }
      });
    };
    const charge = async (companyId: string, status: 'criando' | 'falhou' | 'ativa') => {
      const documentId = randomUUID();
      const installmentId = randomUUID();
      const chargeId = randomUUID();
      await bare(async (client) => {
        await client.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, total_cents, installments_count, owner_id, created_by)
          VALUES ($1, $2, $3, 'receber', 'Serviço', '2026-12-01', 1000, 1, $4, $4)`, [documentId, tenantId, companyId, owner]);
        await client.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
          VALUES ($1, $2, $3, $4, 1, '2026-12-20', 1000, $5, $5)`, [installmentId, tenantId, companyId, documentId, owner]);
        await client.query(`INSERT INTO public.fin_charges (id, tenant_id, company_id, installment_id, kind, provider, status, amount_cents, description, terms, payer, public_token_hash,
            provider_charge_id, failure_code, failure_message, idempotency_key, created_by)
          VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', $5, 1000, 'Serviço', '{}'::jsonb, '{"name":"Cliente"}'::jsonb, $6, $7, $8, $9, $10, $11)`,
        [chargeId, tenantId, companyId, installmentId, status, hash(chargeId), status === 'ativa' ? `pix-${chargeId}` : null,
          status === 'falhou' ? 'PROVIDER_DOWN' : null, status === 'falhou' ? 'Fora do ar' : null, `idem-${chargeId}`, owner]);
      });
    };

    // Conta inativa não conta; ativa conta. Nada da F conta para a G (mesmo inquilino).
    await account(companyF, false);
    expect((await f3Status(companyF)).conta_bancaria).toBe('a_fazer');
    const accountF = await account(companyF, true);
    // Extrato importado (a linha ainda sem conciliar).
    const first = await line(companyF, accountF);
    expect(await f3Status(companyF)).toMatchObject({ conta_bancaria: 'feita', extrato_importado: 'feita', primeiras_conciliadas: 'a_fazer' });
    // Conciliação desfeita e linha ignorada não contam; conciliação viva conta.
    await reconcile(companyF, first, 'baixa_existente', true);
    await reconcile(companyF, await line(companyF, accountF), 'ignorada', false);
    expect((await f3Status(companyF)).primeiras_conciliadas).toBe('a_fazer');
    await reconcile(companyF, await line(companyF, accountF), 'baixa_existente', false);
    expect((await f3Status(companyF)).primeiras_conciliadas).toBe('feita');
    // Cobrança: 'criando' e 'falhou' não contam; 'ativa' (chegou ao provedor) conta.
    await charge(companyF, 'criando');
    await charge(companyF, 'falhou');
    expect((await f3Status(companyF)).primeira_cobranca).toBe('a_fazer');
    await charge(companyF, 'ativa');
    expect(await f3Status(companyF)).toEqual({ conta_bancaria: 'feita', extrato_importado: 'feita', primeiras_conciliadas: 'feita', primeira_cobranca: 'feita' });
    expect(await f3Status(companyG)).toEqual({ conta_bancaria: 'a_fazer', extrato_importado: 'a_fazer', primeiras_conciliadas: 'a_fazer', primeira_cobranca: 'a_fazer' });
    // Este serviço está na fase escolhida pela suíte: nenhuma das quatro aparece, mesmo com os fatos.
    expect((await service.list(scope(companyF))).missions.map((mission) => mission.id)).toEqual(expect.not.arrayContaining([...F3_IDS]));
  }, 60_000);

  /* J2-D17: a empresa nova nasce com os padrões do financeiro (a "Caixa da empresa" entre eles). Isso é do sistema, não da pessoa. */
  it('J2-D17: a empresa criada com os padrões do financeiro e do acesso não nasce com missão feita; a conta do banco cadastrada conta', async () => {
    const f6 = new OwnerMissionsService({ repository: new PostgresMissionsRepository(database), phase: 'F6' });
    const companyN = randomUUID();
    await fixtures.query(`INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa nova', 'active')`, [companyN, tenantId, `d17-${run}`]);
    await settings(companyN, { branch: 'misto', confirmed: true });
    // As mesmas duas chamadas do cadastro da empresa (provisioning.repository.ts).
    await database.withTenantScope({ tenantId, companyId: companyN }, async (transaction) => {
      await provisionFinanceDefaults(transaction, { tenantId, companyId: companyN });
      await provisionCompanyAccessPresets(transaction, { tenantId, companyId: companyN });
    });
    const accounts = async () => (await withScope(companyN, (client) => client.query(`SELECT name, kind, active FROM public.fin_bank_accounts WHERE tenant_id = $1 AND company_id = $2 ORDER BY name`, [tenantId, companyN]))).rows;
    expect(await accounts()).toEqual([{ name: 'Caixa da empresa', kind: 'caixa', active: true }]);

    const fresh = await f6.list(scope(companyN));
    expect(statusOf(fresh, 'conta_bancaria')).toBe('a_fazer');
    expect(fresh.missions.filter((mission) => mission.status === 'feita').map((mission) => mission.id)).toEqual([]);

    // "Consumidor final": o PDV cria sozinho na primeira venda sem cliente. Não é contato cadastrado pela pessoa.
    await fixtures.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Consumidor final', 'sistema:pdv', 'sistema:pdv', 'sistema:pdv')`, [posConsumerPartyId({ tenantId, companyId: companyN }), tenantId, companyN]);
    expect(statusOf(await f6.list(scope(companyN)), 'primeiro_cliente')).toBe('a_fazer');
    await party(companyN, 'Cliente SINTETICO');
    expect(statusOf(await f6.list(scope(companyN)), 'primeiro_cliente')).toBe('feita');

    // Outro caixinha da pessoa também não é conta do banco; a conta corrente é.
    const add = (name: string, kind: string) => fixtures.query(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, active, created_by)
      VALUES ($1, $2, $3, $4, $5, '2026-01-01', true, $6)`, [randomUUID(), tenantId, companyN, name, kind, owner]);
    await add('Caixinha da loja', 'caixa');
    expect(statusOf(await f6.list(scope(companyN)), 'conta_bancaria')).toBe('a_fazer');
    await add('Banco SINTETICO', 'corrente');
    expect(statusOf(await f6.list(scope(companyN)), 'conta_bancaria')).toBe('feita');
  }, 60_000);
});
