import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  PostgresSettlementLinkRepository,
  SettlementLinkConsumer,
  postgresFiscalFinanceContract,
  postgresSettlementConsumerBackend,
  withSettlementEffects,
} from '../api/src/fiscal/settlement/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { businessToday } from '../shared/src/finance.js';
import { validEnv } from './helpers/env.js';
import { runRoundsUntil } from './helpers/event-rounds.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';

/*
 * F4-J2 (defeito achado no navegador): nota da VENDA autorizada na hora (o emissor responde "autorizada" no próprio pedido,
 * como o open_notas_br v2) nunca ganhava o vínculo nota × título. A emissão chama a porta contábil (H3) com o efeito da H4
 * DENTRO da transação da emissão, mas o vínculo nota ↔ origem (`fiscal_document_origins`) só é gravado DEPOIS, por quem pediu
 * a emissão; o leitor da H4 achava a venda só por essa tabela → sem venda, sem título, sem vínculo; e a rotina
 * `conferencia-liquidacao` só recalcula vínculos que já existem. Resultado na tela: "Nenhum título do financeiro está ligado a
 * esta nota ainda", mesmo depois de receber. A nota já guarda a origem (`fiscal_documents.origin_kind/origin_id`).
 * Postgres real, como dz23_app. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-f4-j2-vinculo', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const SALE_ACTOR: FinanceActor = { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' };
const API_ACTOR: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-J2: vínculo nota × título quando a nota da venda é autorizada no próprio pedido', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let contract: ReturnType<typeof postgresFiscalFinanceContract>;
  let scope: Scope;
  let seq = 0;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const ledgerAudit = (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction, actor: FinanceActor) =>
      audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: ledgerAudit }));
    // Nota sem retenção (o caso comum da NF-e de mercadoria).
    contract = postgresFiscalFinanceContract({ audit: ledgerAudit, calculations: { get: async () => ({ result: { items: [] } }) } });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-J2', 'active')", [tenantId, `tenant-f4j2-${tenantId}`]);
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-J2', 'active')",
      [companyId, tenantId, `company-f4j2-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:f4-j2') RETURNING id::text AS id`, [tenantId, companyId]);
    scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('a emissão da venda autorizada na hora cria o vínculo com o título, e o recebimento deixa o vínculo conferido', async () => {
    const saleId = randomUUID();
    const title = await database.withTenantScope(scope, (tx) => ledger.createDocument(tx, SALE_ACTOR, scope, {
      direction: 'receber', description: 'Venda SINTETICO F4-J2', competenceDate: '2026-12-10', origin: 'venda', originRef: saleId, ownerId: 'dono-1',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_000 }],
      installments: [{ dueDate: '2027-01-10', amountCents: 10_000 }], idempotencyKey: `venda-f4j2-${saleId}`,
    }));

    // Como o app monta: a porta contábil da H3 embrulhada pelo efeito da H4; o provedor autoriza no próprio pedido.
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++seq);
    const calculations = new PostgresTaxCalculationRepository();
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations, providers: fakeResolver(provider),
      quota: fakeQuota(), clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
      accounting: withSettlementEffects(new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones }), contract.settlement),
    });
    const { document } = await issuance.issue({ tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined },
      { origin: { kind: 'venda', id: saleId }, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(), idempotencyKey: `chave-f4j2-${saleId}` });
    expect(document.status).toBe('autorizada');
    // O vínculo nota ↔ origem ainda NÃO existe (ele é gravado depois, por quem pediu a emissão).
    expect((await admin.query('SELECT 1 FROM fiscal_document_origins WHERE fiscal_document_id = $1', [document.id])).rows).toHaveLength(0);

    const links = new PostgresSettlementLinkRepository();
    const created = await database.withTenantScope(scope, (tx) => links.listByFiscalDocument(tx, scope, document.id));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ financeDocumentId: title.document.id, grossCents: document.totals.documentCents });

    await database.withTenantScope(scope, (tx) => ledger.settle(tx, API_ACTOR, scope, {
      installmentId: title.installments[0]!.id, paidOn: businessToday(), bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents: 10_000, fineCents: 0,
      interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-f4j2-${saleId}`,
    }));
    const consumer = new SettlementLinkConsumer({ backend: postgresSettlementConsumerBackend(database), service: contract.settlement });
    // FIX-O21B (T-O20-04): sem supor uma rodada só (escrita em outro banco do mesmo servidor atrasa o cursor).
    const settled = await runRoundsUntil(() => consumer.run(scope), (round) => round.recomputed >= 1);
    expect(settled.last.recomputed).toBeGreaterThanOrEqual(1);
    const [link] = await database.withTenantScope(scope, (tx) => links.listByFiscalDocument(tx, scope, document.id));
    expect(link).toMatchObject({ financeDocumentId: title.document.id, settledCents: 10_000, differenceCents: document.totals.documentCents - 10_000 });
  }, 30_000);
});
