import { randomUUID } from 'node:crypto';

import { and, eq, isNull, sql } from 'drizzle-orm';

import { DEFAULT_BUSINESS_TIME_ZONE, businessToday } from '../../../shared/src/business-date.js';
import { formatBRL } from '../../../shared/src/money.js';
import { agreedCentsOf, installmentsWithTaxes, rescaleInstallments } from '../../../shared/src/price-installments.js';
import { DEFAULT_PRICE_TAX_MODE } from '../../../shared/src/price-tax.js';
import { SALE_CONFIRMED_EDITABLE_FIELDS, SALES_CANCELLED_STATUSES, SALES_EDITABLE_STATUSES, SALES_LIMITS } from '../../../shared/src/sales.js';
import { auditTrail } from '../audit-trail/audit-trail.schema.js';
import { DrizzleCatalogRepository } from '../catalog/catalog.repository.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { readPosMirrorMarker } from '../commissions/pos-commission.bridge.js';
import { NOTHING_SAVED, whoChanged } from '../database/row-version.js';
import { LEDGER_SALES_FINANCE_REF_FIELDS as SALES_FINANCE_REF_FIELDS, createLedgerFinanceRefs } from '../finance/ledger-finance-refs.js';
import { liveReturnMessage } from '../fiscal/events/returns/live-return.query.js';
import { DrizzlePartiesRepository, numericToCents } from '../parties/parties.repository.js';
import { parties as partiesTable } from '../parties/parties.schema.js';
import { readPosQuoteMarker } from '../pos/pos-quote-marker.js';
import { DrizzlePricingRepository } from '../pricing/pricing.repository.js';
import { PricingError } from '../pricing/pricing.types.js';
import { resolveUnitPrice } from '../pricing/resolve-price.js';
import { DrizzleDocumentSequenceRepository } from '../sequences/document-sequence.repository.js';
import { DocumentSequenceError, DocumentSequenceService } from '../sequences/document-sequence.service.js';
import { idempotentSalesId } from './idempotent-sales-id.js';
import { InMemorySalesRepository } from './in-memory-sales.repository.js';
import { SalesError } from './sales.errors.js';
import { isUuid, mergeSalesPatch, prepareSalesDocument, shownPriceTaxMode } from './sales-prepare.js';
import { DrizzleSalesRepository } from './sales.repository.js';
import { postgresSaleFiscalView } from './sales-fiscal-view.js';
import { addDays, canonicalQuantity, computeTotals, defaultInstallments, exceedsDiscountLimit, totalSumText } from './sales-totals.js';

import type { PartyReach } from '../parties/party-reach.js';
import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { PublicBuyerCode } from '../../../shared/src/public-buyer.js';
import type {
  SalesDiscount,
  SalesDocument,
  SalesDocumentKind,
  SalesDocumentStatus,
  SalesInstallment,
  SalesOrigin,
  SalesSettings,
} from '../../../shared/src/sales.js';
import type { AuditEvent } from '../audit-trail/index.js';
import type { CatalogItem, CatalogRepository, CatalogVariant } from '../catalog/catalog.types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { LedgerSalesFinanceRefField as SalesFinanceRefField, LedgerSalesFinanceRefs as SalesFinanceRefs, SalesFinanceRefsLookup } from '../finance/ledger-finance-refs.js';
import type { PartiesRepository, Party } from '../parties/parties.types.js';
import type { PricingRepository } from '../pricing/pricing.repository.js';
import type { PriceList, PricingCatalogItem } from '../pricing/pricing.types.js';
import type { InMemorySalesTransaction } from './in-memory-sales.repository.js';
import type { SaleContractCycle, SaleFiscalBlock, SalePrice, SalePricePort, SaleTaxesOnTop } from './sale-price.port.js';
import type { PreparedSalesDocument } from './sales-prepare.js';
import type { CommissionsPort, InventoryPort, ReceivablesPort, SaleFiscalDocumentSummary, SaleFiscalView, SaleReceivableStatus } from './sales.ports.js';
import type {
  SalesDocumentDraft,
  SalesDocumentPatch,
  SalesDraftItem,
  SalesListQuery,
  SalesListResult,
  SalesRepository,
  SalesScope,
} from './sales.types.js';

export { idempotentSalesId };

/**
 * F2-C4: serviço de vendas — orçamento → venda em 1 clique, pedidos, alçada de desconto e limite de
 * crédito. Não conhece HTTP nem o financeiro: a rota monta o `SalesContext` (escopo da sessão, quem
 * age, se pode aprovar, a trilha e a checagem de dono do perfil) e o efeito no financeiro, nas
 * comissões e no estoque sai pelas portas (`sales.ports.ts`), DENTRO da transação da venda — se
 * qualquer uma falhar, a venda inteira (número, documento, recebíveis, comissão, trilha) desfaz.
 *
 * Usado também por C7 (funil), D3/D4 (contratos), F2 (PDV) e I1 (busca):
 * `createConfirmedSaleInTransaction` roda na transação de quem chama.
 */

/* ------------------------------------------------------------------------------------------------
 * Erros da API
 * ---------------------------------------------------------------------------------------------- */

export type SalesApiErrorCode =
  | SalesErrorCodeForApi
  | 'SALES_PARTY_NOT_CUSTOMER'
  | 'SALES_ITEM_INACTIVE'
  | 'SALES_DISCOUNT_APPROVAL_REQUIRED'
  | 'CREDIT_LIMIT_EXCEEDED'
  | 'SALE_HAS_PAYMENTS'
  | 'SALES_INVALID_TRANSITION'
  | 'SALES_IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'SALES_PATCH_EMPTY'
  | 'SALES_DOCUMENT_CHANGED'
  | 'SALES_VERSION_REQUIRED'
  | 'SEQUENCE_CANNOT_GO_BACK'
  | 'SEQUENCE_INVALID_VALUE'
  | 'SEQUENCE_INVALID_KIND'
  | 'SEQUENCE_SCOPE_REQUIRED'
  | 'ACCESS_OWN_ONLY'
  | 'ACCESS_ACTION_DENIED'
  | 'ACCESS_SCOPE_DENIED'
  | 'SALES_FINANCE_REF_UNKNOWN'
  | 'SALE_FROM_POS'
  | 'SALES_QUOTE_CONVERTED_AT_POS'
  // F3-H3: troca do dono da venda confirmada.
  | 'SALE_OWNER_CHANGE_FORBIDDEN'
  | 'SALE_OWNER_CHANGE_NOT_ALLOWED'
  // F4-H1: venda com nota fiscal viva.
  | 'SALE_LOCKED_BY_FISCAL_DOCUMENT'
  // R27-B6: total com imposto por fora a conferir, nota que não vai sair e preço sem imposto sem como calcular.
  | 'SALES_TOTAL_CHANGED'
  | 'SALES_FISCAL_NOT_READY'
  | 'SALES_TAX_UNKNOWN'
  | 'FISCAL_RULES_OUTDATED'
  | PublicBuyerCode;

type SalesErrorCodeForApi = Exclude<SalesError['code'], 'SALES_TRANSITION_INVALID'>;

/** `{ code, message }` (+ `details`) com status HTTP; o tratador de erros da API devolve como veio. */
export class SalesApiError extends Error {
  readonly expose = true;

  constructor(
    readonly statusCode: number,
    readonly code: SalesApiErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SalesApiError';
  }
}

const SALES_ERROR_STATUS: Partial<Record<SalesError['code'], number>> = {
  SALES_INVALID: 400,
  SALES_DOCUMENT_NOT_FOUND: 404,
  SALE_LOCKED: 409,
  SALES_TRANSITION_INVALID: 409,
  SALES_ID_DUPLICATE: 409,
  SALES_NUMBER_DUPLICATE: 409,
  SALES_SOURCE_ALREADY_CONVERTED: 409,
  SALES_SERVICE_ORDER_ALREADY_BILLED: 409,
};

export function salesDocumentNotFound(): SalesApiError {
  return new SalesApiError(404, 'SALES_DOCUMENT_NOT_FOUND', new SalesError('SALES_DOCUMENT_NOT_FOUND').message);
}

function invalidTransition(): SalesApiError {
  return new SalesApiError(409, 'SALES_INVALID_TRANSITION', new SalesError('SALES_TRANSITION_INVALID').message);
}

/** Erros dos domínios (vendas, numeração, preço) → `{ code, message }` da API com o status certo. */
export function translateSalesError(error: unknown): unknown {
  if (error instanceof SalesError) {
    if (error.code === 'SALES_TRANSITION_INVALID') return invalidTransition();
    return new SalesApiError(SALES_ERROR_STATUS[error.code] ?? 422, error.code, error.message, error.details);
  }
  if (error instanceof DocumentSequenceError) {
    return new SalesApiError(error.code === 'SEQUENCE_CANNOT_GO_BACK' ? 409 : 422, error.code, error.message);
  }
  if (error instanceof PricingError) {
    if (error.code === 'PRICING_VARIANT_NOT_FOUND') return itemNotFound();
    if (error.code === 'PRICING_DATE_INVALID') return new SalesApiError(422, 'SALES_DATE_INVALID', new SalesError('SALES_DATE_INVALID').message);
  }
  return error;
}

function itemNotFound(): SalesApiError {
  return new SalesApiError(422, 'SALES_ITEM_NOT_FOUND', new SalesError('SALES_ITEM_NOT_FOUND').message);
}

/* ------------------------------------------------------------------------------------------------
 * Unidade de trabalho: o mesmo contrato para o Postgres e para a memória.
 * ---------------------------------------------------------------------------------------------- */

export interface SalesStore<Tx = unknown> {
  readonly repository: SalesRepository<Tx>;
  /** Abre a transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, número e trilha junto. */
  transaction<T>(scope: SalesScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Próximo número do tipo, sem buraco, na transação do documento (A3). */
  nextNumber(tx: Tx, scope: SalesScope, kind: SalesDocumentKind): Promise<number>;
  /** A transação do Postgres para a trilha gravar junto; na memória, nenhuma. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /**
   * F2-FIX6 (limite de crédito): trava a linha da pessoa até o fim da transação da venda e relê o
   * limite e a situação de crédito. Duas vendas do mesmo cliente ao mesmo tempo entram em fila: a
   * segunda só lê o valor em aberto depois que a primeira gravou (ou desfez). `null`: pessoa sumiu.
   * Sem ele (memória: as transações já são em série) vale o que foi lido antes da transação.
   */
  lockPartyCredit?(tx: Tx, scope: SalesScope, partyId: string): Promise<PartyCreditSnapshot | null>;
  /**
   * F2-FIX19 (idempotência, achado 3 do parecer da FIX17/18): a venda `saleId` foi liberada acima do
   * limite de crédito? No Postgres, a trilha `sales.credit_limit.override` da própria venda (gravada na
   * transação dela, lida com o RLS da empresa); na memória, o que `noteCreditOverride` anotou.
   */
  creditOverridden?(scope: SalesScope, saleId: string): Promise<boolean>;
  /** Na memória (sem trilha consultável): anota a venda liberada. No Postgres a trilha já guarda. */
  noteCreditOverride?(scope: SalesScope, saleId: string): void;
  /** FUSO-EMPRESA: o fuso da empresa — na transação `tx`, quando há uma aberta (nunca outra conexão). Sem ele (memória), o padrão. */
  businessTimeZone?(scope: SalesScope, tx?: Tx): Promise<string>;
  /** FIX-REV-E: orçamento aprovado que mudou de valor — os links ativos param de valer, na mesma transação. Devolve quantos. Sem ela (memória), nenhum. */
  revokeQuoteLinks?(tx: Tx, scope: SalesScope, documentId: string, actorId: string): Promise<number>;
  /** F4-H1: notas fiscais da venda (mostrar a nota e travar a venda com nota viva). Sem ela, nenhuma trava fiscal. */
  readonly fiscal?: SaleFiscalView<Tx>;
}

export type PartyCreditSnapshot = { creditLimitCents: number | null; creditStatus: Party['creditStatus'] };

export function postgresSalesStore(database: DatabaseService, repository: SalesRepository<DatabaseTransaction> = new DrizzleSalesRepository(database)): SalesStore<DatabaseTransaction> {
  const sequences = new DocumentSequenceService(new DrizzleDocumentSequenceRepository());
  return {
    repository,
    transaction: (scope, work) => database.withTenantScope(scope, work),
    nextNumber: (tx, scope, kind) => sequences.next(tx, scope, kind),
    auditTransaction: (tx) => tx,
    fiscal: postgresSaleFiscalView(database),
    businessTimeZone: (scope, tx) => (tx ? readCompanyTimeZone(tx, scope) : database.withTenantScope(scope, (own) => readCompanyTimeZone(own, scope))),
    // Mesma gravação de `DrizzleQuoteShareLinks.revokeActive` (importar de lá fecharia um ciclo: o link depende deste serviço).
    async revokeQuoteLinks(tx, scope, documentId, actorId) {
      const result = await tx.execute(sql`
        UPDATE public.quote_share_links SET revoked_at = pg_catalog.now(), updated_by = ${actorId}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
           AND document_id = ${documentId}::uuid AND revoked_at IS NULL AND deleted_at IS NULL
        RETURNING id
      `);
      return result.rows.length;
    },
    async lockPartyCredit(tx, scope, partyId) {
      if (!isUuid(partyId)) return null;
      const [row] = await tx.select({ creditLimit: partiesTable.creditLimit, creditStatus: partiesTable.creditStatus })
        .from(partiesTable)
        .where(and(eq(partiesTable.tenantId, scope.tenantId), eq(partiesTable.companyId, scope.companyId), eq(partiesTable.id, partyId), isNull(partiesTable.deletedAt)))
        .for('update');
      return row ? { creditLimitCents: numericToCents(row.creditLimit), creditStatus: row.creditStatus } : null;
    },
    async creditOverridden(scope, saleId) {
      const rows = await database.withTenantScope(scope, (tx) => tx.select({ id: auditTrail.id })
        .from(auditTrail)
        .where(and(eq(auditTrail.tenantId, scope.tenantId), eq(auditTrail.companyId, scope.companyId),
          eq(auditTrail.resource, 'sales_documents'), eq(auditTrail.recordId, saleId), eq(auditTrail.action, CREDIT_OVERRIDE_ACTION)))
        .limit(1));
      return rows.length > 0;
    },
  };
}

export type InMemorySalesStore = SalesStore<InMemorySalesTransaction> & { readonly repository: InMemorySalesRepository };

/** App de teste e desenvolvimento sem banco: transações em série; a que falha desfaz documento e número. */
export function inMemorySalesStore(repository = new InMemorySalesRepository(), options: { fiscal?: SaleFiscalView<InMemorySalesTransaction> } = {}): InMemorySalesStore {
  const counters = new Map<string, number>();
  const overridden = new Set<string>();
  const saleKey = (scope: SalesScope, saleId: string) => JSON.stringify([scope.tenantId, scope.companyId, saleId]);
  return {
    repository,
    transaction: (_scope, work) => repository.transaction(async (tx) => {
      const snapshot = new Map(counters);
      try {
        return await work(tx);
      } catch (error) {
        counters.clear();
        for (const [key, value] of snapshot) counters.set(key, value);
        throw error;
      }
    }),
    nextNumber: async (_tx, scope, kind) => {
      const key = JSON.stringify([scope.tenantId, scope.companyId, kind]);
      const issued = counters.get(key) ?? 1;
      counters.set(key, issued + 1);
      return issued;
    },
    auditTransaction: () => undefined,
    creditOverridden: async (scope, saleId) => overridden.has(saleKey(scope, saleId)),
    noteCreditOverride: (scope, saleId) => {
      overridden.add(saleKey(scope, saleId));
    },
    ...(options.fiscal ? { fiscal: options.fiscal } : {}),
  };
}

/** Leituras de outros domínios que a venda confere (pessoa, item, tabela de preço, vendedor). */
export interface SalesLookups {
  parties: Pick<PartiesRepository<unknown>, 'get'> & Partial<Pick<PartiesRepository<unknown>, 'namesOf'>>;
  catalog: Pick<CatalogRepository<unknown>, 'get'>;
  /** F3-H3: `findSalespersonByUserId` confere o novo dono da venda confirmada. */
  pricing: Pick<PricingRepository<unknown>, 'getPriceList' | 'getSalesperson' | 'findSalespersonByUserId'>;
  /**
   * F2-FIX3 (achado 6): confere se categoria, centro de custo e conta da venda são desta empresa.
   * O Postgres (`postgresSalesLookups`) sempre tem (F3-C1/C5: os cadastros do razão); app de teste sem ela
   * não confere a existência.
   */
  finance?: SalesFinanceRefsLookup;
}

export function postgresSalesLookups(database: DatabaseService): SalesLookups {
  return {
    parties: new DrizzlePartiesRepository(database),
    catalog: new DrizzleCatalogRepository(database),
    pricing: new DrizzlePricingRepository(database) as unknown as SalesLookups['pricing'],
    finance: createLedgerFinanceRefs(database),
  };
}

/** Escopo de conta bancária e centro de custo do perfil de quem age (`"all"` = sem limite). */
export interface SalesFinanceScopes {
  bankAccountIds: 'all' | readonly string[];
  costCenterIds: 'all' | readonly string[];
}

/* ------------------------------------------------------------------------------------------------
 * Entrada (já passou pelo zod da rota)
 * ---------------------------------------------------------------------------------------------- */

export interface SalesItemCommand {
  itemId: string;
  variantId?: string;
  /** Padrão: nome do item (+ atributos da variação). */
  description?: string;
  quantity: string;
  /** Sem preço: o da tabela (da venda ou padrão do cliente), da variação ou do item (C1). */
  unitPriceCents?: number;
  discountCents?: number;
}

export interface SalesDocumentCommand {
  partyId: string;
  salespersonId?: string;
  priceListId?: string;
  issueDate?: string;
  validUntil?: string;
  deliveryDate?: string;
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
  items: SalesItemCommand[];
  discount?: SalesDiscount;
  freightCents?: number;
  otherCostsCents?: number;
  installments?: SalesInstallment[];
  notes?: string;
  internalNotes?: string;
  fiscalNotes?: string;
  fiscalOperationNature?: string;
  /** F4-H1: regra de operação da C2 (natureza de operação) para a nota da venda. */
  fiscalOperationRuleId?: string;
  opportunityId?: string;
  contractId?: string;
  /** Confirmar acima do limite de crédito (exige `sales.approve`; auditado). */
  overrideCreditLimit?: boolean;
  /** R27: o total que a pessoa conferiu. Com imposto por fora, a venda só confirma com ele igual ao calculado. */
  expectedTotalCents?: number;
  /** R27: ciente de que a nota não vai sair (o `readinessHash` da recusa; auditado). */
  acknowledgeFiscalBlock?: { readinessHash: string };
}

type Clearable = 'salespersonId' | 'priceListId' | 'validUntil' | 'deliveryDate' | 'financeCategoryId' | 'costCenterId'
  | 'bankAccountId' | 'discount' | 'notes' | 'internalNotes' | 'fiscalNotes' | 'fiscalOperationNature' | 'fiscalOperationRuleId' | 'opportunityId' | 'contractId';

/** FIX-REV-E: a versão do documento que a pessoa leu (`SalesDocument.version`). Não é campo do documento. */
export interface SalesDocumentVersion { version?: string }

/** Alteração: campo ausente mantém; `null` limpa (só os opcionais). */
export type SalesPatchCommand =
  Partial<Pick<SalesDocumentCommand, 'partyId' | 'issueDate' | 'items' | 'freightCents' | 'otherCostsCents' | 'installments'>>
  & { [K in Clearable]?: SalesDocumentCommand[K] | null }
  /**
   * F3-H3: novo dono ("só os seus") da VENDA CONFIRMADA — usuário de um vendedor ativo da empresa; exige
   * `sales.approve` e repassa os títulos em aberto. Orçamento e pedido: o dono segue o vendedor.
   */
  & { ownerId?: string }
  /** R27: o total que a pessoa conferiu. Não é campo do documento. */
  & Pick<SalesDocumentCommand, 'expectedTotalCents'>;

export type SalesConvertCommand = SalesDocumentVersion & {
  to: 'venda' | 'pedido';
  idempotencyKey: string;
  issueDate?: string;
  installments?: SalesInstallment[];
  overrideCreditLimit?: boolean;
} & Pick<SalesDocumentCommand, 'expectedTotalCents' | 'acknowledgeFiscalBlock'>;

export type SalesInvoiceCommand = Omit<SalesConvertCommand, 'to'>;

export type SalesAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
export type SalesRecordAction = 'view' | 'create' | 'edit';

export interface SalesContext {
  scope: SalesScope;
  actorId: string;
  /** Tem `sales.approve` (desconto acima da alçada, liberar limite de crédito). */
  canApprove: boolean;
  audit: SalesAuditWriter;
  /**
   * Perfil de acesso sobre o dono do documento ("só os seus"). Lança (403) quando quem age não pode
   * fazer `action` num documento com este dono. Reconferido dentro da transação, com a linha travada.
   */
  authorize: (ownerId: string, action: SalesRecordAction) => void;
  /**
   * F2-FIX3 (achado 6): escopo de conta bancária e centro de custo do perfil (o mesmo do Financeiro
   * da F1). A rota sempre informa; sem ele (chamada interna, ex.: contrato gerando venda) não há limite
   * de escopo — a existência na empresa continua conferida.
   */
  financeScopes?: SalesFinanceScopes;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach;
  /**
   * F2-F1: só o PDV (`PosSalesBridge`) cancela o espelho da venda do caixa. Pela tela de Vendas a
   * venda do PDV responde 409 SALE_FROM_POS: o cancelamento é no caixa, que estorna dinheiro,
   * estoque e comissão juntos.
   */
  posMirror?: boolean;
}

export type SalesServiceOptions<Tx> = {
  store: SalesStore<Tx>;
  lookups: SalesLookups;
  receivables: ReceivablesPort<Tx>;
  commissions: CommissionsPort<Tx>;
  inventory: InventoryPort<Tx>;
  /** R27: a conta única do preço. Sem ela, o total é o combinado (nenhum imposto por fora). */
  price?: SalePricePort<Tx>;
  /** Dia fixo (AAAA-MM-DD), para teste. Sem ele: o dia de agora no fuso da EMPRESA (`store.businessTimeZone`). */
  today?: () => string;
};

/** FUSO-EMPRESA: o fuso da empresa pelo armazenamento de Vendas (na transação aberta, se houver). */
export async function salesTimeZoneOf<Tx>(store: Pick<SalesStore<Tx>, 'businessTimeZone'>, scope: SalesScope, tx?: Tx): Promise<string> {
  return store.businessTimeZone ? store.businessTimeZone(scope, tx) : DEFAULT_BUSINESS_TIME_ZONE;
}


/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

type Prepared = {
  draft: Omit<SalesDocumentDraft, 'number'>;
  party: Party;
  totalCents: number;
  /** R27: a conta do preço, a gravar com a venda. */
  price?: SalePrice;
  /** R27: a pessoa confirmou ciente deste bloqueio da nota (ou a rotina seguiu com o preço que não depende dela). */
  acknowledged?: SaleFiscalBlock;
  acceptedByRoutine?: true;
};

/** R27: o que fazer quando a nota da venda não vai sair: recusar sem ciência (padrão), seguir (rotina, preço com imposto dentro) ou só informar (prévia). */
export type FiscalBlockPolicy = 'refuse' | 'accept' | 'report';

/** O que quem fatura (contrato, ordem de serviço) pode pedir ao preparar a venda. */
export type ConfirmedSaleCommand = SalesDocumentCommand & {
  idempotencyKey: string;
  origin?: SalesOrigin;
  serviceOrderId?: string;
  /** R27 (C3): a competência do contrato, com o modo de preço combinado nele (vale mais que o da empresa). */
  contractCycle?: SaleContractCycle & { priceTaxMode?: PriceTaxMode };
  onFiscalBlock?: FiscalBlockPolicy;
};

/** F5-E4: venda confirmada preparada fora da transação (`prepareConfirmedSale`). `prepared` só o serviço lê. */
export type PreparedConfirmedSale = Readonly<{
  id: string;
  /** R27: o combinado (itens, desconto, frete) e o que soma por cima; `totalCents` é o que o cliente paga. */
  agreedCents: number;
  taxesOnTopCents: number;
  taxes?: SaleTaxesOnTop;
  totalCents: number;
  fiscalBlock: SaleFiscalBlock | null;
  overrideCreditLimit: boolean;
  prepared: Readonly<Prepared>;
}>;

type CreditDecision = { overridden: false } | { overridden: true; details: Record<string, unknown> };

const ACTIVE_CONVERSION = new Set(['rascunho', 'enviado', 'aprovado']);
const CANCELLED_STATUSES = new Set<string>(SALES_CANCELLED_STATUSES);
// F4-H1: campos que não mudam a nota: com nota viva, a venda ainda aceita observações e a troca do dono (carteira).
const FISCAL_FREE_FIELDS = new Set<string>(['notes', 'internalNotes', 'ownerId']);
// F3-H3: na venda confirmada, além das observações, o dono (com sales.approve; ver `lockedPatch`).
// F4-H1: e a natureza de operação (regra da C2) — só sem nota viva (`assertNoLiveFiscalDocument`).
const CONFIRMED_SALE_FIELDS = new Set<string>([...SALE_CONFIRMED_EDITABLE_FIELDS, 'ownerId', 'fiscalOperationRuleId']);

function isCancelled(status: string): boolean {
  return CANCELLED_STATUSES.has(status);
}

/**
 * F4-FIX-DS-C: a venda espelho do PDV guarda nas observações internas de qual venda do caixa veio (`{"pdvSaleId": ...}`).
 * É por essa marca que o cancelamento pela tela de Vendas é mandado ao caixa e que a venda acha a NFC-e: ela não muda nem
 * sai (o banco confere de novo: SALE_POS_MARKER_IMMUTABLE).
 */
function assertPosMarkerKept(doc: SalesDocument, command: SalesPatchCommand): void {
  const marker = doc.kind === 'venda' ? readPosMirrorMarker(doc.internalNotes) : null;
  if (marker === null || command.internalNotes === undefined || readPosMirrorMarker(command.internalNotes) === marker) return;
  throw new SalesApiError(409, 'SALE_FROM_POS', 'Esta venda veio do PDV: as observações internas guardam a ligação com a venda do caixa e não mudam por aqui. Use as observações.');
}
const KIND_LABEL: Record<SalesDocumentKind, string> = { orcamento: 'Orçamento', pedido: 'Pedido', venda: 'Venda' };

export class SalesService<Tx = unknown> {
  private readonly store: SalesStore<Tx>;
  private readonly lookups: SalesLookups;
  private readonly receivables: ReceivablesPort<Tx>;
  private readonly commissions: CommissionsPort<Tx>;
  private readonly inventory: InventoryPort<Tx>;

  constructor(private readonly options: SalesServiceOptions<Tx>) {
    this.store = options.store;
    this.lookups = options.lookups;
    this.receivables = options.receivables;
    this.commissions = options.commissions;
    this.inventory = options.inventory;
  }

  /** O dia de negócio da empresa: a emissão de documento sem data informada. */
  private async todayOf(scope: SalesScope, tx?: Tx): Promise<string> {
    return this.options.today?.() ?? businessToday(new Date(), await salesTimeZoneOf(this.store, scope, tx));
  }

  get(scope: SalesScope, id: string): Promise<SalesDocument | null> {
    return this.store.repository.get(scope, id);
  }

  getMany(scope: SalesScope, ids: readonly string[]): Promise<Map<string, SalesDocument>> {
    return this.store.repository.getMany(scope, ids);
  }

  list(scope: SalesScope, query: SalesListQuery): Promise<SalesListResult> {
    return this.store.repository.list(scope, query);
  }

  /**
   * F4-H1: as notas fiscais da venda (todas as tentativas, mais nova primeiro) e as vivas. Orçamento e pedido: nenhuma.
   */
  async fiscalView(scope: SalesScope, doc: SalesDocument): Promise<{ documents: SaleFiscalDocumentSummary[]; live: SaleFiscalDocumentSummary[] }> {
    if (doc.kind !== 'venda' || !this.store.fiscal) return { documents: [], live: [] };
    const documents = await this.store.fiscal.documentsForSale(scope, doc.id);
    return { documents, live: documents.filter((document) => document.live) };
  }

  /** F4-H1: venda com nota viva não cancela nem muda o que vai na nota (cancele a nota antes). */
  private async assertNoLiveFiscalDocument(scope: SalesScope, saleId: string, tx?: Tx): Promise<void> {
    if (!this.store.fiscal) return;
    const live = (await this.store.fiscal.documentsForSale(scope, saleId, tx)).find((document) => document.live);
    if (live) {
      throw new SalesApiError(409, 'SALE_LOCKED_BY_FISCAL_DOCUMENT',
        'Esta venda tem nota fiscal em andamento ou autorizada. Para alterar ou cancelar a venda, cancele a nota antes (Notas fiscais › a nota › Cancelar).',
        { documentId: live.id, type: live.type, status: live.status });
    }
  }

  /** R-27-37: venda com devolução viva não cancela. Conferido antes da nota original: a orientação é outra. */
  private async assertNoLiveReturn(scope: SalesScope, saleId: string, tx?: Tx): Promise<void> {
    const live = await this.store.fiscal?.liveReturnForSale?.(scope, saleId, tx);
    if (live) throw new SalesApiError(409, 'SALE_LOCKED_BY_FISCAL_DOCUMENT', liveReturnMessage(live.status), { documentId: live.id, type: live.type, status: live.status });
  }

  /** Parcelas a receber da venda (status lido do financeiro pela porta). Orçamento e pedido: nenhuma. */
  async receivablesFor(scope: SalesScope, doc: SalesDocument): Promise<SaleReceivableStatus[]> {
    if (doc.kind !== 'venda') return [];
    return this.receivables.statusForSale(scope, doc.id);
  }

  /**
   * Cria orçamento (rascunho), pedido (aberto) ou venda (já confirmada, com recebíveis). Idempotente
   * por chave. Leituras de outros domínios (pessoa, item, preço) acontecem ANTES de abrir a
   * transação: dentro dela só o que grava, para nunca segurar uma conexão do pool esperando outra
   * (concorrência alta sem travar o pool). F2-FIX6: o limite de crédito é a exceção — conferido
   * DENTRO da transação, com a pessoa travada e o valor em aberto lido pela própria transação.
   */
  async create(context: SalesContext, input: SalesDocumentCommand & { kind: SalesDocumentKind; idempotencyKey: string; origin?: SalesOrigin }): Promise<SalesDocument> {
    const { scope, actorId } = context;
    const id = idempotentSalesId(scope, actorId, 'create', input.idempotencyKey);
    const replay = await this.store.repository.get(scope, id);
    if (replay) return this.replayCreate(context, replay, input);
    try {
      const settings = await this.store.repository.getSettings(scope);
      // F2-FIX16 (I-1): na criação pela tela/API a alçada mede o preço digitado contra o de referência.
      const prepared = await this.prepareNew(context, input.kind, input, settings, { id, origin: input.origin ?? 'manual', referencePricing: true,
        // O orçamento do funil nasce para abrir em Vendas, onde o total já aparece antes de ir ao cliente.
        confirmTotal: input.origin !== 'funil' });
      return await this.store.transaction(scope, async (tx) => {
        if (input.kind === 'venda') return this.confirmSale(tx, context, prepared, input.overrideCreditLimit === true);
        return this.insertOpen(tx, context, input.kind, prepared);
      });
    } catch (error) {
      const winner = await this.raceWinner(error, () => this.store.repository.get(scope, id));
      if (winner) return this.replayCreate(context, winner, input);
      throw translateSalesError(error);
    }
  }

  /**
   * F5-E4 ("preparar fora, conferir dentro"): a parte de `createConfirmedSaleInTransaction` que só LÊ — pessoa, itens do
   * catálogo, tabela de preço, referências do financeiro e a configuração — roda AQUI, antes de quem chama abrir a transação
   * (nenhuma segunda conexão com transação aberta). `confirmPreparedSaleInTransaction` grava na transação de quem chama
   * (crédito com a pessoa travada, número, venda, recebíveis, comissão, estoque e trilha), com o mesmo id derivado da chave.
   */
  async prepareConfirmedSale(context: SalesContext, input: ConfirmedSaleCommand): Promise<PreparedConfirmedSale> {
    const { scope, actorId } = context;
    const id = idempotentSalesId(scope, actorId, 'confirmed', input.idempotencyKey);
    try {
      const settings = await this.store.repository.getSettings(scope);
      const prepared = await this.prepareNew(context, 'venda', input, settings, {
        id, origin: input.origin ?? 'manual', ...(input.serviceOrderId ? { serviceOrderId: input.serviceOrderId } : {}),
        ...(input.contractCycle ? { cycle: input.contractCycle, priceTaxMode: input.contractCycle.priceTaxMode ?? DEFAULT_PRICE_TAX_MODE } : {}),
        ...(input.onFiscalBlock ? { onFiscalBlock: input.onFiscalBlock } : {}),
      });
      const taxesOnTopCents = prepared.draft.taxesOnTopCents ?? 0;
      return Object.freeze({
        id, agreedCents: prepared.totalCents - taxesOnTopCents, taxesOnTopCents, ...(prepared.price?.taxes ? { taxes: prepared.price.taxes } : {}),
        totalCents: prepared.totalCents, fiscalBlock: prepared.price?.block ?? null, overrideCreditLimit: input.overrideCreditLimit === true, prepared,
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /** F5-E4: grava a venda preparada por `prepareConfirmedSale` na transação de quem chama; a mesma chave devolve a venda que já existe. */
  async confirmPreparedSaleInTransaction(tx: Tx, context: SalesContext, prepared: PreparedConfirmedSale): Promise<SalesDocument> {
    try {
      const existing = await this.store.repository.get(context.scope, prepared.id, tx);
      if (existing) return existing;
      if (prepared.fiscalBlock && !prepared.prepared.acknowledged) {
        throw fiscalNotReady(prepared.fiscalBlock, amounts(prepared.agreedCents, prepared.totalCents, prepared.prepared.price));
      }
      return await this.confirmSale(tx, context, prepared.prepared, prepared.overrideCreditLimit);
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /** F5-E4: a venda viva que faturou a OS (na transação de quem chama, quando informada). */
  async findActiveByServiceOrder(scope: SalesScope, serviceOrderId: string, tx?: Tx): Promise<SalesDocument | null> {
    return this.store.repository.findActiveByServiceOrder ? this.store.repository.findActiveByServiceOrder(scope, serviceOrderId, tx) : null;
  }

  /**
   * Para contratos (D4), funil (C7) e PDV (F2): venda confirmada na transação de quem chama
   * (idempotente por chave). As leituras de pessoa e item usam conexões próprias; o valor em aberto
   * (limite de crédito) é lido nesta transação, com a pessoa travada (F2-FIX6).
   */
  async createConfirmedSaleInTransaction(tx: Tx, context: SalesContext, input: SalesDocumentCommand & { idempotencyKey: string; origin?: SalesOrigin; sourceDocumentId?: string }): Promise<SalesDocument> {
    const { scope, actorId } = context;
    const id = idempotentSalesId(scope, actorId, 'confirmed', input.idempotencyKey);
    try {
      const existing = await this.store.repository.get(scope, id, tx);
      if (existing) return existing;
      const settings = await this.store.repository.getSettings(scope, tx);
      const prepared = await this.prepareNew(context, 'venda', input, settings, {
        id, origin: input.origin ?? 'manual', ...(input.sourceDocumentId ? { sourceDocumentId: input.sourceDocumentId } : {}),
      }, tx);
      return await this.confirmSale(tx, context, prepared, input.overrideCreditLimit === true);
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /**
   * FIX-REV-E: em orçamento e pedido abertos, itens, desconto, frete, outros custos e parcelas só mudam com a versão que a pessoa leu
   * (400 sem ela); nos outros campos ela é conferida se vier. Conferida com a linha TRAVADA: tela velha → 409 e nada gravado.
   * Orçamento aprovado cujo combinado muda volta a aguardar a aprovação (`reopenQuote`).
   */
  async update(context: SalesContext, id: string, input: SalesPatchCommand & SalesDocumentVersion): Promise<SalesDocument> {
    const { version, expectedTotalCents, ...command } = input;
    const fields = Object.keys(command).filter((key) => (command as Record<string, unknown>)[key] !== undefined);
    if (fields.length === 0) throw new SalesApiError(400, 'SALES_PATCH_EMPTY', 'Nada para alterar: envie ao menos um campo.');
    const { scope, actorId } = context;
    try {
      const seen = await this.store.repository.get(scope, id);
      if (!seen) throw salesDocumentNotFound();
      context.authorize(seen.ownerId, 'edit');
      assertPosMarkerKept(seen, command);
      const touchesFiscal = seen.kind === 'venda' && fields.some((field) => !FISCAL_FREE_FIELDS.has(field));
      if (touchesFiscal) await this.assertNoLiveFiscalDocument(scope, id);
      if (isEditable(seen)) {
        // Documento travado responde SALE_LOCKED (em `preparePatch`): dizer "envie a versão" não ajudaria.
        if (version === undefined && fields.some((field) => VERSIONED_FIELDS.has(field))) throw versionRequired();
        assertVersion(seen, version, actorId);
      }
      const settings = await this.store.repository.getSettings(scope);
      const patch = await this.preparePatch(context, seen, command, settings, expectedTotalCents);
      return await this.store.transaction(scope, async (tx) => {
        const current = await this.lockUnchanged(tx, context, version ?? seen.version, seen.id, 'edit');
        if (touchesFiscal) await this.assertNoLiveFiscalDocument(scope, current.id, tx);
        const { before, after } = await this.store.repository.update(tx, scope, current.id, patch, actorId);
        await context.audit({
          action: 'sales.document.update',
          resource: 'sales_documents',
          recordId: id,
          summary: `${KIND_LABEL[after.kind]} nº ${after.number} alterado`,
          before: snapshot(before),
          after: snapshot(after),
          scope,
        }, this.store.auditTransaction(tx));
        if (after.ownerId !== before.ownerId) {
          // F3-H3: dono da venda confirmada trocado (aprovado em `lockedPatch`): títulos em aberto vão junto.
          const { moved } = await this.receivables.transferOwner(tx, { saleId: after.id, ownerId: after.ownerId });
          await context.audit({
            action: 'sales.owner_transfer',
            resource: 'sales_documents',
            recordId: id,
            summary: `${KIND_LABEL[after.kind]} nº ${after.number}: dono trocado (${moved} título(s) em aberto repassado(s))`,
            before: { ownerId: before.ownerId },
            after: { ownerId: after.ownerId, receivablesMoved: moved },
            scope,
          }, this.store.auditTransaction(tx));
        }
        return before.status === 'aprovado' && !sameApprovedTerms(before, after) ? await this.reopenQuote(tx, context, before, after) : after;
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /**
   * FIX-REV-E: o cliente aprovou outro valor. O orçamento volta a aguardar a aprovação pelo caminho que a tabela de situações já aceita
   * (aprovado → expirado → rascunho → enviado, com o motivo em cada passo do histórico), o link que o cliente tinha para de valer e a
   * trilha guarda o de/para — tudo na transação da mudança.
   */
  private async reopenQuote(tx: Tx, context: SalesContext, before: SalesDocument, changed: SalesDocument): Promise<SalesDocument> {
    const { scope, actorId } = context;
    const reason = 'O orçamento mudou depois de aprovado: precisa de nova aprovação do cliente';
    let after = changed;
    for (const status of ['expirado', 'rascunho', 'enviado'] as const) {
      ({ after } = await this.store.repository.transition(tx, scope, changed.id, status, actorId, reason));
    }
    const revokedLinks = await this.store.revokeQuoteLinks?.(tx, scope, changed.id, actorId) ?? 0;
    await context.audit({
      action: 'sales.quote.reopen',
      resource: 'sales_documents',
      recordId: changed.id,
      summary: `Orçamento nº ${changed.number} mudou depois de aprovado (${formatBRL(before.totals.totalCents)} → ${formatBRL(changed.totals.totalCents)}): voltou a aguardar a aprovação do cliente`,
      before: { status: before.status, totalCents: before.totals.totalCents },
      after: { status: after.status, totalCents: after.totals.totalCents, revokedLinks },
      scope,
    }, this.store.auditTransaction(tx));
    return after;
  }

  /**
   * Orçamento → venda (ou pedido) em 1 clique. Aprova implícito (com evento), copia tudo e marca o
   * orçamento `convertido`. Repetir com a mesma chave OU converter de novo devolve o mesmo documento:
   * as conversões concorrentes esperam a trava da linha do orçamento e a segunda lê o destino já criado.
   */
  async convert(context: SalesContext, id: string, input: SalesConvertCommand): Promise<SalesDocument> {
    const { scope, actorId } = context;
    const targetId = idempotentSalesId(scope, actorId, `convert:${id}:${input.to}`, input.idempotencyKey);
    const replay = await this.store.repository.get(scope, targetId);
    if (replay) return this.visibleReplay(context, replay);
    try {
      const seen = await this.store.repository.get(scope, id);
      if (!seen) throw salesDocumentNotFound();
      context.authorize(seen.ownerId, 'edit');
      if (seen.kind !== 'orcamento') throw invalidTransition();
      if (seen.status === 'convertido') {
        // F2-F2: convertido no caixa — a venda é a do PDV; converter de novo aqui seria venda em dobro.
        if (readPosQuoteMarker(seen.internalNotes)?.convertedSaleId) throw quoteConvertedAtPos();
        // F2-FIX6: com destino ativo, devolve o destino; com todos os destinos cancelados, converte de novo.
        const active = await this.activeConversion(scope, seen.id, input.to);
        if (active) return this.visibleReplay(context, active);
      } else if (!ACTIVE_CONVERSION.has(seen.status)) {
        throw invalidTransition();
      }
      assertVersion(seen, input.version, actorId);
      const settings = await this.store.repository.getSettings(scope);
      const prepared = await this.prepareFromSource(context, seen, input.to, input, settings, targetId);

      return await this.store.transaction(scope, async (tx) => {
        const source = await this.store.repository.lock(tx, scope, id);
        if (!source) throw salesDocumentNotFound();
        context.authorize(source.ownerId, 'edit');
        if (source.status === 'convertido') {
          if (readPosQuoteMarker(source.internalNotes)?.convertedSaleId) throw quoteConvertedAtPos();
          const active = await this.activeConversion(scope, source.id, input.to, tx);
          if (active) return this.visibleReplay(context, active);
          // FIX-F6-RISCO: `prepared` saiu do que foi lido fora da trava.
          assertVersion(source, input.version ?? seen.version, actorId);
          await context.audit({
            action: 'sales.quote.reconvert',
            resource: 'sales_documents',
            recordId: source.id,
            summary: `Orçamento nº ${source.number} convertido de novo em ${input.to === 'venda' ? 'venda' : 'pedido'} (o destino anterior foi cancelado)`,
            before: { status: source.status },
            after: { status: source.status, targetKind: input.to, targetId },
            scope,
          }, this.store.auditTransaction(tx));
          return input.to === 'venda' ? this.confirmSale(tx, context, prepared, input.overrideCreditLimit === true) : this.insertOpen(tx, context, 'pedido', prepared);
        }
        assertVersion(source, input.version ?? seen.version, actorId);
        if (source.status !== 'aprovado') {
          await this.store.repository.transition(tx, scope, source.id, 'aprovado', actorId, 'Aprovado na conversão em 1 clique');
        }
        await this.store.repository.transition(tx, scope, source.id, 'convertido', actorId);
        await context.audit({
          action: 'sales.quote.convert',
          resource: 'sales_documents',
          recordId: source.id,
          summary: `Orçamento nº ${source.number} convertido em ${input.to === 'venda' ? 'venda' : 'pedido'}`,
          before: { status: source.status },
          after: { status: 'convertido', targetKind: input.to, targetId },
          scope,
        }, this.store.auditTransaction(tx));
        return input.to === 'venda' ? this.confirmSale(tx, context, prepared, input.overrideCreditLimit === true) : this.insertOpen(tx, context, 'pedido', prepared);
      });
    } catch (error) {
      const winner = await this.raceWinner(error, async () => (await this.store.repository.get(scope, targetId))
        ?? this.store.repository.findActiveBySource(scope, id, input.to));
      if (winner) return this.visibleReplay(context, winner);
      throw translateSalesError(error);
    }
  }

  /** Pedido aberto → venda confirmada (pedido `faturado`). Faturar de novo devolve a mesma venda. */
  async invoiceOrder(context: SalesContext, id: string, input: SalesInvoiceCommand): Promise<SalesDocument> {
    const { scope, actorId } = context;
    const targetId = idempotentSalesId(scope, actorId, `invoice:${id}`, input.idempotencyKey);
    const replay = await this.store.repository.get(scope, targetId);
    if (replay) return this.visibleReplay(context, replay);
    try {
      const seen = await this.store.repository.get(scope, id);
      if (!seen) throw salesDocumentNotFound();
      context.authorize(seen.ownerId, 'edit');
      if (seen.kind !== 'pedido') throw invalidTransition();
      if (seen.status === 'faturado') {
        // F2-FIX6: venda ativa → a mesma venda; venda cancelada → fatura de novo.
        const active = await this.store.repository.findActiveBySource(scope, seen.id, 'venda');
        if (active) return this.visibleReplay(context, active);
      } else if (seen.status !== 'aberto') {
        throw invalidTransition();
      }
      assertVersion(seen, input.version, actorId);
      const settings = await this.store.repository.getSettings(scope);
      const prepared = await this.prepareFromSource(context, seen, 'venda', input, settings, targetId);

      return await this.store.transaction(scope, async (tx) => {
        const source = await this.store.repository.lock(tx, scope, id);
        if (!source) throw salesDocumentNotFound();
        context.authorize(source.ownerId, 'edit');
        if (source.status === 'faturado') {
          const active = await this.store.repository.findActiveBySource(scope, source.id, 'venda', tx);
          if (active) return this.visibleReplay(context, active);
          assertVersion(source, input.version ?? seen.version, actorId);
          await context.audit({
            action: 'sales.order.reinvoice',
            resource: 'sales_documents',
            recordId: source.id,
            summary: `Pedido nº ${source.number} faturado de novo (a venda anterior foi cancelada)`,
            before: { status: source.status },
            after: { status: source.status, targetId },
            scope,
          }, this.store.auditTransaction(tx));
          return this.confirmSale(tx, context, prepared, input.overrideCreditLimit === true);
        }
        assertVersion(source, input.version ?? seen.version, actorId);
        await this.store.repository.transition(tx, scope, source.id, 'faturado', actorId);
        await context.audit({
          action: 'sales.order.invoice',
          resource: 'sales_documents',
          recordId: source.id,
          summary: `Pedido nº ${source.number} faturado`,
          before: { status: source.status },
          after: { status: 'faturado', targetId },
          scope,
        }, this.store.auditTransaction(tx));
        return this.confirmSale(tx, context, prepared, input.overrideCreditLimit === true);
      });
    } catch (error) {
      const winner = await this.raceWinner(error, async () => (await this.store.repository.get(scope, targetId))
        ?? this.store.repository.findActiveBySource(scope, id, 'venda'));
      if (winner) return this.visibleReplay(context, winner);
      throw translateSalesError(error);
    }
  }

  /** `expirado` só pela fachada do PDV (F2-F2), quando a validade passou; a rota de Vendas aceita os outros três. */
  async setQuoteStatus(context: SalesContext, id: string, status: 'enviado' | 'aprovado' | 'recusado' | 'expirado', reason?: string, version?: string): Promise<SalesDocument> {
    const { scope, actorId } = context;
    try {
      return await this.store.transaction(scope, async (tx) => {
        const current = await this.store.repository.lock(tx, scope, id);
        if (!current) throw salesDocumentNotFound();
        context.authorize(current.ownerId, 'edit');
        // F2-FIX6: `convertido` é final (o destino guarda a história); a tabela também recusa.
        if (current.kind !== 'orcamento' || current.status === 'convertido') throw invalidTransition();
        assertVersion(current, version, actorId);
        const { before, after } = await this.store.repository.transition(tx, scope, id, status, actorId, reason);
        await context.audit({
          action: 'sales.quote.status',
          resource: 'sales_documents',
          recordId: id,
          summary: `Orçamento nº ${after.number}: ${before.status} → ${after.status}`,
          before: { status: before.status },
          after: { status: after.status, ...(reason ? { reason } : {}) },
          scope,
        }, this.store.auditTransaction(tx));
        return after;
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /**
   * F2-F2: orçamento do PDV convertido NO CAIXA. A venda já existe — a do PDV, que lançou o dinheiro,
   * o estoque e os títulos, com o espelho em Vendas pela `PosSalesBridge` —, então aqui NÃO se cria
   * venda, conta a receber nem comissão: na mesma transação (linha travada) aprova implícito (com
   * evento), grava o vínculo com a venda do caixa nas observações internas e marca `convertido`, com
   * a trilha. Converter de novo pela tela de Vendas é recusado (409 SALES_QUOTE_CONVERTED_AT_POS).
   */
  async markQuoteConvertedAtPos(context: SalesContext, id: string, input: { posSaleId: string; internalNotes: (current: SalesDocument) => string | undefined }): Promise<SalesDocument> {
    const { scope, actorId } = context;
    try {
      return await this.store.transaction(scope, async (tx) => {
        const current = await this.store.repository.lock(tx, scope, id);
        if (!current) throw salesDocumentNotFound();
        context.authorize(current.ownerId, 'edit');
        if (current.kind !== 'orcamento' || !ACTIVE_CONVERSION.has(current.status)) throw invalidTransition();
        const internalNotes = input.internalNotes(current);
        if (internalNotes !== undefined) await this.store.repository.update(tx, scope, id, { internalNotes }, actorId);
        if (current.status !== 'aprovado') {
          await this.store.repository.transition(tx, scope, id, 'aprovado', actorId, 'Aprovado na conversão no caixa (PDV)');
        }
        const { after } = await this.store.repository.transition(tx, scope, id, 'convertido', actorId, `Convertido no PDV na venda ${input.posSaleId}`.slice(0, 1000));
        await context.audit({
          action: 'sales.quote.convert',
          resource: 'sales_documents',
          recordId: id,
          summary: `Orçamento nº ${after.number} convertido em venda no caixa (PDV)`,
          before: { status: current.status },
          after: { status: 'convertido', targetKind: 'venda', posSaleId: input.posSaleId },
          scope,
        }, this.store.auditTransaction(tx));
        return after;
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /**
   * Cancela venda (contas em aberto canceladas, comissões estornadas) ou pedido. Venda com parcela
   * recebida: 409 SALE_HAS_PAYMENTS e nada muda. Orçamento não se cancela (é recusado).
   * F2-FIX6: idempotente — cancelar o que já está cancelado devolve o documento como está (o cliente
   * que perdeu a resposta por timeout repete e vê o cancelamento, sem 409 nem segundo efeito).
   */
  async cancel(context: SalesContext, id: string, input: { reason: string }): Promise<SalesDocument> {
    const { scope, actorId } = context;
    try {
      const seen = await this.store.repository.get(scope, id);
      if (!seen) throw salesDocumentNotFound();
      context.authorize(seen.ownerId, 'edit');
      if (seen.kind === 'orcamento') throw invalidTransition();
      if (isCancelled(seen.status)) return seen;
      if (seen.kind === 'venda' && readPosMirrorMarker(seen.internalNotes) && !context.posMirror) {
        throw new SalesApiError(409, 'SALE_FROM_POS', 'Esta venda veio do PDV. Cancele no caixa (PDV › Vendas): ele estorna o dinheiro, o estoque e a comissão juntos.');
      }
      if (seen.kind === 'venda') {
        // Leitura antes da transação (a porta lê com conexão própria); dentro, o resultado do cancelamento reconfere.
        await this.assertNoLiveReturn(scope, id);
        await this.assertNoLiveFiscalDocument(scope, id);
        const statuses = await this.receivables.statusForSale(scope, id);
        if (statuses.some((row) => row.status === 'paga' || row.paidCents > 0)) throw saleHasPayments();
      }
      return await this.store.transaction(scope, async (tx) => {
        const current = await this.store.repository.lock(tx, scope, id);
        if (!current) throw salesDocumentNotFound();
        context.authorize(current.ownerId, 'edit');
        if (isCancelled(current.status)) return current;
        if (current.kind === 'pedido') {
          const { before, after } = await this.store.repository.transition(tx, scope, id, 'cancelado', actorId, input.reason);
          await context.audit({
            action: 'sales.order.cancel',
            resource: 'sales_documents',
            recordId: id,
            summary: `Pedido nº ${after.number} cancelado`,
            before: { status: before.status },
            after: { status: after.status, reason: input.reason },
            scope,
          }, this.store.auditTransaction(tx));
          return after;
        }
        if (current.status !== 'confirmada') throw invalidTransition();
        // Com a venda travada: a emissão da nota (que trava a mesma linha) e o cancelamento entram em fila.
        await this.assertNoLiveReturn(scope, id, tx);
        await this.assertNoLiveFiscalDocument(scope, id, tx);
        const result = await this.receivables.cancelForSale(tx, { saleId: id, reason: input.reason });
        // Baixa feita entre a leitura e o cancelamento: a transação desfaz o que a porta cancelou.
        if (result.paid > 0) throw saleHasPayments();
        const { before, after } = await this.store.repository.transition(tx, scope, id, 'cancelada', actorId, input.reason);
        await this.commissions.onSaleCancelled(tx, id);
        await this.inventory.onSaleCancelled(tx, id);
        await context.audit({
          action: 'sales.sale.cancel',
          resource: 'sales_documents',
          recordId: id,
          summary: `Venda nº ${after.number} cancelada (${result.cancelled} conta(s) a receber cancelada(s))`,
          before: { status: before.status },
          after: { status: after.status, reason: input.reason, receivablesCancelled: result.cancelled },
          scope,
        }, this.store.auditTransaction(tx));
        return after;
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /**
   * Novo rascunho com os mesmos itens: orçamento → orçamento, pedido → pedido; venda → ORÇAMENTO
   * (a venda nasce confirmada e geraria cobrança; o rascunho é revisado e convertido depois).
   * A cópia é um documento novo, que pode ir para outro cliente: a aprovação de desconto da origem não vai junto. Os preços
   * são medidos de novo contra a tabela, como na criação, e acima do limite quem duplica precisa poder aprovar.
   */
  async duplicate(context: SalesContext, id: string, input: { idempotencyKey?: string }): Promise<SalesDocument> {
    const { scope, actorId } = context;
    const targetId = input.idempotencyKey ? idempotentSalesId(scope, actorId, `duplicate:${id}`, input.idempotencyKey) : randomUUID();
    const replay = input.idempotencyKey ? await this.store.repository.get(scope, targetId) : null;
    if (replay) return this.visibleReplay(context, replay);
    try {
      const source = await this.store.repository.get(scope, id);
      if (!source) throw salesDocumentNotFound();
      context.authorize(source.ownerId, 'view');
      const kind: SalesDocumentKind = source.kind === 'venda' ? 'orcamento' : source.kind;
      const settings = await this.store.repository.getSettings(scope);
      const command = commandFromDocument(source);
      delete command.issueDate;
      delete command.validUntil;
      const prepared = await this.prepareNew(context, kind, command, settings, { id: targetId, origin: 'manual', referencePricing: true, copiedInstallments: true })
        .catch((error: unknown) => { throw copyNeedsApproval(error); });
      return await this.store.transaction(scope, async (tx) => {
        const created = await this.insertOpen(tx, context, kind, prepared, false);
        await context.audit({
          action: 'sales.document.duplicate',
          resource: 'sales_documents',
          recordId: created.id,
          summary: `${KIND_LABEL[created.kind]} nº ${created.number} criado como cópia de ${KIND_LABEL[source.kind].toLowerCase()} nº ${source.number}`,
          after: { ...snapshot(created), copiedFrom: source.id },
          scope,
        }, this.store.auditTransaction(tx));
        return created;
      });
    } catch (error) {
      const winner = input.idempotencyKey ? await this.raceWinner(error, () => this.store.repository.get(scope, targetId)) : null;
      if (winner) return this.visibleReplay(context, winner);
      throw translateSalesError(error);
    }
  }

  /* ---------------------------------------------------------------------------------------------- */

  private async insertOpen(tx: Tx, context: SalesContext, kind: 'orcamento' | 'pedido', prepared: Prepared, audit = true): Promise<SalesDocument> {
    const { scope, actorId } = context;
    const number = await this.store.nextNumber(tx, scope, kind);
    const created = await this.store.repository.create(tx, scope, { ...prepared.draft, kind, number }, actorId);
    if (audit) {
      await context.audit({
        action: kind === 'orcamento' ? 'sales.quote.create' : 'sales.order.create',
        resource: 'sales_documents',
        recordId: created.id,
        summary: `${KIND_LABEL[kind]} nº ${created.number} criado para ${prepared.party.name}`,
        after: snapshot(created),
        scope,
      }, this.store.auditTransaction(tx));
    }
    return created;
  }

  /**
   * F2-FIX19 (achado 3): repetição do criar com a mesma chave. Além do corpo (sameCreateRequest), a
   * liberação de crédito: venda que só passou LIBERADA acima do limite, repetida sem `overrideCreditLimit`,
   * é outro pedido (422). A flag é permissão, não dado gravado: venda que não precisou de liberação é a
   * mesma com ou sem ela (efeito igual).
   */
  private async replayCreate(context: SalesContext, doc: SalesDocument, input: SalesDocumentCommand & { kind: SalesDocumentKind }): Promise<SalesDocument> {
    const visible = sameCreateRequest(this.visibleReplay(context, doc), input);
    if (input.overrideCreditLimit !== true && visible.kind === 'venda' && this.store.creditOverridden
      && await this.store.creditOverridden(context.scope, visible.id)) {
      throw idempotencyKeyReused();
    }
    return visible;
  }

  /** Venda confirmada: crédito, número, documento, recebíveis, comissão, estoque e trilha na MESMA transação. */
  private async confirmSale(tx: Tx, context: SalesContext, prepared: Prepared, overrideCreditLimit: boolean): Promise<SalesDocument> {
    const { scope, actorId } = context;
    // F2-FIX6: o limite primeiro (trava a pessoa antes da numeração: ordem única de travas, sem impasse).
    const credit = await this.checkCredit(tx, context, prepared.party, prepared.totalCents, overrideCreditLimit);
    const number = await this.store.nextNumber(tx, scope, 'venda');
    const sale = await this.store.repository.create(tx, scope, { ...prepared.draft, kind: 'venda', number, status: 'confirmada' }, actorId);
    if (prepared.price?.prepared !== undefined) await this.options.price!.record(tx, scope, sale, prepared.price, actorId);
    await this.receivables.createForSale(tx, { sale, party: { id: prepared.party.id, name: prepared.party.name }, effectKey: `sale:${sale.id}:receivables` });
    await this.commissions.onSaleConfirmed(tx, sale);
    await this.inventory.onSaleConfirmed(tx, sale);
    if (credit.overridden) {
      this.store.noteCreditOverride?.(scope, sale.id);
      await context.audit({
        action: CREDIT_OVERRIDE_ACTION,
        resource: 'sales_documents',
        recordId: sale.id,
        summary: `Venda nº ${sale.number} liberada acima do limite de crédito de ${prepared.party.name}`,
        after: { ...credit.details, totalCents: sale.totals.totalCents },
        scope,
      }, this.store.auditTransaction(tx));
    }
    if (prepared.acknowledged) {
      await context.audit({
        action: 'sales.fiscal_block.acknowledge',
        resource: 'sales_documents',
        recordId: sale.id,
        summary: sale.origin === 'pdv' ? `Venda nº ${sale.number} feita no caixa; a nota não vai sair pelo DZ23`
          : prepared.acceptedByRoutine ? `Venda nº ${sale.number} gerada pela rotina de cobrança; a nota não vai sair pelo DZ23`
          : `Venda nº ${sale.number} confirmada com ciência de que a nota não vai sair pelo DZ23`,
        after: { ...prepared.acknowledged },
        scope,
      }, this.store.auditTransaction(tx));
    }
    await context.audit({
      action: 'sales.sale.confirm',
      resource: 'sales_documents',
      recordId: sale.id,
      summary: `Venda nº ${sale.number} confirmada para ${prepared.party.name}`,
      after: snapshot(sale),
      scope,
    }, this.store.auditTransaction(tx));
    return sale;
  }

  /**
   * Limite de crédito e crédito bloqueado; liberar exige `overrideCreditLimit` E `sales.approve`.
   * F2-FIX6: roda DENTRO da transação da venda. Cliente com limite (ou bloqueado) tem a linha travada
   * (`lockPartyCredit`, SELECT ... FOR UPDATE) e limite, situação e valor em aberto relidos por esta
   * transação: duas vendas simultâneas do mesmo cliente não furam o limite juntas. Cliente sem limite
   * nem bloqueio não trava (o PDV do "consumidor" não entra em fila).
   */
  private async checkCredit(tx: Tx, context: SalesContext, party: Party, totalCents: number, override: boolean): Promise<CreditDecision> {
    if (party.creditStatus !== 'bloqueado' && (party.creditLimitCents === null || party.creditLimitCents === undefined)) return { overridden: false };
    const fresh = this.store.lockPartyCredit ? await this.store.lockPartyCredit(tx, context.scope, party.id) : null;
    const blocked = (fresh?.creditStatus ?? party.creditStatus) === 'bloqueado';
    const limitCents = fresh ? fresh.creditLimitCents : party.creditLimitCents;
    if (!blocked && (limitCents === null || limitCents === undefined)) return { overridden: false };
    const openCents = await this.receivables.openAmountForParty(context.scope, party.id, tx);
    const exceeded = blocked || (limitCents !== null && limitCents !== undefined && openCents + totalCents > limitCents);
    if (!exceeded) return { overridden: false };
    const details: Record<string, unknown> = {
      openCents,
      limitCents: limitCents ?? null,
      reason: blocked ? 'credito_bloqueado' : 'limite_excedido',
    };
    if (override && context.canApprove) return { overridden: true, details };
    throw new SalesApiError(409, 'CREDIT_LIMIT_EXCEEDED', blocked
      ? 'O crédito deste cliente está bloqueado. Peça a quem aprova vendas para liberar ou receba à vista.'
      : 'Esta venda passa do limite de crédito do cliente. Receba as contas em aberto, diminua o valor ou peça a quem aprova vendas para liberar.', details);
  }

  /** Documento novo a partir de um comando (criar, converter, duplicar, venda de outro domínio). */
  private async prepareNew(
    context: SalesContext,
    kind: SalesDocumentKind,
    command: SalesDocumentCommand,
    settings: SalesSettings,
    extra: { id: string; origin: SalesOrigin; sourceDocumentId?: string; serviceOrderId?: string; inheritedApproval?: string; referencePricing?: boolean;
      /** R27: modo do preço da origem (vale o combinado com o cliente, não a configuração de hoje) e o total dela. */
      priceTaxMode?: PriceTaxMode; previousTotalCents?: number;
      /** R27: quem pede é uma pessoa: com imposto por fora (ou total diferente da origem) ela confere o total antes. */
      confirmTotal?: boolean;
      /** R27: as parcelas vieram de outro documento: acompanham o total novo. */
      copiedInstallments?: boolean;
      cycle?: SaleContractCycle; onFiscalBlock?: FiscalBlockPolicy },
    /** A transação aberta de quem chama (o fuso é lido nela). */
    tx?: Tx,
  ): Promise<Prepared> {
    const { scope, actorId } = context;
    // Convertido ou faturado: a pessoa veio do documento já aceito, não foi escolhida agora.
    const party = await this.customer(scope, command.partyId, extra.sourceDocumentId === undefined ? context.reachesParty : undefined);
    const salesperson = command.salespersonId === undefined ? null : await this.salesperson(scope, command.salespersonId);
    const ownerId = salesperson?.userId ?? actorId;
    context.authorize(ownerId, 'create');
    await this.assertFinanceRefs(context, command);

    const issueDate = command.issueDate ?? await this.todayOf(scope, tx);
    const priceList = await this.priceListFor(scope, command.priceListId, party);
    const { items: priced, referenceUnitCents } = await this.lines(scope, command.items, priceList, issueDate);
    const items = priced.map((item) => ({ id: randomUUID(), ...item }));
    const computed = computeTotals({
      items, ...(command.discount ? { discount: command.discount } : {}),
      freightCents: command.freightCents ?? 0, otherCostsCents: command.otherCostsCents ?? 0,
    });
    // F2-FIX16: a conversão não remede o preço contra a referência de hoje (o catálogo pode ter subido
    // depois do orçamento); a aprovação da origem segue no destino, para a trilha mostrar quem liberou.
    const approvedDiscountBy = this.discountApproval(context, computed, settings, extra.inheritedApproval,
      extra.referencePricing ? { items, referenceUnitCents } : undefined) ?? extra.inheritedApproval;

    const validUntil = kind === 'orcamento' ? command.validUntil ?? addDays(issueDate, settings.defaultValidityDays) : command.validUntil;
    const agreed = withoutUndefined({
      id: extra.id,
      kind,
      partyId: party.id,
      salespersonId: command.salespersonId,
      priceListId: command.priceListId,
      issueDate,
      validUntil,
      deliveryDate: command.deliveryDate,
      financeCategoryId: command.financeCategoryId,
      costCenterId: command.costCenterId,
      bankAccountId: command.bankAccountId,
      items,
      discount: command.discount,
      freightCents: command.freightCents,
      otherCostsCents: command.otherCostsCents,
      notes: command.notes,
      internalNotes: command.internalNotes,
      fiscalNotes: command.fiscalNotes,
      fiscalOperationNature: command.fiscalOperationNature,
      fiscalOperationRuleId: command.fiscalOperationRuleId,
      origin: extra.origin,
      sourceDocumentId: extra.sourceDocumentId,
      serviceOrderId: extra.serviceOrderId,
      opportunityId: command.opportunityId,
      contractId: command.contractId,
      ownerId,
      approvedDiscountBy,
      // R27: no caixa o preço da prateleira é o que o cliente paga, qualquer que seja a configuração de Vendas.
      priceTaxMode: shownPriceTaxMode(extra.origin === 'pdv' ? DEFAULT_PRICE_TAX_MODE : extra.priceTaxMode ?? settings.priceTaxMode),
    }) as Omit<SalesDocumentDraft, 'number'>;
    const price = await this.priceOf(scope, agreed.priceTaxMode, () => prepareSalesDocument({ ...agreed, number: 1 }), extra.cycle);
    const taxesOnTopCents = paysShelfPrice({ kind, origin: extra.origin }) ? 0 : price?.taxesOnTopCents ?? 0;
    const totalCents = computed.totals.totalCents + taxesOnTopCents;
    if (extra.confirmTotal) assertTotalSeen({ kind, agreedCents: computed.totals.totalCents, totalCents, price }, command.expectedTotalCents, extra.previousTotalCents);
    const block = kind === 'venda' ? price?.block ?? null : null;
    // Com CBS e IBS somados por fora, a rotina não cobra um valor que a nota ainda não pode confirmar. Quem diz é a conta feita, não a data.
    const charged = agreed.priceTaxMode === 'sem' && (price?.taxes?.cbsCents ?? 0) + (price?.taxes?.ibsCents ?? 0) > 0;
    const acceptedByRoutine = (extra.onFiscalBlock === 'accept' || extra.origin === 'pdv') && !charged;
    const acknowledged = block !== null && (acceptedByRoutine || command.acknowledgeFiscalBlock?.readinessHash === block.readinessHash);
    if (block && !acknowledged && extra.onFiscalBlock !== 'report') throw fiscalNotReady(block, amounts(computed.totals.totalCents, totalCents, price));

    let installments = command.installments;
    if (installments !== undefined) {
      installments = extra.copiedInstallments ? rescaleInstallments(totalCents, installments) : installmentsWithTaxes(computed.totals.totalCents, totalCents, installments);
    }
    if (kind === 'venda' && (installments === undefined || installments.length === 0)) {
      installments = defaultInstallments(totalCents, settings.defaultInstallments,
        addDays(issueDate, settings.defaultIntervalDays), settings.defaultIntervalDays, 'a_combinar');
    }
    const draft: Omit<SalesDocumentDraft, 'number'> = { ...agreed, taxesOnTopCents, ...(installments !== undefined ? { installments } : {}) };
    return { draft, party, totalCents, ...(price ? { price } : {}), ...(block && acknowledged ? { acknowledged: block, ...(acceptedByRoutine ? { acceptedByRoutine } : {}) } : {}) };
  }

  /** R27: na alteração, as parcelas acompanham o imposto: as que somam o combinado e as gravadas quando só o imposto mudou. */
  private patchInstallments(patch: Record<string, unknown>, current: SalesDocument, agreedCents: number, taxesOnTopCents: number): void {
    const sent = patch.installments as SalesInstallment[] | undefined;
    const totalCents = agreedCents + taxesOnTopCents;
    const next = sent === undefined && agreedCents === agreedCentsOf(current.totals)
      ? rescaleInstallments(totalCents, current.installments)
      : installmentsWithTaxes(agreedCents, totalCents, sent ?? current.installments);
    if (sent !== undefined || JSON.stringify(next) !== JSON.stringify(current.installments)) patch.installments = next;
  }

  /**
   * R27-B6: o preço pela conta única, com o documento montado como vai ser gravado. Preço sem imposto que não dá para calcular não tem
   * total certo: recusa (nunca cobra um valor e emite outro).
   */
  private async priceOf(scope: SalesScope, mode: PriceTaxMode | undefined, build: () => PreparedSalesDocument, cycle?: SaleContractCycle): Promise<SalePrice | undefined> {
    if (!this.options.price) {
      if (mode === 'sem') throw taxUnknown([]);
      return undefined;
    }
    const { legacySource: _legacy, ...doc } = build();
    const at = new Date(0).toISOString();
    const price = await this.options.price.price(scope, {
      ...doc, id: doc.id!, items: doc.items.map((item) => ({ ...item, id: item.id ?? randomUUID() })), createdAt: at, updatedAt: at, version: at,
    }, mode ?? DEFAULT_PRICE_TAX_MODE, cycle);
    if (price.refusal) {
      const { code, message, nextStep } = price.refusal;
      const reasons: SaleFiscalBlock['reasons'] = [{ code, model: null, message, nextStep }];
      throw new SalesApiError(422, code, `${message} O que fazer: ${nextStep} Nada foi gravado nem cobrado.`, { reasons });
    }
    if (price.taxesOnTopCents === null && mode === 'sem') throw taxUnknown(price.block?.reasons ?? []);
    return price;
  }

  /**
   * F2-FIX3 (achado 6): categoria, centro de custo e conta que vão para o título a receber. Primeiro o
   * escopo do perfil (403, sem revelar se o id existe), depois a existência na empresa (422).
   */
  private async assertFinanceRefs(context: SalesContext, refs: SalesFinanceRefs): Promise<void> {
    if (!SALES_FINANCE_REF_FIELDS.some((field) => typeof refs[field] === 'string' && refs[field] !== '')) return;
    const scopes = context.financeScopes;
    if (scopes && (!withinFinanceScope(scopes.bankAccountIds, refs.bankAccountId) || !withinFinanceScope(scopes.costCenterIds, refs.costCenterId))) {
      throw new SalesApiError(403, 'ACCESS_SCOPE_DENIED',
        'A conta bancária ou o centro de custo escolhido está fora do seu acesso. Escolha um que você pode usar ou peça ao dono da empresa.');
    }
    const unknown = this.lookups.finance ? await this.lookups.finance.unknownRefs(context.scope, refs) : [];
    if (unknown.length > 0) throw financeRefsUnknown(unknown);
  }

  /** Conversão/faturamento: copia o documento de origem; parcelas do pedido de conversão, da origem ou padrão. */
  private prepareFromSource(
    context: SalesContext,
    source: SalesDocument,
    kind: 'venda' | 'pedido',
    input: Pick<SalesConvertCommand, 'issueDate' | 'installments' | 'expectedTotalCents' | 'acknowledgeFiscalBlock'>,
    settings: SalesSettings,
    targetId: string,
  ): Promise<Prepared> {
    const command = commandFromDocument(source);
    // Sem data informada: hoje (o dia da empresa, em `prepareNew`), nunca a data da origem.
    if (input.issueDate === undefined) delete command.issueDate;
    else command.issueDate = input.issueDate;
    delete command.validUntil;
    if (input.installments !== undefined) command.installments = input.installments;
    if (input.expectedTotalCents !== undefined) command.expectedTotalCents = input.expectedTotalCents;
    if (input.acknowledgeFiscalBlock !== undefined) command.acknowledgeFiscalBlock = input.acknowledgeFiscalBlock;
    return this.prepareNew(context, kind, command, settings, {
      id: targetId,
      // `pdv` marca a venda feita no caixa, que tem estoque, título e nota de lá. Orçamento do caixa que vira venda em Vendas é venda de Vendas.
      origin: source.origin === 'pdv' ? 'manual' : source.origin,
      sourceDocumentId: source.id,
      priceTaxMode: source.priceTaxMode ?? 'inclui',
      previousTotalCents: source.totals.totalCents,
      confirmTotal: true,
      copiedInstallments: input.installments === undefined,
      ...(source.approvedDiscountBy ? { inheritedApproval: source.approvedDiscountBy } : {}),
    });
  }

  private async preparePatch(context: SalesContext, current: SalesDocument, command: SalesPatchCommand, settings: SalesSettings, expectedTotalCents?: number): Promise<SalesDocumentPatch> {
    const { scope } = context;
    const patch: Record<string, unknown> = { ...command };
    if (!isEditable(current)) return this.lockedPatch(context, current, command);
    if (command.ownerId !== undefined) {
      throw new SalesApiError(422, 'SALE_OWNER_CHANGE_NOT_ALLOWED', 'Em orçamento e pedido o dono segue o vendedor: troque o vendedor do documento.');
    }
    await this.assertFinanceRefs(context, {
      ...(typeof command.financeCategoryId === 'string' ? { financeCategoryId: command.financeCategoryId } : {}),
      ...(typeof command.costCenterId === 'string' ? { costCenterId: command.costCenterId } : {}),
      ...(typeof command.bankAccountId === 'string' ? { bankAccountId: command.bankAccountId } : {}),
    });

    const party = command.partyId === undefined ? null
      : await this.customer(scope, command.partyId, command.partyId.toLowerCase() === current.partyId.toLowerCase() ? undefined : context.reachesParty);
    if (command.salespersonId !== undefined && command.salespersonId !== null) {
      const salesperson = await this.salesperson(scope, command.salespersonId);
      if (salesperson.userId && salesperson.userId !== current.ownerId) {
        context.authorize(salesperson.userId, 'edit');
        patch.ownerId = salesperson.userId;
      }
    }
    if (command.priceListId !== undefined && command.priceListId !== null) await this.priceListFor(scope, command.priceListId, null);

    // A aprovação vale para o cliente, os itens, as quantidades e os preços que ela viu: mudou um deles, ou a tabela, mede tudo de novo.
    const newParty = party !== null && !sameId(party.id, current.partyId);
    const newPriceList = command.priceListId !== undefined && !sameId(command.priceListId ?? undefined, current.priceListId);
    if (command.items !== undefined || command.discount !== undefined || newParty || newPriceList) {
      const on = command.issueDate ?? current.issueDate;
      const listId = command.priceListId === undefined ? current.priceListId : command.priceListId ?? undefined;
      const priceList = await this.priceListFor(scope, listId, party ?? await this.lookups.parties.get(scope, current.partyId));
      // F2-FIX16 (I-1): linhas novas trazem a referência; as gravadas são medidas contra a referência de hoje.
      const priced: PricedLines = command.items !== undefined
        ? await this.lines(scope, command.items, priceList, on)
        : { items: current.items, referenceUnitCents: await this.referenceUnits(scope, current.items, priceList, on) };
      if (command.items !== undefined) patch.items = priced.items;
      const discount = command.discount === undefined ? current.discount : command.discount ?? undefined;
      const computed = computeTotals({
        items: priced.items, ...(discount ? { discount } : {}),
        freightCents: command.freightCents ?? current.freightCents, otherCostsCents: command.otherCostsCents ?? current.otherCostsCents,
      });
      // Preço aprovado de item que saiu do catálogo: não há tabela para medir, então vale como acima do limite.
      const unmeasured = current.approvedDiscountBy !== undefined && priced.referenceUnitCents.includes(null);
      const approval = this.discountApproval(context, computed, settings, undefined, priced, unmeasured);
      patch.approvedDiscountBy = approval ?? (current.approvedDiscountBy ? null : undefined);
    }
    if (PRICED_FIELDS.some((field) => command[field] !== undefined)) {
      const agreed = mergeSalesPatch(current, { ...withoutUndefined(patch), taxesOnTopCents: 0, installments: [] });
      const price = await this.priceOf(scope, current.priceTaxMode, () => agreed);
      const taxesOnTopCents = paysShelfPrice(current) ? 0 : price?.taxesOnTopCents ?? 0;
      const agreedCents = agreed.totals.totalCents;
      if (agreedCents + taxesOnTopCents !== current.totals.totalCents) assertTotalSeen({ kind: current.kind, agreedCents, totalCents: agreedCents + taxesOnTopCents, price }, expectedTotalCents, undefined);
      if (taxesOnTopCents !== (current.totals.taxesOnTopCents ?? 0)) patch.taxesOnTopCents = taxesOnTopCents;
      this.patchInstallments(patch, current, agreedCents, taxesOnTopCents);
    } else if (command.installments !== undefined) {
      this.patchInstallments(patch, current, agreedCentsOf(current.totals), current.totals.taxesOnTopCents ?? 0);
    }
    return withoutUndefined(patch) as SalesDocumentPatch;
  }

  /**
   * F2-FIX6: documento travado. Só a venda confirmada aceita edição, e só das observações (whitelist
   * aqui, não só no repositório). F2-FIX16 (I-2): o vendedor também trava — a venda já gerou recebíveis
   * e comissão no nome dele e conta no relatório "por vendedor"; corrigir é cancelar e refazer.
   * Qualquer outro campo, ou documento travado de outro tipo: 409 SALE_LOCKED, nada gravado.
   *
   * F3-H3 ("lockedPatch sem ownerId", §10 da F2): a venda confirmada também aceita trocar o DONO
   * (`ownerId`, quem vê no "só os seus") — a carteira de quem saiu passa a outro vendedor. Só com
   * `sales.approve` (sem ela: 403 SALE_OWNER_CHANGE_FORBIDDEN); quem aprova também precisa poder editar
   * documento do novo dono; o novo dono é usuário de um vendedor ATIVO da empresa (422). O vendedor (e a
   * comissão) não muda. `update` repassa os títulos em aberto e grava `sales.owner_transfer`. O mesmo
   * dono de hoje não conta como troca (sai do patch).
   */
  private async lockedPatch(context: SalesContext, current: SalesDocument, command: SalesPatchCommand): Promise<SalesDocumentPatch> {
    const fields = Object.keys(command).filter((key) => (command as Record<string, unknown>)[key] !== undefined);
    const confirmedSale = current.kind === 'venda' && current.status === 'confirmada';
    if (!confirmedSale || fields.some((field) => !CONFIRMED_SALE_FIELDS.has(field))) throw new SalesError('SALE_LOCKED');
    const patch: Record<string, unknown> = {};
    for (const field of fields) patch[field] = (command as Record<string, unknown>)[field];
    if (command.ownerId !== undefined) {
      const ownerId = typeof command.ownerId === 'string' ? command.ownerId.trim() : '';
      if (ownerId === current.ownerId) {
        delete patch.ownerId;
      } else {
        if (!context.canApprove) {
          throw new SalesApiError(403, 'SALE_OWNER_CHANGE_FORBIDDEN', 'Trocar o dono de uma venda confirmada precisa de quem aprova vendas. Peça a um gestor com essa permissão.');
        }
        const salesperson = ownerId ? await this.lookups.pricing.findSalespersonByUserId(context.scope, ownerId) : null;
        if (!salesperson || !salesperson.active) {
          throw new SalesApiError(422, 'SALES_SALESPERSON_NOT_FOUND', 'O novo dono precisa ser um vendedor ativo desta empresa, com usuário. Escolha outro vendedor.');
        }
        context.authorize(ownerId, 'edit');
        patch.ownerId = ownerId;
      }
    }
    if (Object.keys(patch).length === 0) throw new SalesApiError(400, 'SALES_PATCH_EMPTY', 'Nada para alterar: o dono informado já é o dono da venda.');
    return patch as SalesDocumentPatch;
  }

  /**
   * Desconto total (linhas + cabeçalho) acima de `max_discount_bp` sobre o bruto exige `sales.approve`.
   * F2-FIX16 (I-1): com `reference` (criação e edição pela tela/API), também o desconto EFETIVO de cada
   * linha contra o preço de referência (tabela/variação/item, o mesmo que o formulário sugere):
   * 1 − (total da linha − parte do desconto do cabeçalho) ÷ (preço de referência × quantidade). Preço
   * digitado abaixo da referência conta como desconto. Linha sem referência: só o desconto informado.
   * A comissão segue sobre o valor real (não muda aqui). Com ela grava quem aprovou; documento
   * convertido herda a aprovação da origem.
   */
  private discountApproval(
    context: SalesContext,
    computed: ReturnType<typeof computeTotals>,
    settings: SalesSettings,
    inherited: string | undefined,
    reference?: { items: readonly SalesDraftItem[]; referenceUnitCents: ReadonlyArray<number | null> },
    unmeasured = false,
  ): string | undefined {
    const exceeded = unmeasured || exceedsDiscountLimit(computed, settings.maxDiscountBp, reference && reference.items.map((item, index) => ({
      quantity: item.quantity, referenceUnitCents: reference.referenceUnitCents[index] ?? null,
    })));
    if (!exceeded) return undefined;
    if (inherited) return inherited;
    if (!context.canApprove) {
      throw new SalesApiError(403, 'SALES_DISCOUNT_APPROVAL_REQUIRED', 'O desconto passa do limite que você pode dar. Peça a quem aprova descontos.', {
        maxDiscountBp: settings.maxDiscountBp,
      });
    }
    return context.actorId;
  }

  private async customer(scope: SalesScope, partyId: string, reaches?: PartyReach): Promise<Party> {
    const party = isUuid(partyId) ? await this.lookups.parties.get(scope, partyId) : null;
    if (!party || reaches?.(party) === false) throw new SalesApiError(422, 'SALES_PARTY_NOT_FOUND', new SalesError('SALES_PARTY_NOT_FOUND').message);
    if (!party.active || !party.roles.includes('customer')) {
      throw new SalesApiError(422, 'SALES_PARTY_NOT_CUSTOMER', 'Esta pessoa não é um cliente ativo. Marque o papel de cliente no cadastro (ou reative) e tente de novo.');
    }
    return party;
  }

  private async salesperson(scope: SalesScope, id: string) {
    const salesperson = isUuid(id) ? await this.lookups.pricing.getSalesperson(scope, id) : null;
    if (!salesperson || !salesperson.active) {
      throw new SalesApiError(422, 'SALES_SALESPERSON_NOT_FOUND', new SalesError('SALES_SALESPERSON_NOT_FOUND').message);
    }
    return salesperson;
  }

  /** Tabela informada (tem que existir) ou a padrão do cliente (ignorada se sumiu). */
  private async priceListFor(scope: SalesScope, priceListId: string | undefined, party: Party | null): Promise<PriceList | null> {
    if (priceListId !== undefined) {
      const list = isUuid(priceListId) ? await this.lookups.pricing.getPriceList(scope, priceListId) : null;
      if (!list) throw new SalesApiError(422, 'SALES_PRICE_LIST_NOT_FOUND', new SalesError('SALES_PRICE_LIST_NOT_FOUND').message);
      return list;
    }
    if (party?.defaultPriceListId && isUuid(party.defaultPriceListId)) {
      return this.lookups.pricing.getPriceList(scope, party.defaultPriceListId);
    }
    return null;
  }

  /**
   * Linhas: item e variação ativos do catálogo; preço, descrição e custo do catálogo quando não vêm.
   * F2-FIX16: devolve também o preço de referência de cada linha (o mesmo `resolveUnitPrice` que sugere
   * o preço), para a alçada medir o preço digitado.
   */
  private async lines(scope: SalesScope, commands: readonly SalesItemCommand[], priceList: PriceList | null, on: string): Promise<PricedLines> {
    if (!Array.isArray(commands) || commands.length === 0) throw new SalesError('SALES_ITEMS_REQUIRED');
    if (commands.length > SALES_LIMITS.maxItems) throw new SalesError('SALES_TOO_MANY_ITEMS');
    const cache = new Map<string, CatalogItem | null>();
    const lines: SalesDraftItem[] = [];
    const referenceUnitCents: number[] = [];
    for (const command of commands) {
      if (!isUuid(command.itemId) || (command.variantId !== undefined && !isUuid(command.variantId))) throw itemNotFound();
      const key = command.itemId.toLowerCase();
      if (!cache.has(key)) cache.set(key, await this.lookups.catalog.get(scope, key));
      const item = cache.get(key);
      if (!item) throw itemNotFound();
      const variant = command.variantId === undefined ? undefined : item.variants.find((candidate) => candidate.id === command.variantId!.toLowerCase());
      if (command.variantId !== undefined && !variant) throw itemNotFound();
      if (!item.active || (variant && !variant.active)) {
        throw new SalesApiError(422, 'SALES_ITEM_INACTIVE', `O item "${item.name}" está inativo. Reative no catálogo ou escolha outro item.`, { itemId: item.id });
      }
      const referenceCents = resolveUnitPrice({
        item: pricingItem(item), ...(variant ? { variantId: variant.id } : {}), priceList, on,
      }).unitPriceCents;
      const unitPriceCents = command.unitPriceCents ?? referenceCents;
      referenceUnitCents.push(referenceCents);
      const description = command.description?.trim() || describe(item, variant);
      const costCents = variant?.costPriceCents ?? item.costPriceCents;
      lines.push(withoutUndefined({
        itemId: item.id,
        variantId: variant?.id,
        description,
        quantity: command.quantity,
        unitPriceCents,
        discountCents: command.discountCents,
        costCents,
      }) as SalesDraftItem);
    }
    return { items: lines, referenceUnitCents };
  }

  /**
   * F2-FIX16: preço de referência de linhas já gravadas (edição que muda só o desconto). Item ou variação
   * que sumiu do catálogo (ou inativo): sem referência (`null`) — vale só o desconto informado.
   */
  private async referenceUnits(scope: SalesScope, items: ReadonlyArray<{ itemId: string; variantId?: string }>, priceList: PriceList | null, on: string): Promise<Array<number | null>> {
    const cache = new Map<string, CatalogItem | null>();
    const units: Array<number | null> = [];
    for (const line of items) {
      if (!isUuid(line.itemId) || (line.variantId !== undefined && !isUuid(line.variantId))) {
        units.push(null);
        continue;
      }
      const key = line.itemId.toLowerCase();
      if (!cache.has(key)) cache.set(key, await this.lookups.catalog.get(scope, key));
      const item = cache.get(key);
      const variant = line.variantId === undefined ? undefined : item?.variants.find((candidate) => candidate.id === line.variantId!.toLowerCase());
      if (!item || !item.active || (line.variantId !== undefined && (!variant || !variant.active))) {
        units.push(null);
        continue;
      }
      units.push(resolveUnitPrice({ item: pricingItem(item), ...(variant ? { variantId: variant.id } : {}), priceList, on }).unitPriceCents);
    }
    return units;
  }

  /** Trava o documento e confere a versão lida pela pessoa (ou, sem ela, a lida neste pedido); se mudou no meio, 409. */
  private async lockUnchanged(tx: Tx, context: SalesContext, version: string, id: string, action: SalesRecordAction): Promise<SalesDocument> {
    const current = await this.store.repository.lock(tx, context.scope, id);
    if (!current) throw salesDocumentNotFound();
    context.authorize(current.ownerId, action);
    assertVersion(current, version, context.actorId);
    return current;
  }

  /**
   * Destino ativo do orçamento convertido no tipo pedido. Destino ativo de OUTRO tipo (ex.: virou
   * pedido e agora pedem venda): 409. Nenhum ativo (todos cancelados): `null` — pode converter de novo.
   */
  private async activeConversion(scope: SalesScope, sourceId: string, kind: 'venda' | 'pedido', tx?: Tx): Promise<SalesDocument | null> {
    const same = await this.store.repository.findActiveBySource(scope, sourceId, kind, tx);
    if (same) return same;
    const other = await this.store.repository.findActiveBySource(scope, sourceId, kind === 'venda' ? 'pedido' : 'venda', tx);
    if (other) throw invalidTransition();
    return null;
  }

  /** Repetição com a mesma chave: devolve o documento, se quem pede ainda o vê. */
  private visibleReplay(context: SalesContext, doc: SalesDocument): SalesDocument {
    try {
      context.authorize(doc.ownerId, 'view');
    } catch {
      throw new SalesApiError(409, 'SALES_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada num documento que você não pode ver. Recarregue a tela e envie de novo.');
    }
    return doc;
  }

  /** Corrida perdida (mesma chave ou mesma conversão ao mesmo tempo): devolve o documento de quem ganhou. */
  private async raceWinner(error: unknown, read: () => Promise<SalesDocument | null>): Promise<SalesDocument | null> {
    if (!(error instanceof SalesError) || (error.code !== 'SALES_ID_DUPLICATE' && error.code !== 'SALES_SOURCE_ALREADY_CONVERTED')) return null;
    return read();
  }
}

type PricedLines = { items: SalesDraftItem[]; referenceUnitCents: Array<number | null> };

function sameId(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
}

function sameQuantity(stored: string, sent: unknown): boolean {
  if (typeof sent !== 'string') return false;
  try {
    return canonicalQuantity(stored) === canonicalQuantity(sent);
  } catch {
    return false;
  }
}

/**
 * F2-FIX16 (M-5): a repetição com a mesma `idempotencyKey` só devolve o documento quando o pedido é o
 * mesmo — tipo, cliente, itens (item, variação, quantidade, preço e desconto informados), desconto do
 * cabeçalho, frete e outros custos (e vendedor, tabela e data, quando vieram). Outro corpo: 422
 * IDEMPOTENCY_KEY_REUSED, em vez de devolver calado o documento antigo como se fosse o novo.
 */
function sameCreateRequest(doc: SalesDocument, input: SalesDocumentCommand & { kind: SalesDocumentKind }): SalesDocument {
  const items = Array.isArray(input.items) ? input.items : [];
  const same = doc.kind === input.kind
    && sameId(doc.partyId, input.partyId)
    && (input.salespersonId === undefined || sameId(doc.salespersonId, input.salespersonId))
    && (input.priceListId === undefined || sameId(doc.priceListId, input.priceListId))
    && (input.issueDate === undefined || doc.issueDate === input.issueDate)
    && doc.items.length === items.length
    && items.every((item, index) => {
      const stored = doc.items[index]!;
      return sameId(stored.itemId, item.itemId)
        && (item.variantId === undefined ? stored.variantId === undefined : sameId(stored.variantId, item.variantId))
        && sameQuantity(stored.quantity, item.quantity)
        && (item.unitPriceCents === undefined || stored.unitPriceCents === item.unitPriceCents)
        && (item.discountCents ?? 0) === (stored.discountCents ?? 0);
    })
    && (input.discount && input.discount.value > 0
      ? doc.discount.type === input.discount.type && doc.discount.value === input.discount.value
      : doc.discount.value === 0)
    && (input.expectedTotalCents === undefined || doc.kind !== 'venda' || input.expectedTotalCents === doc.totals.totalCents)
    && (input.freightCents ?? 0) === doc.freightCents
    && (input.otherCostsCents ?? 0) === doc.otherCostsCents
    && sameRestOfBody(doc, input, items);
  if (!same) throw idempotencyKeyReused();
  return doc;
}

function idempotencyKeyReused(): SalesApiError {
  return new SalesApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada com outros dados. Recarregue a tela e salve de novo.');
}

/** Trilha da venda liberada acima do limite de crédito (também lida na repetição do criar). */
const CREDIT_OVERRIDE_ACTION = 'sales.credit_limit.override';

/** Texto livre como o banco guarda: só espaço em branco vira ausente. */
function storedText(value: string | undefined): string | undefined {
  return value === undefined || value.trim().length === 0 ? undefined : value;
}

/** Referência (categoria, centro de custo, conta, natureza) como o banco guarda: aparada, vazia = ausente. */
function storedReference(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/**
 * F2-FIX18 (parecer Codex da FIX15/16, item 4): o resto do corpo também conta — parcelas, as três
 * observações (observação diferente é corpo diferente: devolver o documento antigo calado engana),
 * validade, entrega, referências financeiras, natureza da operação, oportunidade, contrato e a
 * descrição informada de cada item. O que o servidor preenche sozinho quando não veio (validade do
 * orçamento, parcelas padrão da venda, descrição tirada do catálogo) só é comparado quando veio.
 */
function sameRestOfBody(doc: SalesDocument, input: SalesDocumentCommand & { kind: SalesDocumentKind }, items: SalesDocumentCommand['items']): boolean {
  // R27: gravadas com o imposto por fora na proporção.
  const sentInstallments = installmentsWithTaxes(agreedCentsOf(doc.totals), doc.totals.totalCents, input.installments ?? []);
  const installmentsDefaulted = input.kind === 'venda' && sentInstallments.length === 0;
  return (input.validUntil === undefined ? input.kind === 'orcamento' || doc.validUntil === undefined : doc.validUntil === input.validUntil)
    && doc.deliveryDate === input.deliveryDate
    && storedReference(doc.financeCategoryId) === storedReference(input.financeCategoryId)
    && storedReference(doc.costCenterId) === storedReference(input.costCenterId)
    && storedReference(doc.bankAccountId) === storedReference(input.bankAccountId)
    && storedText(doc.fiscalOperationNature) === storedText(input.fiscalOperationNature)
    && sameId(doc.fiscalOperationRuleId, input.fiscalOperationRuleId)
    && storedText(doc.notes) === storedText(input.notes)
    && storedText(doc.internalNotes) === storedText(input.internalNotes)
    && storedText(doc.fiscalNotes) === storedText(input.fiscalNotes)
    && sameId(doc.opportunityId, input.opportunityId)
    && sameId(doc.contractId, input.contractId)
    && items.every((item, index) => item.description === undefined || item.description.trim() === doc.items[index]!.description)
    && (installmentsDefaulted || (doc.installments.length === sentInstallments.length
      && sentInstallments.every((sent, index) => {
        const stored = doc.installments[index]!;
        return stored.number === sent.number && stored.dueDate === sent.dueDate
          && stored.amountCents === sent.amountCents && stored.method === sent.method;
      })));
}

/** FIX-REV-E: campos que mudam o valor combinado: só com a versão lida. */
const VERSIONED_FIELDS = new Set<string>(['items', 'discount', 'freightCents', 'otherCostsCents', 'installments']);

/** R27: campos que mudam o imposto: a alteração refaz a conta. */
const PRICED_FIELDS = ['partyId', 'issueDate', 'priceListId', 'items', 'discount', 'freightCents', 'otherCostsCents', 'fiscalOperationRuleId'] as const;

/** R27: o orçamento do caixa vale o preço da prateleira, o mesmo que o caixa cobra; o ajuste da nota só entra se ele virar venda ou pedido em Vendas. */
const paysShelfPrice = (doc: { kind: SalesDocumentKind; origin?: SalesOrigin }) => doc.kind === 'orcamento' && doc.origin === 'pdv';

/** Combinado, o que soma por cima e total, para a pessoa conferir. */
function amounts(agreedCents: number, totalCents: number, price: SalePrice | undefined): Record<string, unknown> {
  return { agreedCents, taxesOnTopCents: totalCents - agreedCents, ...(price?.taxes ? { taxes: price.taxes } : {}), totalCents };
}

/**
 * R27: quem confirma precisa ter visto o total. Pede a conferência quando ele é diferente do combinado (imposto por fora ou o ajuste de centavo
 * da nota de serviço) ou do que estava no documento de origem. No orçamento e no pedido, só o ajuste de centavo pergunta: o imposto por fora
 * ainda é conferido quando virar venda.
 */
function assertTotalSeen(
  sale: { kind: SalesDocumentKind; agreedCents: number; totalCents: number; price: SalePrice | undefined }, expectedTotalCents: number | undefined, previousTotalCents: number | undefined,
): void {
  const { agreedCents, totalCents, price } = sale;
  if (expectedTotalCents === totalCents || (sale.kind !== 'venda' && previousTotalCents === undefined && totalCents >= agreedCents)) return;
  if (expectedTotalCents === undefined && totalCents === (previousTotalCents ?? agreedCents)) return;
  const sum = totalSumText(agreedCents, totalCents);

  const before = previousTotalCents !== undefined && previousTotalCents !== totalCents ? ` (no documento de origem era ${formatBRL(previousTotalCents)})` : '';
  throw new SalesApiError(409, 'SALES_TOTAL_CHANGED', `Confira o total com o cliente antes de confirmar: ${sum}${before}. Nada foi gravado: se estiver certo, confirme de novo.`, {
    ...amounts(agreedCents, totalCents, price), ...(previousTotalCents !== undefined ? { previousTotalCents } : {}), ...(sale.kind === 'venda' && price?.block ? price.block : {}),
  });
}

const reasonsText = (reasons: SaleFiscalBlock['reasons']) => reasons.map((reason) => `Motivo: ${reason.message} O que fazer: ${reason.nextStep}`).join(' ');

function fiscalNotReady(block: SaleFiscalBlock, values: Record<string, unknown>): SalesApiError {
  return new SalesApiError(409, 'SALES_FISCAL_NOT_READY', `A nota desta venda não vai sair pelo DZ23. ${reasonsText(block.reasons)}`, { ...values, ...block });
}

function taxUnknown(reasons: SaleFiscalBlock['reasons']): SalesApiError {
  return new SalesApiError(422, 'SALES_TAX_UNKNOWN',
    `O preço é sem imposto e ainda não dá para calcular o que soma por fora, então não há total certo para cobrar. ${reasons.length > 0 ? reasonsText(reasons) : 'Refaça a operação pela tela de Vendas.'}`, { reasons });
}

const STATUS_TEXT: Record<SalesDocumentStatus, string> = {
  rascunho: 'em rascunho', enviado: 'aguardando a aprovação do cliente', aprovado: 'aprovado', recusado: 'recusado', expirado: 'vencido', convertido: 'convertido',
  aberto: 'aberto', faturado: 'faturado', confirmada: 'confirmada', cancelado: 'cancelado', cancelada: 'cancelada',
};

function isEditable(doc: SalesDocument): boolean {
  return (SALES_EDITABLE_STATUSES[doc.kind] as readonly string[]).includes(doc.status);
}

function versionRequired(): SalesApiError {
  return new SalesApiError(400, 'SALES_VERSION_REQUIRED',
    'Para mudar itens, preço, desconto, frete ou parcelas, envie a versão que você leu (ela vem em "version" ao abrir o documento). '
      + 'Sem ela, a mudança poderia apagar o que outra pessoa acabou de salvar. Abra o documento de novo e refaça a mudança.', { fields: ['version'] });
}

/** FIX-REV-E: 409 de quem salva sobre um documento que já andou: quem mexeu, como ele está agora e o que fazer. Só depois de `authorize`. */
function assertVersion(current: SalesDocument, version: string | undefined, actorId: string): void {
  if (version === undefined || current.version === version) return;
  const feminine = current.kind === 'venda';
  const byCustomer = current.updatedBy?.startsWith('cliente-link:') ? current.updatedBy : undefined;
  const { changedBy, who } = whoChanged(current.updatedBy, actorId, { feminine, ...(byCustomer ? { robot: { actor: byCustomer, code: 'cliente', name: 'o cliente, pelo link,' } } : {}) });
  throw new SalesApiError(409, 'SALES_DOCUMENT_CHANGED',
    `${feminine ? 'Esta' : 'Este'} ${KIND_LABEL[current.kind].toLowerCase()} mudou depois que você abriu a tela (${who}). Agora ${feminine ? 'ela' : 'ele'} está ${STATUS_TEXT[current.status]}, `
      + `no valor de ${formatBRL(current.totals.totalCents)}. ${NOTHING_SAVED}`,
    { changedBy, current: { version: current.version, status: current.status, totalCents: current.totals.totalCents } });
}

/** O que o cliente aprovou: itens, preços, descontos, frete, outros custos, parcelas e para quem é. Observação, prazo e vendedor não contam. */
function sameApprovedTerms(before: SalesDocument, after: SalesDocument): boolean {
  const terms = (doc: SalesDocument) => JSON.stringify([
    doc.partyId, doc.totals.itemsCents, doc.totals.discountCents, doc.totals.freightCents, doc.totals.otherCostsCents, doc.totals.totalCents,
    doc.items.map((item) => [item.itemId, item.variantId ?? null, item.description, item.quantity, item.unitPriceCents, item.discountCents ?? 0]),
    [...doc.installments].sort((a, b) => a.number - b.number).map((row) => [row.number, row.dueDate, row.amountCents, row.method]),
  ]);
  return terms(before) === terms(after);
}

/** Duplicar sem poder aprovar o desconto: o mesmo código da criação, com o que fazer a partir da cópia. */
function copyNeedsApproval(error: unknown): unknown {
  if (!(error instanceof SalesApiError) || error.code !== 'SALES_DISCOUNT_APPROVAL_REQUIRED') return error;
  return new SalesApiError(error.statusCode, error.code,
    'Os preços deste documento passam do desconto que você pode dar, e a aprovação dele não vale para a cópia. Peça a quem aprova descontos para duplicar, ou comece um orçamento novo com os preços da tabela.', error.details);
}

function quoteConvertedAtPos(): SalesApiError {
  return new SalesApiError(409, 'SALES_QUOTE_CONVERTED_AT_POS', 'Este orçamento já virou venda no caixa (PDV). A venda está em Vendas, com origem PDV: não converta de novo.');
}

function saleHasPayments(): SalesApiError {
  return new SalesApiError(409, 'SALE_HAS_PAYMENTS', 'Há parcela recebida. Estorne o recebimento no Financeiro primeiro.');
}

export function pricingItem(item: CatalogItem): PricingCatalogItem {
  return {
    id: item.id,
    type: item.type,
    salePriceCents: item.salePriceCents,
    ...(item.categoryId ? { categoryId: item.categoryId } : {}),
    variants: item.variants.map((variant) => ({ id: variant.id, ...(variant.salePriceCents !== undefined ? { salePriceCents: variant.salePriceCents } : {}) })),
  };
}

function describe(item: CatalogItem, variant: CatalogVariant | undefined): string {
  const attributes = variant ? Object.entries(variant.attributes).map(([name, value]) => `${name}: ${value}`).join(', ') : '';
  const text = attributes ? `${item.name} (${attributes})` : item.name;
  return text.slice(0, SALES_LIMITS.maxDescriptionLength);
}

/** Documento gravado → comando (para converter e duplicar), com os preços e descrições gravados. */
function commandFromDocument(doc: SalesDocument): SalesDocumentCommand {
  return withoutUndefined({
    partyId: doc.partyId,
    salespersonId: doc.salespersonId,
    priceListId: doc.priceListId,
    issueDate: doc.issueDate,
    validUntil: doc.validUntil,
    deliveryDate: doc.deliveryDate,
    financeCategoryId: doc.financeCategoryId,
    costCenterId: doc.costCenterId,
    bankAccountId: doc.bankAccountId,
    items: doc.items.map((item) => withoutUndefined({
      itemId: item.itemId,
      variantId: item.variantId,
      description: item.description,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      discountCents: item.discountCents,
    }) as SalesItemCommand),
    discount: doc.discount.value > 0 ? { ...doc.discount } : undefined,
    freightCents: doc.freightCents,
    otherCostsCents: doc.otherCostsCents,
    installments: doc.installments.length > 0 ? doc.installments.map((installment) => ({ ...installment })) : undefined,
    notes: doc.notes,
    internalNotes: doc.internalNotes,
    fiscalNotes: doc.fiscalNotes,
    fiscalOperationNature: doc.fiscalOperationNature,
    fiscalOperationRuleId: doc.fiscalOperationRuleId,
    opportunityId: doc.opportunityId,
    contractId: doc.contractId,
  }) as SalesDocumentCommand;
}

/** O que vai para a trilha: cabeçalho, totais e quantidade de linhas (sem as linhas). */
function snapshot(doc: SalesDocument): Record<string, unknown> {
  return withoutUndefined({
    kind: doc.kind,
    number: doc.number,
    status: doc.status,
    partyId: doc.partyId,
    salespersonId: doc.salespersonId,
    ownerId: doc.ownerId,
    origin: doc.origin,
    sourceDocumentId: doc.sourceDocumentId,
    serviceOrderId: doc.serviceOrderId,
    issueDate: doc.issueDate,
    totals: doc.totals,
    installments: doc.installments.length,
    itemCount: doc.items.length,
    approvedDiscountBy: doc.approvedDiscountBy,
    priceTaxMode: doc.priceTaxMode,
    notes: doc.notes,
    internalNotes: doc.internalNotes,
  });
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/** Campo vazio não pede escopo; `"all"` libera; lista libera só o id dela; outra coisa nega (falha fechada). */
function withinFinanceScope(allowed: unknown, id: string | undefined): boolean {
  if (id === undefined || id === '') return true;
  if (allowed === 'all') return true;
  return Array.isArray(allowed) && allowed.includes(id);
}

const FINANCE_REF_LABEL: Record<SalesFinanceRefField, { name: string; feminine: boolean }> = {
  financeCategoryId: { name: 'categoria financeira', feminine: true },
  costCenterId: { name: 'centro de custo', feminine: false },
  bankAccountId: { name: 'conta bancária', feminine: true },
};

/** 422 em pt-BR nomeando o que não é desta empresa. */
function financeRefsUnknown(fields: readonly SalesFinanceRefField[]): SalesApiError {
  const labels = fields.map((field) => FINANCE_REF_LABEL[field]);
  let message: string;
  if (labels.length === 1) {
    const { name, feminine } = labels[0]!;
    message = `${feminine ? 'A' : 'O'} ${name} escolhid${feminine ? 'a' : 'o'} não é desta empresa. Escolha ${feminine ? 'uma' : 'um'} da lista do Financeiro.`;
  } else {
    const named = labels.map(({ name, feminine }) => `${feminine ? 'a' : 'o'} ${name}`);
    const list = `${named.slice(0, -1).join(', ')} e ${named.at(-1)!}`;
    message = `${list.charAt(0).toUpperCase()}${list.slice(1)} escolhidos não são desta empresa. Escolha da lista do Financeiro.`;
  }
  return new SalesApiError(422, 'SALES_FINANCE_REF_UNKNOWN', message, { fields: [...fields] });
}
