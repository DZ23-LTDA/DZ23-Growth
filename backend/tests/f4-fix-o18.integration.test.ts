import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { isDeepStrictEqual } from 'node:util';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { postgresAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { postgresFiscalOriginSources, postgresOriginDraftDependencies, salesFiscalOriginReaders, withOriginDrafts } from '../api/src/fiscal/origins/index.js';
import { SettlementLinkConsumer, postgresSettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { DrizzleSalesRepository } from '../api/src/sales/sales.repository.js';
import { businessToday } from '../shared/src/finance.js';
import { validEnv } from './helpers/env.js';
import { runRoundsUntil } from './helpers/event-rounds.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeQuota, fakeResolver, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FiscalIssuanceBackend, FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-FIX-O18 no Postgres real (banco descartável dz23_fixo18, todas as migrações), como dz23_app:
 *   - R5: a lista e a contagem de pendências da emissão automática por estabelecimento incluem a pendência SEM estabelecimento
 *     (o sino já a contava);
 *   - decisão do coordenador (aviso durável): o título que a conferência da liquidação deixa para trás vira registro na trilha de
 *     auditoria (empresa, título, só o código do erro), na mesma transação em que o cursor passa; enquanto não for conferido de novo
 *     continua "aberto" (a rotina segue com falha na saúde); conferido, ganha o registro da volta.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-f4-fix-o18', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE_ACTOR: FinanceActor = { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' };
const API_ACTOR: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-FIX-O18: pendências sem estabelecimento e aviso durável do vínculo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let company: Scope;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({
      audit: (event, tx, actor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx),
    }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O18', 'active')", [tenantId, `tenant-fixo18-${tenantId}`]);
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-O18', 'active')",
      [companyId, tenantId, `company-fixo18-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:fix-o18') RETURNING id::text AS id`, [tenantId, companyId]);
    company = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    await database.withTenantScope(company, (tx) => provisionFinanceDefaults(tx, company));
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('R5: pendência sem estabelecimento entra na lista e na contagem do estabelecimento (como no sino)', async () => {
    const backend = postgresAutoIssueBackend(database);
    const pending = (establishmentId: string | null) => ({
      id: randomUUID(), establishmentId, eventId: randomUUID(), eventSeq: '1', dedupeKey: 'erro', kind: 'nao_emitida' as const,
      reasonCode: 'AUTO_ISSUE_UNEXPECTED_ERROR', message: 'Nota não emitida automaticamente: erro inesperado (SINTETICO).', originKind: null, originId: null,
      salesDocumentId: null, fiscalDocumentId: null, standingApprovalId: null, createdBy: 'sistema:emissao-automatica',
    });
    await backend.transaction(company, async (tx) => {
      expect(await backend.repository.insertPending(tx, company, pending(null))).toBe(true);
      expect(await backend.repository.insertPending(tx, company, pending(company.establishmentId))).toBe(true);
    });
    const seen = await backend.transaction(company, async (tx) => ({
      bell: await backend.repository.countOpenPendings(tx, company, company.establishmentId),
      list: await backend.repository.listPendings(tx, company, { status: 'aberta', establishmentId: company.establishmentId, limit: 10 }),
      count: await backend.repository.countPendings(tx, company, { status: 'aberta', establishmentId: company.establishmentId }),
    }));
    expect(seen.bell).toBe(2);
    expect(seen.list).toHaveLength(2);
    expect(seen.list.map((item) => item.establishmentId).sort()).toEqual([company.establishmentId, null].sort());
    expect(seen.count).toBe(2);
  });

  it('aviso durável: o título deixado para trás vai à trilha (título + código), fica aberto e sai quando conferido de novo', async () => {
    const titles = [];
    for (let index = 0; index < 2; index += 1) {
      const saleId = randomUUID();
      titles.push(await database.withTenantScope(company, (tx) => ledger.createDocument(tx, SALE_ACTOR, company, {
        direction: 'receber', description: 'Venda SINTETICO FIX-O18', competenceDate: '2026-12-10', origin: 'venda', originRef: saleId, ownerId: 'dono-1',
        allocations: [{ categoryId: defaultCategoryId(company, 'servicos'), amountCents: 10_000 }],
        installments: [{ dueDate: '2027-01-10', amountCents: 10_000 }], idempotencyKey: `venda-fixo18-${saleId}`,
      })));
    }
    const [broken, fine] = titles;
    let fixed = false;
    const consumer = new SettlementLinkConsumer({
      backend: postgresSettlementConsumerBackend(database),
      service: { recomputeForFinanceDocument: async (_tx, _scope, id) => {
        if (id === broken!.document.id && !fixed) throw Object.assign(new Error('detalhe interno SINTETICO'), { code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED' });
        return 0;
      } },
    });
    await consumer.run(company);
    for (const title of [broken!, fine!]) {
      await database.withTenantScope(company, (tx) => ledger.settle(tx, API_ACTOR, company, {
        installmentId: title.installments[0]!.id, paidOn: businessToday(), bankAccountId: defaultBankAccountId(company), method: 'pix', principalCents: 10_000,
        fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-fixo18-${title.document.id}`,
      }));
    }
    // FIX-O21B (T-O20-04): o título só fica para trás na 3ª rodada que de fato chega ao evento (SETTLEMENT_LINK_MAX_ATTEMPTS); escrita
    // em outro banco do mesmo servidor atrasa o cursor e pode somar rodadas sem tentativa. Espera o estado (título deixado para trás),
    // exigindo que nenhuma rodada anterior desista dele e que a desistência não venha antes da 3ª rodada.
    const gaveUp = await runRoundsUntil(() => consumer.run(company), (round) => round.skipped >= 1);
    expect(gaveUp.rounds).toBeGreaterThanOrEqual(3);
    expect(gaveUp.results.slice(0, -1).every((round) => round.skipped === 0)).toBe(true);
    expect(gaveUp.last).toMatchObject({ skipped: 1, openSkipped: 1 });
    const trail = async () => (await admin.query<{ action: string; record_id: string; actor_kind: string; summary: string }>(
      `SELECT action, record_id, actor_kind, summary FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND resource = 'fiscal_settlement_link' ORDER BY occurred_at, id`,
      [company.tenantId, company.companyId])).rows;
    const skipped = await trail();
    expect(skipped).toEqual([expect.objectContaining({ action: 'fiscal.settlement_link.skipped', record_id: broken!.document.id, actor_kind: 'system' })]);
    expect(skipped[0]!.summary).toContain('FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED');
    expect(skipped[0]!.summary).not.toContain('detalhe interno');
    // Sem evento novo, continua aberto enquanto falhar; corrigido, volta e sai do aviso.
    expect(await consumer.run(company)).toMatchObject({ openSkipped: 1 });
    fixed = true;
    expect(await consumer.run(company)).toMatchObject({ openSkipped: 0 });
    expect((await trail()).map((row) => row.action)).toEqual(['fiscal.settlement_link.skipped', 'fiscal.settlement_link.recovered']);
    expect(await consumer.run(company)).toMatchObject({ openSkipped: 0 });
  }, 30_000);

  it('origem determinística: duas leituras da MESMA venda dão o mesmo retrato (linhas gravadas fora da ordem física) e N emissões sem "a operação mudou"', async () => {
    const scope = { tenantId: company.tenantId, companyId: company.companyId };
    await admin.query(`UPDATE company_establishments SET uf = 'SP', city_ibge = '3550308', street = 'Rua SINTETICA', address_number = '100', district = 'Centro',
      postal_code = '01001000' WHERE id = $1`, [company.establishmentId]);
    const actor = 'vendedor-sintetico-o18';
    const parties = new DrizzlePartiesRepository(database);
    const catalog = new DrizzleCatalogRepository(database);
    // Cliente SEM endereço principal: o destinatário é o 1º endereço da lista (o de cobrança, posição 0).
    const customer = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, {
      kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO O18', document: { kind: 'cnpj', value: '11222333000181' }, taxpayerIndicator: 'nao_contribuinte',
      addresses: [
        { kind: 'cobranca', street: 'Rua Cobranca', number: '1', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' },
        { kind: 'entrega', street: 'Rua Entrega', number: '2', district: 'Centro', city: 'Rio de Janeiro', cityIbge: '3304557', state: 'RJ', postalCode: '20010000' },
      ],
    }, actor));
    const products = [];
    for (const name of ['Mesa', 'Cadeira', 'Banco']) {
      products.push(await database.withTenantScope(scope, (tx) => catalog.create(tx, scope, {
        type: 'produto', format: 'simples', name: `${name} SINTETICO O18`, sku: `${name.toUpperCase()}-O18-${randomUUID().slice(0, 8)}`, unit: 'UN', salePriceCents: 10000,
        fiscal: { ncm: '94036000', origin: 0 },
      }, actor)));
    }
    // A ordem física da tabela deixa de ser a do cadastro: o UPDATE grava a versão nova da linha no fim.
    await admin.query("UPDATE party_addresses SET street = street WHERE party_id = $1 AND kind = 'cobranca'", [customer.id]);
    let number = 900;
    const sale = async () => {
      number += 1;
      const created = await database.withTenantScope(scope, (tx) => new DrizzleSalesRepository(database).create(tx, scope, {
        kind: 'venda', number, partyId: customer.id, issueDate: '2026-12-10', ownerId: actor, origin: 'manual',
        items: products.map((product, index) => ({ itemId: product.id, description: `Item ${index + 1} SINTETICO`, quantity: String(index + 1), unitPriceCents: 10000 })),
        installments: [1, 2, 3].map((installment) => ({ number: installment, dueDate: `2027-0${installment}-10`, amountCents: 20000, method: 'pix' as const })),
      }, actor));
      // Só reescreve a MESMA linha (nada muda), para a versão nova ir ao fim da tabela; a trava da venda confirmada é um gatilho de
      // usuário, desligado só nesta transação do migrador.
      await admin.query('BEGIN');
      try {
        for (const table of ['sales_document_items', 'sales_document_installments']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query('UPDATE sales_document_items SET description = description WHERE document_id = $1 AND position = 0', [created.id]);
        await admin.query('UPDATE sales_document_installments SET due_date = due_date WHERE document_id = $1 AND number = 1', [created.id]);
        for (const table of ['sales_document_items', 'sales_document_installments']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
      return created;
    };
    const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(postgresFiscalOriginSources(database)), manualFiscalOriginReader());
    const read = (id: string) => database.withTenantScope(scope, (tx) => origins.read(tx, scope, { kind: 'venda', id }, { actorId: actor })) as Promise<FiscalOriginSnapshot>;
    const first = await sale();
    const [a, b] = [await read(first.id), await read(first.id)];
    expect(isDeepStrictEqual(a, b)).toBe(true);
    const payload = (a.payload as { origin: { recipient: { uf: string | null }; items: unknown[]; installments: Array<{ number: number }> } }).origin;
    expect(payload.recipient.uf).toBe('SP');
    expect(payload.items).toHaveLength(3);
    expect(payload.installments.map((installment) => installment.number)).toEqual([1, 2, 3]);

    // N emissões de vendas assim pela emissão real (preparo + reconferência na transação): nenhuma "a operação mudou" espúria.
    const clock = { now: () => new Date() };
    const drafts = { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [operationFor({ name: 'Venda SINTETICO O18' })] };
    const composer = fakeComposer();
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>, origins, composer: withOriginDrafts(composer, drafts),
      calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock: emissionClock,
    });
    const statuses = [];
    for (const created of [first, await sale(), await sale(), await sale(), await sale()]) {
      const issued = await issuance.issue({ ...scope, actorId: actor, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined },
        { origin: { kind: 'venda', id: created.id }, type: 'nfe', establishmentId: company.establishmentId, previewHash: composer.previewHash(),
          idempotencyKey: `chave-o18-origem-${randomUUID()}` });
      statuses.push(issued.document.status);
    }
    expect(statuses).toEqual(['autorizada', 'autorizada', 'autorizada', 'autorizada', 'autorizada']);
  }, 60_000);
});
