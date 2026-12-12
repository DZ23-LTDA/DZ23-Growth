/**
 * F4-H2: monta a emissão automática no worker fiscal com as MESMAS peças da rota da venda (H1) e da emissão da D4 — sem o
 * Fastify: leitores de origem e rascunho do Postgres, prévia da C5 (perfil, regras e tabelas oficiais), emissão da D4 com
 * cota do plano, cofre do corpo e AccountingEvent (H3), e a guarda do certificado removido. O previewHash é o mesmo da tela.
 *
 * Trilha: requisição sintética do sistema (actorKind `system`, `sistema:emissao-automatica`), como as rotinas da F3.
 * O arquivo XML/PDF da nota autorizada fica para a rotina `arquivo-fiscal-pendente` (não segura a rodada).
 */
import { FiscalAccountingRecorder } from '../../accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { BillingRepositoryFactory, BillingService, InMemoryBillingRepository, createBillingPlansFromEnv } from '../../billing/index.js';
import { EstablishmentError, EstablishmentService, postgresEstablishmentBackend } from '../../establishments/index.js';
import { PostgresFiscalReferenceRepository } from '../../fiscal-reference/fiscal-reference.repository.js';
import { postgresCertificateStore, withCertificateRemovalGuard } from '../certificates/index.js';
import { dispatchFiscalOriginReaders } from '../dce/index.js';
import { FiscalIssuanceService, createTaxFiscalDocumentComposer, manualFiscalOriginReader, postgresFiscalIssuanceBackend, providerRequestVaultFromSecret } from '../issuance/index.js';
import { FiscalProfileService, postgresFiscalProfileBackend } from '../profile/index.js';
import { postgresFiscalFinanceContract, withSettlementEffects } from '../settlement/index.js';
import { PostgresTaxCalculationRepository } from '../tax-engine/calculation.repository.js';
import { fiscalCodeLookupFromRepository } from '../tax-engine/engine-ports.js';
import { FiscalPreviewService } from '../tax-engine/preview.service.js';
import { PostgresTaxRuleRepository, createTaxRuleResolver } from '../tax-rules/index.js';
import { FiscalAutoIssueConsumer } from './auto-issue.consumer.js';
import { createAutoIssueIssuer } from './auto-issue.issuer.js';
import { postgresAutoIssueBackend } from './auto-issue.repository.js';
import { AUTO_ISSUE_ACTOR } from './auto-issue.types.js';
import { withOriginDrafts } from './origin-composer.js';
import { postgresOriginDraftDependencies } from './origin-drafts.js';
import { OriginFiscalService } from './origin-fiscal.service.js';
import { PostgresFiscalOriginLinkRepository } from './origin-links.repository.js';
import { postgresFiscalOriginSources } from './origin-sources.js';
import { salesFiscalOriginReaders } from './index.js';
import { StandingApprovalService } from './standing-approval.service.js';

import type { FastifyRequest } from 'fastify';
import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalIssuanceBackend, FiscalProviderResolver } from '../issuance/index.js';
import type { FiscalPreviewContext } from '../tax-engine/preview.service.js';
import type { FiscalAutoIssueJobRuntime } from './auto-issue.job.js';
import type { AutoIssueAudit } from './auto-issue.types.js';
import type { FiscalOriginLinkRepository } from './origin-links.repository.js';

/** Monta o runtime da rodada (uma empresa) com o banco e o roteador de provedores do worker. */
export function postgresFiscalAutoIssueRuntime(ctx: FinanceJobContext, parts: { config: ConfigService; providers: FiscalProviderResolver }): FiscalAutoIssueJobRuntime {
  const { database } = ctx;
  const clock = { now: () => new Date(ctx.now.getTime()) };
  const establishments = new EstablishmentService(postgresEstablishmentBackend(database));
  const profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(database), clock });
  const context: FiscalPreviewContext = {
    async establishment(scope, id) {
      try {
        const found = await establishments.get(scope, id);
        return { id: found.id, uf: found.uf, cityIbge: found.cityIbge, active: found.active };
      } catch (error) {
        if (error instanceof EstablishmentError && error.code === 'ESTABLISHMENT_NOT_FOUND') return null;
        throw error;
      }
    },
    profileAt: (scope, id, factDate, knownAt) => profiles.profileAt(scope, id, factDate, knownAt),
    operationRuleAt: (scope, ruleId, factDate, knownAt) => profiles.operationRuleAt(scope, ruleId, factDate, knownAt),
  };
  const references = new PostgresFiscalReferenceRepository(database);
  const preview = new FiscalPreviewService({
    context, resolver: createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(database), clock }),
    codes: (tenantId) => fiscalCodeLookupFromRepository(references, tenantId), clock,
  });
  const sources = postgresFiscalOriginSources(database);
  const drafts = postgresOriginDraftDependencies(database, clock);
  const backend = postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>;
  const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(sources), manualFiscalOriginReader());
  const calculations = new PostgresTaxCalculationRepository();
  const billing = new BillingService(new BillingRepositoryFactory(parts.config, database, {
    fallbackRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(parts.config.env) }),
  }));
  // F4-H4: a nota que a emissão automática autoriza retém no título (contrato F3↔F4); a trilha da F3 grava como sistema.
  const contractTrail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: parts.config.env.AUDIT_IP_SALT, nodeEnv: parts.config.env.NODE_ENV });
  const contractRequest = { id: 'worker:emissao-automatica', ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const contract = postgresFiscalFinanceContract({ calculations, audit: (event, tx, actor) => recordAuditMaybeInForeignTransaction(contractTrail, contractRequest, {
    ...event, actorKind: 'system', actorId: actor.actorId,
  }, tx) });
  const issuance = new FiscalIssuanceService<unknown>({
    backend,
    origins,
    composer: withOriginDrafts(createTaxFiscalDocumentComposer(preview), drafts),
    calculations,
    providers: withCertificateRemovalGuard(parts.providers, postgresCertificateStore(database)),
    quota: {
      assertAvailable: (scope) => billing.limits.assertMonthlyAvailable({ ...scope, key: 'fiscalDocumentsPerMonth' }),
      consume: async (scope) => { await billing.limits.consume({ ...scope, key: 'fiscalDocumentsPerMonth' }); },
      refund: (scope) => billing.limits.refund({ ...scope, key: 'fiscalDocumentsPerMonth' }),
    },
    clock,
    logger: { error: (payload, message) => ctx.logger.error(payload, message) },
    requestVault: providerRequestVaultFromSecret(parts.config.get('JWT_SECRET')),
    accounting: withSettlementEffects(new FiscalAccountingRecorder({ calculations }), contract.settlement),
  });
  const links = new PostgresFiscalOriginLinkRepository() as unknown as FiscalOriginLinkRepository<unknown>;
  const originFiscal = new OriginFiscalService<unknown>({ backend, origins, drafts, preview, issuance, links });
  const port = createAutoIssueIssuer<unknown>({
    backend, origins, originFiscal, issuance, links, headOffice: (scope) => drafts.headOffice(scope),
    sales: {
      saleContract: (scope, id) => backend.transaction(scope, async (tx) => {
        const sale = await sources.sale(tx as DatabaseTransaction, scope, id);
        return sale ? { contractId: sale.contractId ?? null } : null;
      }),
      contractBillings: (scope, contractId) => backend.transaction(scope, async (tx) => (await sources.contractBillings(tx as DatabaseTransaction, scope, contractId))
        .map((billing) => ({ id: billing.id, salesDocumentId: billing.salesDocumentId ?? null, status: billing.status }))),
    },
    logger: { error: (payload, message) => ctx.logger.error(payload, message) },
  });
  const autoBackend = postgresAutoIssueBackend(database);
  const approvals = new StandingApprovalService({
    backend: autoBackend,
    establishments: async (scope, id) => {
      try {
        const found = await establishments.get(scope, id);
        return { id: found.id, name: found.name, cnpj: found.cnpj, active: found.active, headOffice: found.isHeadOffice };
      } catch (error) {
        if (error instanceof EstablishmentError && error.code === 'ESTABLISHMENT_NOT_FOUND') return null;
        throw error;
      }
    },
  });
  const consumer = new FiscalAutoIssueConsumer({ backend: autoBackend, approvals, port, clock, logger: { error: (payload, message) => ctx.logger.error(payload, message) } });

  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: parts.config.env.AUDIT_IP_SALT, nodeEnv: parts.config.env.NODE_ENV });
  const systemRequest = { id: 'worker:emissao-automatica', ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const record = (event: Parameters<AutoIssueAudit>[1] | Parameters<FiscalAutoIssueJobRuntime['issueAudit']>[0], tx: unknown) =>
    recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope: ctx.scope, actorKind: 'system', actorId: AUTO_ISSUE_ACTOR },
      tx as DatabaseTransaction | undefined);
  return {
    consumer,
    audit: (_scope, event, tx) => record(event, tx),
    issueAudit: (event, tx) => record(event, tx),
  };
}
