import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresManifestRepository } from '../api/src/fiscal/manifest/manifest.repository.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { DEFAULT_OPERATION_RULES, FiscalProfileService, postgresFiscalProfileBackend } from '../api/src/fiscal/profile/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { ContractError, DrizzleContractsRepository } from '../api/src/recurring-contracts/index.js';
import { validEnv } from './helpers/env.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import { FakeFiscalProvider, SINTETICO_CONNECTION_REF, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalOriginRef } from '../api/src/fiscal/issuance/manual-origin.js';

/*
 * F4-FIX-DS-D no Postgres real (banco descartável dz23_f4_fixd, todas as migrações até a 20261210001240):
 *   A2: `cancelada` sem o evento de cancelamento registrado (protocolo do modelo) é recusada no FIM da transação; o caminho
 *       legítimo (pedido de cancelamento grava estado e depois o evento) passa — NF-e e NFS-e (sem nProt).
 *   M16: veículo de terceiro sem RNTRC do proprietário é recusado pelo banco.
 *   7: a nota guarda a identidade da conexão do envio (imutável); "não encontrado" de outra conta mantém a incerteza.
 *   9: a situação da venda no caixa (pos_sales) é lida pela fonte da origem do PDV.
 *   10: cancelar a cobrança do ciclo com nota viva → SALE_LOCKED_BY_FISCAL_DOCUMENT (o mesmo erro da venda).
 *   A7: o filtro "só os seus" da lista de alertas de manifesto aberto roda no Postgres.
 *   M2: as regras padrão instaladas incluem a "Venda ao consumidor" (NFC-e) e o banco a aceita.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyId = randomUUID();
const scope = { tenantId, companyId };
const JUST = 'Pedido SINTETICO cancelado a pedido do cliente';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describeWithDatabase('F4-FIX-DS-D: guardas do banco (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let establishmentId: string;
  // Relógio fixo no dia da autorização SINTETICA (`authorizedOutcome`: 2026-12-10T15:00:01Z): com o relógio real o prazo de 24 h do
  // cancelamento venceu em 11/12/2026 e o teste passou a falhar pela data, não pelo código.
  const clock = { now: () => new Date('2026-12-10T18:00:00.000Z') };
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const resolver = fakeResolver(provider);
  let issuance: FiscalIssuanceService;
  let cancellation: FiscalCancellationService;
  const actor: FiscalActorContext = { tenantId, companyId, actorId: 'dono-fix-ds-d', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
  let sequence = 0;

  const issue = async (type: 'nfe' | 'nfse', origin: FiscalOriginRef = { kind: 'manual', id: randomUUID() }) => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind, ++sequence, kind === 'nfse' ? { verificationCode: `VERIF-SINTETICO-${sequence}` } : {});
    const { document } = await issuance.issue(actor, {
      origin, type, establishmentId, previewHash: composer.previewHash(), idempotencyKey: `fix-ds-d-${++sequence}-SINTETICO`,
    });
    expect(document.status).toBe('autorizada');
    return document;
  };
  const statusOf = async (id: string) => (await admin.query<{ canonical_status: string }>('SELECT canonical_status FROM fiscal_documents WHERE id = $1', [id])).rows[0]!.canonical_status;
  const failure = (promise: Promise<unknown>) => promise.then(() => null, (error: { hint?: string; constraint?: string; message?: string; code?: string }) => error);

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-DS-D', 'active')", [tenantId, `tenant-fix-ds-d-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICA FIX-DS-D', 'active')", [companyId, tenantId, `company-fix-ds-d-${companyId}`]);
    const row = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Estabelecimento SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:fix-ds-d') RETURNING id::text AS id`,
      [tenantId, companyId]);
    establishmentId = row.rows[0]!.id;
    const backend = postgresFiscalIssuanceBackend(database);
    issuance = new FiscalIssuanceService({
      backend, origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers: resolver, quota: fakeQuota(), clock,
    });
    cancellation = new FiscalCancellationService({ backend, providers: resolver, clock });
  }, 60_000);

  afterAll(async () => {
    try {
      await admin.query('BEGIN');
      const tables = ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'fiscal_operation_rules',
        'transport_vehicles', 'sales_contract_billings', 'sales_contract_items', 'sales_contracts'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      // PDV: política por GUC também para o migrador.
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)", [tenantId, companyId]);
      await admin.query('DELETE FROM pos_sales WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM pos_cash_registers WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM pos_terminals WHERE tenant_id = $1', [tenantId]);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['catalog_items', 'parties', 'audit_trail', 'company_establishments', 'companies']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await admin.end();
  });

  it('A2: autorizada → cancelada sem o evento de cancelamento é recusada no fim da transação', async () => {
    const document = await issue('nfe');
    const forced = await failure(admin.query(
      "UPDATE fiscal_documents SET canonical_status = 'cancelada', cancelled_at = now(), row_version = row_version + 1 WHERE id = $1", [document.id]));
    expect(forced).toMatchObject({ hint: 'DZ23_FISCAL_CANCEL_PROOF_MISSING' });
    expect(await statusOf(document.id)).toBe('autorizada');

    // Evento com protocolo fora do modelo (14 dígitos na NF-e) também não prova.
    await admin.query('BEGIN');
    await admin.query("UPDATE fiscal_documents SET canonical_status = 'cancelada', cancelled_at = now(), row_version = row_version + 1 WHERE id = $1", [document.id]);
    await admin.query(
      `INSERT INTO fiscal_document_events (tenant_id, company_id, document_id, kind, sequence, result, status_before, status_after, protocol, actor_id, actor_kind)
       VALUES ($1, $2, $3, 'cancelamento', 1, 'sucesso', 'autorizada', 'cancelada', '80000000000001', 'teste:fix-ds-d', 'sistema')`, [tenantId, companyId, document.id]);
    expect(await failure(admin.query('COMMIT'))).toMatchObject({ hint: 'DZ23_FISCAL_CANCEL_PROOF_MISSING' });
    expect(await statusOf(document.id)).toBe('autorizada');
  });

  it('A2: o caminho legítimo (estado e depois o evento, na mesma transação) cancela — NF-e com nProt e NFS-e sem', async () => {
    for (const type of ['nfe', 'nfse'] as const) {
      const document = await issue(type);
      provider.cancelScript = (_reference, kind) => cancelRegistered(kind);
      const preview = await cancellation.preview(actor, document.id);
      const cancelled = await cancellation.cancel(actor, document.id, { justification: JUST, previewHash: preview.previewHash, idempotencyKey: `fix-ds-d-cancel-${randomUUID()}` });
      expect(cancelled.status, type).toBe('cancelada');
      expect(await statusOf(document.id), type).toBe('cancelada');
    }
  });

  it('M16: veículo de terceiro sem o RNTRC do proprietário é recusado pelo banco; com o RNTRC entra', async () => {
    const owner = (await admin.query<{ id: string }>(
      `INSERT INTO parties (tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pj', ARRAY['customer'], 'Proprietário SINTETICO', 'cnpj', '11444777000161', 'teste', 'teste', 'teste') RETURNING id::text AS id`,
      [tenantId, companyId])).rows[0]!.id;
    const insert = (plate: string, rntrc: string | null) => failure(admin.query(
      `INSERT INTO transport_vehicles (id, tenant_id, company_id, establishment_id, kind, plate, tare_kg, body_type, wheel_type, ownership, owner_party_id,
         owner_rntrc, owner_type, create_idempotency_key_hash, create_request_hash, created_by)
       VALUES ($1, $2, $3, $4::uuid, 'tracao', $5, 9000, '02', '03', 'terceiro', $6::uuid, $7, 'tac_agregado', $8, $9, 'teste:fix-ds-d')`,
      [randomUUID(), tenantId, companyId, establishmentId, plate, owner, rntrc, sha(`chave-${plate}`), sha(`pedido-${plate}`)]));
    expect(await insert('ABC1D23', null)).toMatchObject({ constraint: 'transport_vehicles_owner_rntrc_required_check' });
    expect(await insert('ABC1D24', '12345678')).toBeNull();
    const constraint = await admin.query<{ convalidated: boolean }>("SELECT convalidated FROM pg_constraint WHERE conname = 'transport_vehicles_owner_rntrc_required_check'");
    expect(constraint.rows[0]!.convalidated).toBe(true);
  });

  it('7: a nota guarda a conexão do envio (imutável); "não encontrado" de outra conta mantém a incerteza, da mesma conta tira', async () => {
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await issuance.issue(actor, {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: `fix-ds-d-incerta-${randomUUID()}`,
    });
    expect(document.status).toBe('situacao_incerta');
    const stored = await admin.query<{ provider_connection_ref: string }>('SELECT provider_connection_ref FROM fiscal_documents WHERE id = $1', [document.id]);
    expect(stored.rows[0]!.provider_connection_ref).toBe(SINTETICO_CONNECTION_REF);
    expect(await failure(admin.query(
      "UPDATE fiscal_documents SET provider_connection_ref = $2, row_version = row_version + 1 WHERE id = $1",
      [document.id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210']))).toMatchObject({ hint: 'DZ23_FISCAL_DOCUMENT_IMMUTABLE' });

    provider.consultScript = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'Não chegou (SINTETICO).' } });
    resolver.connectionRef = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210';
    expect((await issuance.refresh(actor, document.id)).status).toBe('situacao_incerta');
    expect(await statusOf(document.id)).toBe('situacao_incerta');
    resolver.connectionRef = SINTETICO_CONNECTION_REF;
    expect((await issuance.refresh(actor, document.id)).status).toBe('erro_envio');
    expect(await statusOf(document.id)).toBe('erro_envio');
  });

  it('9: a fonte da origem do PDV lê a situação da venda no caixa (cancelada ou apagada = cancelada)', async () => {
    // As tabelas do PDV só aceitam gravação no escopo da empresa (política por GUC), também para o migrador.
    const inCompany = async (work: () => Promise<unknown>) => {
      await admin.query('BEGIN');
      try {
        await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)",
          [tenantId, companyId]);
        await work();
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    };
    // F5-L1 (antigo → novo): o turno entrava sem terminal (o gatilho da D1 o ligava ao "Caixa 1") e o dinheiro em reais; desde o
    // corte, terminal_id é NOT NULL e o dinheiro é gravado em centavos inteiros. A garantia (a fonte lê a situação da venda) é a mesma.
    const register = randomUUID();
    const terminal = randomUUID();
    await inCompany(async () => {
      await admin.query(`INSERT INTO pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by)
        VALUES ($1, $2, $3, 'Caixa SINTETICO', 'FIXDSD-9', 'teste:fix-ds-d', 'teste:fix-ds-d')`, [terminal, tenantId, companyId]);
      await admin.query(`INSERT INTO pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at)
        VALUES ($1, $2, $3, $4, 'Operador SINTETICO', 'aberto', 0, now())`, [register, tenantId, companyId, terminal]);
    });
    const sale = async (status: string, deleted = false) => {
      const id = randomUUID();
      await inCompany(() => admin.query(`INSERT INTO pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status, deleted_at)
        VALUES ($1, $2, $3, $4, 0, 1000, 1000, $5, $6)`, [id, tenantId, companyId, register, status, deleted ? new Date() : null]));
      return id;
    };
    const sources = postgresFiscalOriginSources(database);
    const read = (id: string) => database.withTenantScope(scope, (tx) => sources.posSaleStatus(tx, scope, id));
    expect(await read(await sale('concluida'))).toBe('concluida');
    expect(await read(await sale('cancelada'))).toBe('cancelada');
    expect(await read(await sale('concluida', true))).toBe('cancelada');
    expect(await read(randomUUID())).toBeNull();
  });

  it('10: cancelar a cobrança do ciclo com nota viva → SALE_LOCKED_BY_FISCAL_DOCUMENT; sem nota, cancela', async () => {
    const contracts = new DrizzleContractsRepository(database);
    const party = (await admin.query<{ id: string }>(
      `INSERT INTO parties (tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pj', ARRAY['customer'], 'Cliente SINTETICO contrato', 'u', 'u', 'u') RETURNING id::text AS id`, [tenantId, companyId])).rows[0]!.id;
    const item = (await admin.query<{ id: string }>(
      `INSERT INTO catalog_items (tenant_id, company_id, type, format, name, sku, unit, owner_id)
       VALUES ($1, $2, 'servico', 'simples', 'Mensalidade SINTETICA', $3, 'UN', 'u') RETURNING id::text AS id`, [tenantId, companyId, `MENS-${randomUUID().slice(0, 8)}`])).rows[0]!.id;
    const contract = await database.withTenantScope(scope, (tx) => contracts.create(tx, scope, {
      number: 1, partyId: party, items: [{ itemId: item, description: 'Mensalidade SINTETICA', quantity: '1', unitPriceCents: 10_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-10', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 5, installmentsPerBilling: 1 },
      ownerId: 'dono-fix-ds-d',
    }, 'dono-fix-ds-d'));
    const billing = async (competence: string) => (await database.withTenantScope(scope, (tx) => contracts.insertBillingOnce(tx, scope, {
      contractId: contract.id, competence, dueDate: `${competence}-10`, amountCents: 10_000,
    }, 'dono-fix-ds-d')))!;
    const withNote = await billing('2026-12');
    const withoutNote = await billing('2027-01');
    await issue('nfse', { kind: 'contrato_ciclo', id: `${contract.id}:${withNote.id}` });
    const locked = await database.withTenantScope(scope, (tx) => contracts.updateBilling(tx, scope, withNote.id, { status: 'cancelada' }, 'dono-fix-ds-d'))
      .then(() => null, (error: unknown) => error);
    expect(locked).toBeInstanceOf(ContractError);
    expect((locked as ContractError).code).toBe('SALE_LOCKED_BY_FISCAL_DOCUMENT');
    const direct = await failure(admin.query("UPDATE sales_contract_billings SET status = 'cancelada' WHERE id = $1", [withNote.id]));
    expect(direct).toMatchObject({ code: '42501', message: 'SALE_LOCKED_BY_FISCAL_DOCUMENT' });
    const free = await database.withTenantScope(scope, (tx) => contracts.updateBilling(tx, scope, withoutNote.id, { status: 'cancelada' }, 'dono-fix-ds-d'));
    expect(free.status).toBe('cancelada');
  });

  it('A7: a lista de alertas de manifesto aberto aceita o filtro "só os seus" no Postgres', async () => {
    const repository = new PostgresManifestRepository();
    const all = await database.withTenantScope(scope, (tx) => repository.listOpenAlerts(tx, scope, {}));
    const own = await database.withTenantScope(scope, (tx) => repository.listOpenAlerts(tx, scope, { from: '2026-12-01' }, 'dono-fix-ds-d'));
    expect(all).toEqual([]);
    expect(own).toEqual([]);
  });

  it('M2: as regras padrão instaladas incluem a "Venda ao consumidor" (NFC-e, CFOP 5.102) e o banco a aceita', async () => {
    const profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(database), clock });
    const installed = await profiles.installDefaultOperationRules({ scope, actorId: 'dono-fix-ds-d', audit: async () => undefined });
    expect(installed.created).toBe(DEFAULT_OPERATION_RULES.length);
    const rows = await admin.query<{ default_key: string; document_type: string; cfop_internal: string | null; cfop_interstate: string | null }>(
      "SELECT default_key, document_type, cfop_internal, cfop_interstate FROM fiscal_operation_rules WHERE tenant_id = $1 AND company_id = $2 AND default_key = 'venda_consumidor'",
      [tenantId, companyId]);
    expect(rows.rows).toEqual([{ default_key: 'venda_consumidor', document_type: 'nfce', cfop_internal: '5102', cfop_interstate: null }]);
  });
});
