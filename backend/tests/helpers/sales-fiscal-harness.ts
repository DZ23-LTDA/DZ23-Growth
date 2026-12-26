import { InMemoryCatalogRepository } from '../../api/src/catalog/index.js';
import { dispatchFiscalOriginReaders } from '../../api/src/fiscal/dce/index.js';
import {
  FiscalIssuanceService,
  createTaxFiscalDocumentComposer,
  inMemoryFiscalIssuanceBackend,
  isLiveFiscalStatus,
  manualFiscalOriginReader,
} from '../../api/src/fiscal/issuance/index.js';
import {
  InMemoryFiscalOriginLinkRepository,
  OriginFiscalService,
  inMemoryFiscalOriginSources,
  salesFiscalOriginReaders,
  withManualIdentification,
  withOriginDrafts,
} from '../../api/src/fiscal/origins/index.js';
import { FiscalPreviewService } from '../../api/src/fiscal/tax-engine/preview.service.js';
import { InMemoryPartiesRepository } from '../../api/src/parties/index.js';
import { POS_SYSTEM_ACTOR, posConsumerPartyId } from '../../api/src/pos/pos-sales.bridge.js';
import { InMemoryPricingRepository } from '../../api/src/pricing/index.js';
import { InMemoryContractsRepository } from '../../api/src/recurring-contracts/in-memory-contracts.repository.js';
import { InMemorySalesRepository } from '../../api/src/sales/index.js';
import { staticSaleFiscalView } from '../../api/src/sales/sales-fiscal-view.js';
import { SalesService, inMemorySalesStore } from '../../api/src/sales/sales.service.js';
import {
  MATRIZ,
  OPERATION_ID,
  catalogRepository,
  fakePreviewContext,
  officialCodeLookup,
  operationFor,
  recordScenarioRules,
  resolverOf,
} from './fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, calculations, fakeQuota, fakeResolver } from './fiscal-issuance-fakes.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './sales-test-ports.js';

import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { Establishment } from '../../api/src/establishments/establishment.types.js';
import type { FiscalActorContext, FiscalAuditEventInput, FiscalProviderResolver, FiscalScope } from '../../api/src/fiscal/issuance/index.js';
import type { PosSaleFiscalStatus } from '../../api/src/fiscal/origins/index.js';
import type { SaleFiscalDocumentSummary } from '../../api/src/sales/sales.ports.js';
import type { SalesContext } from '../../api/src/sales/sales.service.js';
import type { ScenarioRule } from './fiscal-cenarios.js';

/*
 * F4-H1: tudo em memória para os testes de emitir nota a partir da venda, do contrato e do PDV (dados SINTETICOS):
 * pessoas, catálogo, vendas, contratos, a prévia real da C5 (catálogo nacional + reforma, tabelas oficiais de códigos,
 * ICMS interno de SP SINTETICO), a emissão real da D4 com provedor falso e o serviço da H1.
 */

export const TODAY = '2026-12-10';
export const NOW = '2026-12-20T12:00:00.000Z';
export const NFE_RULE = OPERATION_ID;
export const NFCE_RULE = '0c5a0000-0000-4000-8000-00000000b002';
export const NFSE_RULE = '0c5a0000-0000-4000-8000-00000000b003';
const ICMS_SP: ScenarioRule = { id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 };
const REFORM = { cstIbsCbs: '000', cclasstrib: '000001' };

export function matrizSintetica(overrides: Partial<Establishment> = {}): Establishment {
  return {
    id: MATRIZ, companyId: 'empresa', isHeadOffice: true, name: 'Matriz SINTETICO', cnpj: '12345678000195', stateRegistration: null,
    stateRegistrationUf: null, municipalRegistration: '12345', cityIbge: '3550308', uf: 'SP',
    address: { street: 'Rua SINTETICO', number: '1', district: 'Centro', postalCode: '01001000', complement: null }, timeZone: 'America/Sao_Paulo',
    active: true, missingFiscalData: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  };
}

/** `providers`: o emissor da emissão (padrão: o provedor falso que autoriza); o teste ponta a ponta passa o adaptador real. */
export async function salesFiscalHarness(scope: FiscalScope, options: { providers?: FiscalProviderResolver;
  liveReturn?: (saleId: string) => Promise<SaleFiscalDocumentSummary | null> } = {}) {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const contracts = new InMemoryContractsRepository();
  const fiscal = inMemoryFiscalIssuanceBackend();
  const links = new InMemoryFiscalOriginLinkRepository();
  const clock = { now: () => new Date(NOW) };

  const documentsForSale = async (_scope: FiscalScope, saleId: string): Promise<SaleFiscalDocumentSummary[]> => {
    const linked = new Set(links.rows.filter((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId && row.salesDocumentId === saleId)
      .map((row) => row.fiscalDocumentId));
    const { rows } = await fiscal.transaction(scope, (tx) => fiscal.repository.list(tx, scope, { limit: 100 }));
    return rows.filter((row) => (row.origin.kind === 'venda' && row.origin.id === saleId) || linked.has(row.id)).map((row) => ({
      id: row.id, type: row.type, status: row.status, live: isLiveFiscalStatus(row.status), number: row.number, series: row.series,
      attempt: row.attempt, createdAt: row.createdAt,
    }));
  };
  const store = inMemorySalesStore(salesRepository, { fiscal: staticSaleFiscalView(documentsForSale, options.liveReturn ? (_scope, saleId) => options.liveReturn!(saleId) : undefined) });
  const sales = new SalesService({
    store, lookups: { parties, catalog, pricing }, receivables: new RecordingReceivablesPort(scope), commissions: new RecordingCommissionsPort(),
    inventory: new RecordingInventoryPort(), today: () => TODAY,
  });

  // Cadastros SINTETICOS.
  const cliente = await parties.create(undefined, scope, {
    kind: 'pj', roles: ['customer'], name: 'Cliente Contribuinte SINTETICO', buyerType: 'particular', document: { kind: 'cnpj', value: '11222333000181' },
    stateRegistration: '110042490114', stateRegistrationUf: 'SP', taxpayerIndicator: 'contribuinte',
    addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }],
  }, 'user-dono');
  const semEndereco = await parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'Cliente Sem Endereço SINTETICO' }, 'user-dono');
  await parties.create(undefined, scope, { id: posConsumerPartyId(scope), kind: 'pf', roles: ['customer'], name: 'Consumidor final' }, POS_SYSTEM_ACTOR);
  const mesa = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Mesa SINTETICO', sku: 'MESA', unit: 'UN', salePriceCents: 100000, fiscal: { ncm: '94036000', origin: 0 },
  }, 'user-dono'));
  const cadeira = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Cadeira SINTETICO', sku: 'CAD', unit: 'UN', salePriceCents: 25000, fiscal: { ncm: '94017100', origin: 0 },
  }, 'user-dono'));
  const semNcm = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Luminária SINTETICO', sku: 'LUM', unit: 'UN', salePriceCents: 5000,
  }, 'user-dono'));
  const suporte = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Suporte técnico SINTETICO', sku: 'SUP', unit: 'H', salePriceCents: 150000, fiscal: { serviceCodeLc116: '01.07' },
  }, 'user-dono'));

  // Motor (C5) com as regras de operação SINTETICAS: NF-e, NFC-e e NFS-e.
  const taxRules = catalogRepository();
  recordScenarioRules(taxRules, [ICMS_SP], scope);
  const context = fakePreviewContext({}, scope.companyId);
  context.state.operations.set(NFE_RULE, operationFor({ name: 'Venda de mercadoria SINTETICO', ibsCbs: REFORM }));
  context.state.operations.set(NFCE_RULE, operationFor({ id: NFCE_RULE, name: 'Venda ao consumidor SINTETICO', documentType: 'nfce', ibsCbs: REFORM }));
  context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Prestação de serviço SINTETICO', documentType: 'nfse', cfopInternal: null,
    cfopInterstate: null, cfopExport: null, icms: { cst: null }, pisCofins: { cst: '01' }, iss: { lc116: '0107', ratePpm: 20000, retained: false }, ibsCbs: REFORM }));
  const preview = new FiscalPreviewService({ context, resolver: resolverOf(taxRules), codes: () => officialCodeLookup(), clock });

  const establishments = new Map<string, Establishment>([[MATRIZ, matrizSintetica({ companyId: scope.companyId })]]);
  const drafts = {
    establishment: async (_scope: FiscalScope, id: string) => establishments.get(id.toLowerCase()) ?? null,
    headOffice: async () => ({ id: MATRIZ }),
    operationRules: async () => [...context.state.operations.values()],
  };

  // Situação das vendas no caixa (`pos_sales`): o espelho em Vendas só é cancelado depois, pela sincronização.
  const posSales = new Map<string, PosSaleFiscalStatus>();
  const sources = inMemoryFiscalOriginSources({ sales: salesRepository, parties, catalog, contracts, posSales });
  // ONB-T18: a emissão manual com a identificação do cadastro (como no app).
  const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(sources), withManualIdentification(manualFiscalOriginReader(), sources));
  const provider = new FakeFiscalProvider();
  // NFS-e municipal: a prova é número + código de verificação (catálogo da D1b).
  provider.issueScript = (_reference, type) => (type === 'nfse' ? authorizedOutcome(type, 1, { verificationCode: 'VERIF-SINTETICO' }) : authorizedOutcome(type));
  const providers = options.providers ?? fakeResolver(provider);
  const issuanceComposer = withOriginDrafts(createTaxFiscalDocumentComposer(preview), drafts);
  const calculationSink = calculations();
  const quota = fakeQuota();
  const issuance = new FiscalIssuanceService({ backend: fiscal, origins, composer: issuanceComposer, calculations: calculationSink, providers, quota, clock });
  const service = new OriginFiscalService({ backend: fiscal, origins, drafts, preview, issuance, links, clock });

  const audits: FiscalAuditEventInput[] = [];
  const salesAudits: AuditEvent[] = [];
  const actor = (actorId = 'user-dono', ownOnly = false): FiscalActorContext => ({
    ...scope, actorId, actorKind: 'pessoa', ownOnly, audit: async (event) => { audits.push(event); },
  });
  const salesContext = (actorId = 'user-dono'): SalesContext => ({
    scope, actorId, canApprove: true, audit: async (event) => { salesAudits.push(event); }, authorize: () => undefined,
  });

  /** Venda confirmada (com a regra de operação, se informada). */
  const sale = (items: Array<{ itemId: string; quantity: string; unitPriceCents: number }>, options: { partyId?: string; ruleId?: string; key?: string } = {}) =>
    sales.create(salesContext(), {
      kind: 'venda', idempotencyKey: options.key ?? `venda-${Math.random().toString(36).slice(2)}`, partyId: options.partyId ?? cliente.id, items,
      ...(options.ruleId ? { fiscalOperationRuleId: options.ruleId } : {}),
    });

  /** Contrato com a cobrança da competência gerada (venda de origem `contrato`). */
  const contractCycle = async (competence: string) => {
    const contract = await contracts.transaction((tx) => contracts.create(tx, scope, {
      number: 1, partyId: cliente.id, ownerId: 'user-dono', status: 'ativo',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-11-01', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 5, installmentsPerBilling: 1 },
      items: [{ itemId: suporte.id, description: 'Suporte técnico SINTETICO', quantity: '1', unitPriceCents: 150000 }],
    }, 'user-dono'));
    const generated = await store.transaction(scope, (tx) => sales.createConfirmedSaleInTransaction(tx, salesContext('sistema:cobranca-recorrente'), {
      idempotencyKey: `contrato-${contract.id}-${competence}`, origin: 'contrato', contractId: contract.id, partyId: cliente.id,
      items: [{ itemId: suporte.id, quantity: '1', unitPriceCents: 150000 }], fiscalOperationRuleId: NFSE_RULE,
    }));
    const billing = await contracts.transaction((tx) => contracts.insertBillingOnce(tx, scope, {
      contractId: contract.id, competence, dueDate: `${competence}-10`, amountCents: 150000, salesDocumentId: generated.id,
    }, 'sistema'));
    return { contract, billing: billing!, sale: generated };
  };

  /** Venda do PDV já espelhada em Vendas (o espelho é o que a ponte do PDV grava). */
  const posSale = async (posSaleId: string, items: Array<{ itemId: string; quantity: string; unitPriceCents: number }>, partyId = posConsumerPartyId(scope)) => {
    posSales.set(posSaleId.toLowerCase(), 'concluida');
    return store.transaction(scope, (tx) => sales.createConfirmedSaleInTransaction(tx, salesContext(POS_SYSTEM_ACTOR), {
      idempotencyKey: `pdv-venda:${posSaleId}`, origin: 'pdv', partyId, items, overrideCreditLimit: true,
    }));
  };
  /** Cancelamento gravado no caixa, antes de a sincronização cancelar o espelho. */
  const cancelAtCashier = (posSaleId: string) => { posSales.set(posSaleId.toLowerCase(), 'cancelada'); };

  return {
    scope, parties, catalog, salesRepository, contracts, store, sales, fiscal, links, preview, context, establishments, drafts, provider, providers,
    issuance, issuanceComposer, calculationSink, quota, service, origins, audits, salesAudits, actor, salesContext, sale, contractCycle, posSale,
    cancelAtCashier,
    cliente, semEndereco, mesa, cadeira, semNcm, suporte,
  };
}

export type SalesFiscalHarness = Awaited<ReturnType<typeof salesFiscalHarness>>;
