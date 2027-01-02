import { createHash } from 'node:crypto';

import { businessToday } from '../../../shared/src/business-date.js';
import { MoneyError, formatBRL } from '../../../shared/src/money.js';
import { DEFAULT_PRICE_TAX_MODE } from '../../../shared/src/price-tax.js';
import { isPublicBuyerCode } from '../../../shared/src/public-buyer.js';
import { DEFAULT_SALES_SETTINGS } from '../../../shared/src/sales.js';
import { RecurrenceError, adjustmentDue, billingDates, competenceOf, daysInMonth } from '../../../shared/src/recurrence.js';
import { DrizzleCatalogRepository } from '../catalog/catalog.repository.js';
import { DEFAULT_BUSINESS_TIME_ZONE, readCompanyTimeZone } from '../companies/business-time-zone.js';
import { NOTHING_SAVED, whoChanged } from '../database/row-version.js';
import { REFORM_CHARGE_SINCE } from '../fiscal/tax-rules/index.js';
import { TenantIndexRatesReader } from '../integrations/index-rates/index-rates.repository.js';
import { accumulatePercents, lastMonths } from '../integrations/index-rates/index-rate.port.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { DrizzlePricingRepository } from '../pricing/pricing.repository.js';
import { resolveUnitPrice } from '../pricing/resolve-price.js';
import { SalesError } from '../sales/sales.errors.js';
import { DrizzleSalesRepository } from '../sales/sales.repository.js';
import { pricingItem } from '../sales/sales.service.js';
import { computeTotals, exceedsDiscountLimit, netUnitCents, totalSumText } from '../sales/sales-totals.js';
import { DrizzleDocumentSequenceRepository } from '../sequences/document-sequence.repository.js';
import { DocumentSequenceError, DocumentSequenceService } from '../sequences/document-sequence.service.js';
import { applyAccumulatedPercent } from './adjustment.js';
import { isUuid } from './contracts-validation.js';
import { DrizzleContractsRepository } from './contracts.repository.js';
import { ContractError, RECURRING_BILLING_ACTOR } from './contracts.types.js';
import { InMemoryContractsRepository } from './in-memory-contracts.repository.js';

import type { PartyReach } from '../parties/party-reach.js';
import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { ContractAdjustment, ContractEnd } from '../../../shared/src/recurrence.js';
import type { AuditEvent } from '../audit-trail/index.js';
import type { CatalogItem, CatalogRepository, CatalogVariant } from '../catalog/catalog.types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PartiesRepository, Party } from '../parties/parties.types.js';
import type { PricingRepository } from '../pricing/pricing.repository.js';
import type { SaleFiscalBlock } from '../sales/sale-price.port.js';
import type { ContractCharge, ContractChargePort } from './contract-charges.js';
import type { ContractQuery, ContractsRepository, ContractsScope } from './contracts.repository.js';
import type {
  AdjustmentIndex,
  ContractBilling,
  ContractBillingSettings,
  ContractDiscount,
  ContractErrorCode,
  ContractItemInput,
  ContractPatch,
  ContractPaymentMethod,
  ContractStatus,
  RecurringContract,
  RecurringContractSummary,
} from './contracts.types.js';
import type { InMemoryContractsTransaction } from './in-memory-contracts.repository.js';

/**
 * F2-D3: serviço dos contratos recorrentes — criar (rascunho, idempotente), alterar, ativar,
 * suspender, retomar, encerrar e prever as próximas cobranças. Não conhece HTTP: a rota monta o
 * `ContractsContext` (escopo da sessão, quem age, a trilha e a checagem de dono do perfil).
 *
 * Regras de valor: o contrato guarda itens e desconto; o valor da cobrança é o total da C2
 * (`computeTotals`, ao centavo, sem float). A cobrança gerada (D4) grava o valor da sua competência
 * em `sales_contract_billings`; por isso mudar itens/desconto de um contrato ativo só vale da
 * próxima competência ainda não gerada (o evento `contract.update` diz qual) e nunca toca em
 * competência já gerada.
 *
 * Transições pela tabela `CONTRACT_TRANSITIONS` (no banco, gatilho trg_sales_contracts_guard). A
 * leitura de outros domínios (pessoa, item, vendedor, índice) acontece ANTES de abrir a transação;
 * dentro dela só o que grava, e a situação é reconferida com a linha travada (quem mudou no meio
 * recebe 409 e nada fica gravado).
 */

/* ------------------------------------------------------------------------------------------------
 * Erros da API
 * ---------------------------------------------------------------------------------------------- */

export type ContractApiErrorCode =
  | ContractErrorCode
  | 'CONTRACT_PARTY_NOT_CUSTOMER'
  | 'CONTRACT_ITEM_INACTIVE'
  | 'CONTRACT_ITEMS_REQUIRED'
  | 'CONTRACT_DAY_REQUIRED'
  | 'CONTRACT_AMOUNT_INVALID'
  | 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED'
  | 'CONTRACT_DUE_DATE_INVALID'
  | 'CONTRACT_CHARGE_NOT_WAITING'
  | 'CONTRACT_HAND_CHARGE_UNAVAILABLE'
  | 'CONTRACT_END_INVALID'
  | 'CONTRACT_END_BEFORE_START'
  | 'CONTRACT_END_BEFORE_BILLED'
  | 'CONTRACT_END_REACHED'
  | 'CONTRACT_FIELD_LOCKED'
  | 'CONTRACT_ENDED'
  | 'CONTRACT_CHANGED'
  | 'CONTRACT_VERSION_REQUIRED'
  | 'CONTRACT_PATCH_EMPTY'
  | 'CONTRACT_TOTAL_CHANGED'
  | 'CONTRACT_TAX_UNKNOWN'
  | 'SEQUENCE_CANNOT_GO_BACK'
  | 'SEQUENCE_INVALID_VALUE'
  | 'SEQUENCE_INVALID_KIND'
  | 'SEQUENCE_SCOPE_REQUIRED';

/** `{ code, message }` (+ `details`) com status HTTP; o tratador de erros da API devolve como veio. */
export class ContractApiError extends Error {
  readonly expose = true;

  constructor(
    readonly statusCode: number,
    readonly code: ContractApiErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ContractApiError';
  }
}

const CONTRACT_ERROR_STATUS: Partial<Record<ContractErrorCode, number>> = {
  CONTRACT_NOT_FOUND: 404,
  CONTRACT_ID_DUPLICATE: 409,
  CONTRACT_NUMBER_DUPLICATE: 409,
  CONTRACT_TRANSITION_INVALID: 409,
  CONTRACT_BILLING_NOT_FOUND: 404,
  CONTRACT_ADJUSTMENT_NOT_FOUND: 404,
  SALE_LOCKED_BY_FISCAL_DOCUMENT: 409,
};

const MESSAGES = {
  CONTRACT_PARTY_NOT_CUSTOMER: 'Esta pessoa não é um cliente ativo. Marque o papel de cliente no cadastro (ou reative) e tente de novo.',
  CONTRACT_ITEMS_REQUIRED: 'Para ativar, o contrato precisa de ao menos um item. Inclua os itens cobrados e ative de novo.',
  CONTRACT_DAY_REQUIRED: 'Informe o dia de vencimento (1 a 31) da cobrança e tente de novo.',
  CONTRACT_AMOUNT_INVALID: 'Valor do contrato inválido: confira quantidades, preços e descontos (o total da cobrança precisa ser maior que zero e nenhuma linha pode ficar negativa).',
  CONTRACT_DISCOUNT_APPROVAL_REQUIRED: 'O desconto passa do limite que você pode dar. Peça a quem aprova descontos.',
  CONTRACT_END_INVALID: 'Com esse início, vencimento e fim, o contrato não teria nenhuma cobrança. Ajuste a data de início ou o fim.',
  CONTRACT_END_BEFORE_START: 'A data de encerramento não pode ser antes do início do contrato. Escolha uma data a partir do início.',
  CONTRACT_END_BEFORE_BILLED: 'Já existe cobrança gerada com vencimento depois dessa data. Cancele a venda dessa cobrança ou escolha uma data a partir do último vencimento gerado.',
  CONTRACT_END_REACHED: 'O fim deste contrato já passou: não há próxima cobrança para retomar. Encerre o contrato ou ajuste o fim enquanto estiver em rascunho.',
  CONTRACT_FIELD_LOCKED: 'Depois de ativado, pessoa, frequência, dia de vencimento, início e fim do contrato não mudam (o fim muda por "Encerrar"). Para outro calendário, encerre e crie um contrato novo.',
  CONTRACT_ENDED: 'Contrato encerrado não muda. Crie um contrato novo se precisar voltar a cobrar.',
  CONTRACT_VERSION_REQUIRED: 'Para mudar itens, preço, desconto ou o percentual do reajuste, envie a versão que você leu (os campos listados em details.fields; ela vem em "version" ao abrir o contrato e os reajustes). '
    + 'Sem ela, a mudança poderia apagar um reajuste já aplicado. Abra o contrato de novo e refaça a mudança.',
  CONTRACT_PATCH_EMPTY: 'Nada para alterar: envie ao menos um campo.',
  CONTRACT_TAX_UNKNOWN: 'Não dá para calcular agora o que soma por fora do preço. Deixe o contrato com o imposto já no preço e tente de novo pela tela de Contratos.',
} as const;

function apiError(statusCode: number, code: keyof typeof MESSAGES, details: Record<string, unknown> = {}): ContractApiError {
  return new ContractApiError(statusCode, code, MESSAGES[code], details);
}

/** FIX-REV-D: valor, desconto e percentual só mudam com a versão lida (400 com os campos que faltam). */
export function requireVersions(versions: Record<string, string | undefined>): void {
  const fields = Object.keys(versions).filter((key) => versions[key] === undefined);
  if (fields.length > 0) throw apiError(400, 'CONTRACT_VERSION_REQUIRED', { fields });
}

const STATUS_LABELS: Record<ContractStatus, string> = { rascunho: 'em rascunho', ativo: 'ativo', suspenso: 'suspenso', encerrado: 'encerrado' };

/**
 * FIX-REV-D: 409 de quem salva sobre um contrato que já andou: quem mexeu, como ele está agora e o que fazer. `current` vai em
 * `details` para a tela pôr o valor atual ao lado do que a pessoa digitou. Só chamar depois de `authorize`.
 */
export function contractChanged(current: RecurringContract, actorId: string): ContractApiError {
  const amountCents = contractAmountCents(current);
  const { changedBy, who } = whoChanged(current.updatedBy, actorId, { robot: { actor: RECURRING_BILLING_ACTOR, code: 'cobranca_automatica', name: 'a cobrança automática' } });
  const next = current.nextBillingDate ? ` e a próxima cobrança é em ${current.nextBillingDate.split('-').reverse().join('/')}` : '';
  return new ContractApiError(409, 'CONTRACT_CHANGED',
    `Este contrato mudou depois que você abriu a tela (${who}). Agora ele está ${STATUS_LABELS[current.status]}, cada cobrança vale ${formatBRL(amountCents)}${next}. `
      + NOTHING_SAVED,
    { changedBy, current: { version: current.version, status: current.status, amountCents, nextBillingDate: current.nextBillingDate ?? null } });
}

export function contractNotFound(): ContractApiError {
  return new ContractApiError(404, 'CONTRACT_NOT_FOUND', new ContractError('CONTRACT_NOT_FOUND').message);
}

export function discountApprovalRequired(maxDiscountBp: number): ContractApiError {
  return apiError(403, 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED', { maxDiscountBp });
}

function invalidTransition(): ContractApiError {
  return new ContractApiError(409, 'CONTRACT_TRANSITION_INVALID', new ContractError('CONTRACT_TRANSITION_INVALID').message);
}

/** Erros dos domínios (contrato, calendário, totais, numeração) → `{ code, message }` da API. */
export function translateContractError(error: unknown): unknown {
  if (error instanceof ContractApiError) return error;
  if (error instanceof ContractError) return new ContractApiError(CONTRACT_ERROR_STATUS[error.code] ?? 422, error.code, error.message);
  if (error instanceof RecurrenceError) return new ContractApiError(422, 'CONTRACT_INVALID', new ContractError('CONTRACT_INVALID').message);
  if (error instanceof SalesError || error instanceof MoneyError) return apiError(422, 'CONTRACT_AMOUNT_INVALID');
  if (error instanceof DocumentSequenceError) {
    return new ContractApiError(error.code === 'SEQUENCE_CANNOT_GO_BACK' ? 409 : 422, error.code, error.message);
  }
  return error;
}

/* ------------------------------------------------------------------------------------------------
 * Unidade de trabalho e leituras de outros domínios
 * ---------------------------------------------------------------------------------------------- */

export interface ContractsStore<Tx = unknown> {
  readonly repository: ContractsRepository<Tx>;
  /** Transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, número e trilha junto. */
  transaction<T>(scope: ContractsScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Próximo número de contrato, sem buraco, na transação do contrato (A3, tipo "contrato"). */
  nextNumber(tx: Tx, scope: ContractsScope): Promise<number>;
  /** A transação do Postgres para a trilha gravar junto; na memória, nenhuma. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** FUSO-3: fuso da empresa. Sem ela (memória), o padrão do produto. */
  businessTimeZone?(scope: ContractsScope): Promise<string>;
  /** Maior desconto sem aprovação (o mesmo limite das vendas da empresa), em pontos-base. */
  maxDiscountBp(scope: ContractsScope): Promise<number>;
}

/** FUSO-3: o fuso que decide o "hoje" dos contratos da empresa. */
export async function contractsTimeZoneOf(store: Pick<ContractsStore<never>, 'businessTimeZone'>, scope: ContractsScope): Promise<string> {
  return store.businessTimeZone ? store.businessTimeZone(scope) : DEFAULT_BUSINESS_TIME_ZONE;
}

export function postgresContractsStore(database: DatabaseService, repository: ContractsRepository<DatabaseTransaction> = new DrizzleContractsRepository(database)): ContractsStore<DatabaseTransaction> {
  const sequences = new DocumentSequenceService(new DrizzleDocumentSequenceRepository());
  const sales = new DrizzleSalesRepository(database);
  return {
    repository,
    transaction: (scope, work) => database.withTenantScope(scope, work),
    nextNumber: (tx, scope) => sequences.next(tx, scope, 'contrato'),
    auditTransaction: (tx) => tx,
    businessTimeZone: (scope) => database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)),
    maxDiscountBp: async (scope) => (await sales.getSettings(scope)).maxDiscountBp,
  };
}

export type InMemoryContractsStore = ContractsStore<InMemoryContractsTransaction> & { readonly repository: InMemoryContractsRepository };

/** App de teste e desenvolvimento sem banco: transações em série; a que falha desfaz contrato e número. */
export function inMemoryContractsStore(repository = new InMemoryContractsRepository(), maxDiscountBp = DEFAULT_SALES_SETTINGS.maxDiscountBp): InMemoryContractsStore {
  const counters = new Map<string, number>();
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
    nextNumber: async (_tx, scope) => {
      const key = JSON.stringify([scope.tenantId, scope.companyId]);
      const issued = counters.get(key) ?? 1;
      counters.set(key, issued + 1);
      return issued;
    },
    auditTransaction: () => undefined,
    maxDiscountBp: async () => maxDiscountBp,
  };
}

/** Pessoa, item do catálogo e vendedor que o contrato confere. */
export interface ContractLookups {
  parties: Pick<PartiesRepository<unknown>, 'get'>;
  catalog: Pick<CatalogRepository<unknown>, 'get'>;
  pricing: Pick<PricingRepository<unknown>, 'getSalesperson' | 'getPriceList'>;
}

export function postgresContractLookups(database: DatabaseService): ContractLookups {
  return {
    parties: new DrizzlePartiesRepository(database),
    catalog: new DrizzleCatalogRepository(database),
    pricing: new DrizzlePricingRepository(database) as unknown as ContractLookups['pricing'],
  };
}

/** Acumulado de 12 meses do índice para a PRÉVIA (projeção; quem aplica de verdade é a D4). */
export type IndexAccumulation = { percent: string; months: string[] };

export interface ContractIndexProjection {
  /** O acumulado dos últimos 12 meses CONHECIDOS que terminam antes de `before` (AAAA-MM), ou null. */
  latestAccumulated12m(scope: ContractsScope, index: AdjustmentIndex, before: string): Promise<IndexAccumulation | null>;
}

/** Janela de busca da projeção: o índice costuma sair 1 a 2 meses depois; 24 meses cobre atraso longo. */
const PROJECTION_WINDOW = 24;

/**
 * Projeção pelo cache `index_rates` (D2), só leitura como dz23_app (`TenantIndexRatesReader`): a
 * API NUNCA chama o Banco Central nem grava o cache (isso é do agendador, D4). Sem 12 meses
 * seguidos conhecidos na janela → null ("sem índice ainda"), nunca zero.
 */
export function postgresIndexProjection(database: DatabaseService): ContractIndexProjection {
  return {
    async latestAccumulated12m(scope, index, before) {
      const window = lastMonths(before, PROJECTION_WINDOW + 1).slice(0, PROJECTION_WINDOW);
      const rows = await new TenantIndexRatesReader(database, scope.tenantId).find(index, window);
      return latestFullYear(window, new Map(rows.map((row) => [row.month, row.percent])));
    },
  };
}

/** Os 12 meses seguidos mais recentes com valor (meses em ordem crescente). */
export function latestFullYear(window: readonly string[], values: ReadonlyMap<string, string>): IndexAccumulation | null {
  for (let end = window.length - 1; end >= 11; end -= 1) {
    const months = window.slice(end - 11, end + 1);
    if (months.every((month) => values.has(month))) {
      return { percent: accumulatePercents(months.map((month) => values.get(month)!)), months: [...months] };
    }
  }
  return null;
}

/* ------------------------------------------------------------------------------------------------
 * Entrada (já passou pelo zod da rota)
 * ---------------------------------------------------------------------------------------------- */

export interface ContractItemCommand {
  itemId: string;
  variantId?: string;
  /** Padrão: nome do item (+ atributos da variação). */
  description?: string;
  quantity: string;
  /** Padrão: preço de venda da variação ou do item no catálogo. */
  unitPriceCents?: number;
  discountCents?: number;
}

export interface ContractBillingCommand {
  frequency: ContractBillingSettings['frequency'];
  dayOfMonth?: number;
  startDate: string;
  end?: ContractEnd;
  paymentMethod?: ContractPaymentMethod;
  generateDaysBefore?: number;
}

export interface ContractCreateCommand {
  idempotencyKey: string;
  partyId: string;
  salespersonId?: string;
  items: ContractItemCommand[];
  discount?: ContractDiscount;
  billing: ContractBillingCommand;
  adjustment?: ContractAdjustment;
  /** R27: `sem` = CBS, IBS e o que mais for por fora somam na cobrança. Sem ele, o modo da empresa. */
  priceTaxMode?: PriceTaxMode;
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
  notes?: string;
  terms?: unknown;
}

type Clearable = 'salespersonId' | 'financeCategoryId' | 'costCenterId' | 'bankAccountId' | 'notes' | 'terms';

/** FIX-REV-D: a versão do contrato que quem pede leu; se ele andou desde então, 409. */
export interface ContractVersion { version?: string }

/** R27: o total por cobrança que a pessoa conferiu, quando soma imposto por fora. */
export interface ContractExpectedTotal { expectedTotalCents?: number }

/** Alteração: campo ausente mantém; `null` limpa (opcionais); `adjustment: null` = sem reajuste. `version` não é campo do contrato. */
export type ContractPatchCommand = ContractVersion & ContractExpectedTotal &
  Partial<Pick<ContractCreateCommand, 'partyId' | 'items' | 'discount' | 'priceTaxMode'>>
  & { billing?: Partial<Omit<ContractBillingCommand, 'dayOfMonth'>> & { dayOfMonth?: number | null } }
  & { adjustment?: ContractAdjustment }
  & { [K in Clearable]?: ContractCreateCommand[K] | null };

export type ContractRecordAction = 'view' | 'create' | 'edit';
export type ContractAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export interface ContractsContext {
  scope: ContractsScope;
  actorId: string;
  audit: ContractAuditWriter;
  /** Perfil sobre o dono do contrato ("só os seus"); lança (403/404) quando não pode. */
  authorize: (ownerId: string, action: ContractRecordAction) => void;
  /** Pode aprovar desconto acima do limite da empresa (`sales.approve`). Sem dizer: não pode. */
  canApproveDiscount?: boolean;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach;
}

export type ContractWithAmount = RecurringContract & { amountCents: number };

export type ContractPreviewEntry = {
  dueDate: string;
  competence: string;
  amountCents: number;
  /** true quando o valor depende de reajuste ainda não decidido (projeção). */
  projected: boolean;
  adjustment?: Record<string, unknown>;
};

/** R27: a próxima cobrança com o que soma por fora; `taxesOnTopCents` e `totalCents` nulos = ainda não dá para calcular. */
export type ContractNextCharge = ContractCharge
  | { competence: string; agreedCents: number; taxesOnTopCents: null; totalCents: null; fiscalBlock: Pick<SaleFiscalBlock, 'reasons'> };

export type ContractDetail = ContractWithAmount & { billings: ContractBilling[]; next: ContractPreviewEntry | null;
  /** Só quando a cobrança não é o preço combinado ou a nota não vai sair. */
  nextCharge?: ContractNextCharge };

export type ContractsServiceOptions<Tx> = {
  store: ContractsStore<Tx>;
  lookups: ContractLookups;
  indexProjection: ContractIndexProjection;
  /** R27: quanto o cliente paga por cobrança. Sem ela, o contrato não passa a "mais impostos". */
  charges?: ContractChargePort;
  /** Dia fixo (AAAA-MM-DD), para teste. Sem ele: o dia de agora no fuso da EMPRESA (`store.businessTimeZone`). */
  today?: () => string;
  /** Instante dos carimbos activatedAt/suspendedAt. */
  now?: () => Date;
};

/** Teto da prévia (5 anos de cobrança mensal). */
export const MAX_PREVIEW_COUNT = 60;

/**
 * Id do contrato criado com `idempotencyKey`: derivado de inquilino + empresa + quem age + chave.
 * A chave primária do banco garante "um contrato por chave" mesmo sob concorrência.
 */
export function idempotentContractId(scope: ContractsScope, actorId: string, idempotencyKey: string): string {
  const hex = createHash('sha256')
    .update(`f2-d3:contract\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${actorId}\u0000${idempotencyKey}`)
    .digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Valor de uma cobrança pelos totais da C2 (sem itens: zero). */
export function contractAmountCents(contract: Pick<RecurringContract, 'items' | 'discount'>): number {
  if (contract.items.length === 0) return 0;
  return computeTotals({
    items: contract.items.map((item) => ({ itemId: item.itemId, quantity: item.quantity, unitPriceCents: item.unitPriceCents, discountCents: item.discountCents })),
    discount: contract.discount,
  }).totals.totalCents;
}

/** Pontos-base → percentual decimal ("525" → "5.25"). */
function bpToPercent(bp: number): string {
  return `${Math.trunc(bp / 100)}.${String(bp % 100).padStart(2, '0')}`;
}

const LOCKED_BILLING_FIELDS = ['frequency', 'dayOfMonth', 'startDate', 'end'] as const;

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class ContractsService<Tx = unknown> {
  private readonly store: ContractsStore<Tx>;
  private readonly lookups: ContractLookups;
  private readonly indexProjection: ContractIndexProjection;
  private readonly charges: ContractChargePort | undefined;
  private readonly fixedToday: (() => string) | undefined;
  private readonly now: () => Date;

  constructor(options: ContractsServiceOptions<Tx>) {
    this.store = options.store;
    this.lookups = options.lookups;
    this.indexProjection = options.indexProjection;
    this.charges = options.charges;
    this.fixedToday = options.today;
    this.now = options.now ?? (() => new Date());
  }

  /** FUSO-3: hoje no relógio da empresa do contrato. */
  private async today(scope: ContractsScope): Promise<string> {
    return this.fixedToday ? this.fixedToday() : businessToday(this.now(), await contractsTimeZoneOf(this.store, scope));
  }

  get(scope: ContractsScope, id: string): Promise<RecurringContract | null> {
    return this.store.repository.get(scope, id);
  }

  list(scope: ContractsScope, query: ContractQuery): Promise<RecurringContractSummary[]> {
    return this.store.repository.list(scope, query);
  }

  withAmount(contract: RecurringContract): ContractWithAmount {
    return { ...contract, amountCents: contractAmountCents(contract) };
  }

  /** Contrato com o valor, as cobranças geradas e a próxima (só contrato ativo tem próxima). */
  async detail(scope: ContractsScope, contract: RecurringContract): Promise<ContractDetail> {
    try {
      const billings = await this.store.repository.listBillings(scope, contract.id);
      const next = contract.status === 'ativo' ? (await this.previewOf(scope, contract, 1))[0] ?? null : null;
      const nextCharge = next && contract.status === 'ativo' ? await this.nextChargeOf(scope, contract, next) : undefined;
      return { ...this.withAmount(contract), billings, next, ...(nextCharge ? { nextCharge } : {}) };
    } catch (error) {
      throw translateContractError(error);
    }
  }

  async create(context: ContractsContext, command: ContractCreateCommand): Promise<ContractWithAmount> {
    const { scope, actorId } = context;
    const id = idempotentContractId(scope, actorId, command.idempotencyKey);
    const replay = await this.store.repository.get(scope, id);
    if (replay) return this.visibleReplay(context, replay);
    try {
      const party = await this.customer(scope, command.partyId, context.reachesParty);
      const salesperson = command.salespersonId === undefined ? null : await this.salesperson(scope, command.salespersonId);
      const items = await this.lines(scope, command.items);
      const ownerId = salesperson?.userId ?? actorId;
      context.authorize(ownerId, 'create');
      const discount = command.discount ?? { type: 'valor' as const, value: 0 };
      const { items: priced, ...approvedDiscountBy } = await this.discountApproval(context, party, { items, discount });
      const priceTaxMode = command.priceTaxMode ?? await this.charges?.defaultPriceTaxMode(scope);
      return await this.store.transaction(scope, async (tx) => {
        const number = await this.store.nextNumber(tx, scope);
        const created = await this.store.repository.create(tx, scope, withoutUndefined({
          id,
          number,
          partyId: command.partyId.toLowerCase(),
          salespersonId: salesperson?.id,
          status: 'rascunho' as const,
          items: priced,
          discount,
          billing: billingFrom(command.billing),
          adjustment: command.adjustment ?? null,
          priceTaxMode,
          financeCategoryId: command.financeCategoryId,
          costCenterId: command.costCenterId,
          bankAccountId: command.bankAccountId,
          notes: command.notes,
          terms: command.terms,
          ownerId,
        }), actorId);
        const result = this.withAmount(created);
        await context.audit({
          action: 'contract.create',
          resource: 'sales_contracts',
          recordId: created.id,
          summary: `Contrato nº ${created.number} criado (rascunho)`,
          after: { ...snapshot(result), ...approvedDiscountBy },
          scope,
        }, this.store.auditTransaction(tx));
        return result;
      });
    } catch (error) {
      if (error instanceof ContractError && error.code === 'CONTRACT_ID_DUPLICATE') {
        const winner = await this.store.repository.get(scope, id);
        if (winner) return this.visibleReplay(context, winner);
      }
      throw translateContractError(error);
    }
  }

  async update(context: ContractsContext, id: string, command: ContractPatchCommand): Promise<ContractWithAmount> {
    const fields = Object.keys(command).filter((key) => key !== 'version' && key !== 'expectedTotalCents' && (command as Record<string, unknown>)[key] !== undefined);
    if (fields.length === 0) throw apiError(400, 'CONTRACT_PATCH_EMPTY');
    const { scope, actorId } = context;
    try {
      const seen = await this.requireContract(scope, id);
      context.authorize(seen.ownerId, 'edit');
      const modeChanged = command.priceTaxMode !== undefined && command.priceTaxMode !== (seen.priceTaxMode ?? DEFAULT_PRICE_TAX_MODE);
      const valueChanged = command.items !== undefined || command.discount !== undefined || modeChanged;
      if (valueChanged) requireVersions({ version: command.version });
      assertVersion(seen, command.version, actorId);
      assertEditable(seen, command);
      const patch = await this.preparePatch(context, seen, command);
      // Outro cliente, outra tabela de preço: as linhas entram de novo, medidas pela tabela dele.
      const newParty = patch.partyId !== undefined && patch.partyId !== seen.partyId;
      const { items: priced, ...approvedDiscountBy } = patch.items === undefined && patch.discount === undefined && !newParty ? { items: undefined, approvedDiscountBy: undefined } : await this.discountApproval(context,
        await this.lookups.parties.get(scope, patch.partyId ?? seen.partyId), { items: patch.items ?? seen.items, discount: patch.discount ?? seen.discount }, newParty ? undefined : seen);
      if (priced && (patch.items !== undefined || newParty || approvedDiscountBy.approvedDiscountBy !== undefined)) patch.items = priced;
      // O rascunho é conferido na ativação.
      if (seen.status !== 'rascunho' && valueChanged) await this.confirmCharge(scope, seen, contractWith(seen, patch), command.expectedTotalCents, modeChanged);
      return await this.store.transaction(scope, async (tx) => {
        const { before, after } = await this.store.repository.update(tx, scope, seen.id, patch, actorId);
        // FIX-F6-RISCO e FIX-REV-C: a edição foi montada sobre o contrato lido fora da trava. Se ele andou desde então (reajuste ou
        // cobrança do robô, outra pessoa), gravar apagaria a outra mudança, inclusive o preço já reajustado. Vale para todo campo.
        // A versão pedida já foi conferida contra `seen`; aqui `seen` é conferido contra a linha travada.
        context.authorize(before.ownerId, 'edit');
        assertVersion(before, seen.version, actorId);
        assertEditable(before, command);
        const previous = this.withAmount(before);
        const result = this.withAmount(after);
        const effective = before.status !== 'rascunho' && valueChanged && after.nextBillingDate
          ? { effectiveFromCompetence: competenceOf(after.nextBillingDate) }
          : {};
        await context.audit({
          action: 'contract.update',
          resource: 'sales_contracts',
          recordId: id,
          summary: effective.effectiveFromCompetence
            ? `Contrato nº ${after.number} alterado (valor vale a partir de ${effective.effectiveFromCompetence})`
            : `Contrato nº ${after.number} alterado`,
          before: snapshot(previous),
          after: { ...snapshot(result), ...effective, ...approvedDiscountBy },
          scope,
        }, this.store.auditTransaction(tx));
        return result;
      });
    } catch (error) {
      throw translateContractError(error);
    }
  }

  async activate(context: ContractsContext, id: string, input: ContractVersion & ContractExpectedTotal = {}): Promise<ContractWithAmount> {
    const { scope } = context;
    try {
      const seen = await this.requireContract(scope, id);
      context.authorize(seen.ownerId, 'edit');
      assertVersion(seen, input.version, context.actorId);
      if (seen.status !== 'rascunho') throw invalidTransition();
      if (seen.items.length === 0) throw apiError(422, 'CONTRACT_ITEMS_REQUIRED');
      const dayOfMonth = seen.billing.dayOfMonth;
      if (dayOfMonth === undefined) throw apiError(422, 'CONTRACT_DAY_REQUIRED');
      await this.customer(scope, seen.partyId);
      await this.lines(scope, seen.items.map((item) => withoutUndefined({ ...item })));
      if (seen.salespersonId !== undefined) await this.salesperson(scope, seen.salespersonId);
      if (contractAmountCents(seen) <= 0) throw apiError(422, 'CONTRACT_AMOUNT_INVALID');
      const [first] = billingDates({ ...seen.billing, dayOfMonth, alreadyGenerated: 0 }, seen.billing.startDate, 1);
      if (!first) throw apiError(422, 'CONTRACT_END_INVALID');
      await this.confirmCharge(scope, null, { ...seen, nextBillingDate: first }, input.expectedTotalCents, false);
      return await this.transition(context, seen, 'ativo', 'contract.activate', 'ativado', {
        status: 'ativo', activatedAt: this.now().toISOString(), nextBillingDate: first,
      });
    } catch (error) {
      throw translateContractError(error);
    }
  }

  async suspend(context: ContractsContext, id: string, input: ContractVersion = {}): Promise<ContractWithAmount> {
    const { scope } = context;
    try {
      const seen = await this.requireContract(scope, id);
      context.authorize(seen.ownerId, 'edit');
      assertVersion(seen, input.version, context.actorId);
      if (seen.status !== 'ativo') throw invalidTransition();
      return await this.transition(context, seen, 'suspenso', 'contract.suspend', 'suspenso', {
        status: 'suspenso', suspendedAt: this.now().toISOString(),
      });
    } catch (error) {
      throw translateContractError(error);
    }
  }

  /** Retoma sem cobrar o período suspenso: a próxima cobrança é a primeira a partir de hoje. */
  async resume(context: ContractsContext, id: string, input: ContractVersion = {}): Promise<ContractWithAmount> {
    const { scope } = context;
    try {
      const seen = await this.requireContract(scope, id);
      context.authorize(seen.ownerId, 'edit');
      assertVersion(seen, input.version, context.actorId);
      if (seen.status !== 'suspenso') throw invalidTransition();
      const today = await this.today(scope);
      const pending = seen.nextBillingDate ?? seen.billing.startDate;
      const from = pending > today ? pending : today;
      const [next] = billingDates({ ...seen.billing, dayOfMonth: seen.billing.dayOfMonth!, alreadyGenerated: seen.billingsGenerated }, from, 1);
      if (!next) throw apiError(422, 'CONTRACT_END_REACHED');
      return await this.transition(context, seen, 'ativo', 'contract.resume', 'retomado', {
        status: 'ativo', suspendedAt: null, nextBillingDate: next,
      });
    } catch (error) {
      throw translateContractError(error);
    }
  }

  /**
   * Encerra na data. Data até hoje: encerrado já. Data futura: o fim vira "até a data" (se encurtar
   * o contrato) e as cobranças seguem até lá; sem cobrança restante, encerra já com essa data.
   */
  async end(context: ContractsContext, id: string, input: ContractVersion & { date: string }): Promise<ContractWithAmount> {
    const { scope } = context;
    try {
      const seen = await this.requireContract(scope, id);
      context.authorize(seen.ownerId, 'edit');
      assertVersion(seen, input.version, context.actorId);
      if (seen.status !== 'ativo' && seen.status !== 'suspenso') throw invalidTransition();
      const date = input.date;
      competenceOf(date); // data inexistente → 422
      if (date < seen.billing.startDate) throw apiError(422, 'CONTRACT_END_BEFORE_START');
      const billings = await this.store.repository.listBillings(scope, seen.id);
      // R-R27-B6-06: a cobrança que esperou vence depois do mês dela; aqui vale o dia do contrato na competência.
      const lastBilled = billings.filter((billing) => billing.status === 'gerada').map((billing) => cycleDateOf(seen, billing)).filter((day) => day > date).sort().pop();
      if (lastBilled) throw apiError(422, 'CONTRACT_END_BEFORE_BILLED', { lastDueDate: lastBilled });

      const endNow: ContractPatch = { status: 'encerrado', endedOn: date, nextBillingDate: null };
      if (date <= await this.today(scope)) return await this.transition(context, seen, 'encerrado', 'contract.end', 'encerrado', endNow);

      const end = shortenedEnd(seen, date);
      const dayOfMonth = seen.billing.dayOfMonth!;
      const pending = seen.nextBillingDate ?? seen.billing.startDate;
      const [next] = billingDates({ ...seen.billing, end, dayOfMonth, alreadyGenerated: seen.billingsGenerated }, pending, 1);
      if (!next) return await this.transition(context, seen, 'encerrado', 'contract.end', 'encerrado', endNow);
      return await this.transition(context, seen, seen.status, 'contract.end', `com fim marcado para ${date}`, {
        billing: { ...seen.billing, end }, nextBillingDate: next,
      });
    } catch (error) {
      throw translateContractError(error);
    }
  }

  /**
   * R27: a pessoa confere o total por cobrança antes de gravar quando ele é diferente do combinado (imposto por fora ou ajuste de centavo) ou ao
   * trocar o modo do preço. O total é o da próxima competência em que os impostos novos valem; se o contrato acaba antes, o da próxima.
   * `previous` nulo = ativação: aí a nota que não vai sair também para, mesmo com o total igual. Com o imposto dentro do preço, o que falta para calcular não segura o contrato: a cobrança avisa na hora dela.
   */
  private async confirmCharge(scope: ContractsScope, previous: RecurringContract | null, contract: RecurringContract, expected: number | undefined, modeChanged: boolean): Promise<void> {
    const included = contract.priceTaxMode !== 'sem' && !modeChanged;
    if (contract.items.length === 0 || (included && !this.charges)) return;
    if (!this.charges) throw apiError(422, 'CONTRACT_TAX_UNKNOWN');
    const cycle = chargedCycleOf(contract);
    if (!cycle) return;
    const charge = await (included ? this.chargeOrNull(scope, contract, cycle, previous === null) : this.charges.charge(scope, contract, cycle));
    if (charge === null || expected === charge.totalCents) return;
    const known = previous && modeChanged && previous.priceTaxMode === 'sem' ? null : charge.agreedCents;
    if (expected === undefined && charge.totalCents === known && (previous || !charge.fiscalBlock)) return;
    throw totalChanged(charge, contract.priceTaxMode === 'sem');
  }

  /** `activating`: contrato para órgão público não começa a valer, porque nenhuma cobrança dele sairia de 2027 em diante. */
  private async chargeOrNull(scope: ContractsScope, contract: RecurringContract, cycle: { competence: string; dueDate: string }, activating: boolean): Promise<ContractCharge | null> {
    try {
      return await this.charges!.charge(scope, contract, cycle);
    } catch (error) {
      const { code, statusCode } = error as { code?: string; statusCode?: number };
      if (typeof statusCode === 'number' && statusCode < 500 && !(activating && isPublicBuyerCode(code))) return null;
      throw error;
    }
  }

  /** A próxima cobrança com os impostos, quando ela difere do combinado ou a nota não vai sair. Falta de dado fiscal não derruba o contrato aberto. */
  private async nextChargeOf(scope: ContractsScope, contract: RecurringContract, next: ContractPreviewEntry): Promise<ContractNextCharge | undefined> {
    if (!this.charges || contract.items.length === 0) return undefined;
    try {
      const charge = await this.charges.charge(scope, contract, next);
      return charge.taxesOnTopCents !== 0 || charge.fiscalBlock ? charge : undefined;
    } catch (error) {
      const { code, details, statusCode } = error as { code?: string; details?: { reasons?: SaleFiscalBlock['reasons'] }; statusCode?: number };
      if (code !== 'SALES_TAX_UNKNOWN' && code !== 'FISCAL_RULES_OUTDATED' && !isPublicBuyerCode(code)) {
        // Item inativo, vendedor fora e afins: a cobrança avisa quando chegar a hora; a tela continua abrindo.
        if (typeof statusCode === 'number' && statusCode < 500) return undefined;
        throw error;
      }
      return { competence: next.competence, agreedCents: contractAmountCents(contract), taxesOnTopCents: null, totalCents: null, fiscalBlock: { reasons: details?.reasons ?? [] } };
    }
  }

  /** Próximas `count` cobranças: data, competência, valor e reajuste (aplicado/proposto ou projetado). */
  async preview(scope: ContractsScope, contract: RecurringContract, count: number): Promise<ContractPreviewEntry[]> {
    try {
      return await this.previewOf(scope, contract, count);
    } catch (error) {
      throw translateContractError(error);
    }
  }

  /** A prévia e, quando há imposto por fora, ajuste de centavo ou aviso da nota, quanto a primeira cobrança custa ao cliente. */
  async previewWithCharge(scope: ContractsScope, contract: RecurringContract, count: number): Promise<{ items: ContractPreviewEntry[]; nextCharge?: ContractNextCharge }> {
    const items = await this.preview(scope, contract, count);
    const nextCharge = items[0] ? await this.nextChargeOf(scope, contract, items[0]) : undefined;
    return { items, ...(nextCharge ? { nextCharge } : {}) };
  }

  private async previewOf(scope: ContractsScope, contract: RecurringContract, count: number): Promise<ContractPreviewEntry[]> {
    const dayOfMonth = contract.billing.dayOfMonth;
    if (dayOfMonth === undefined) throw apiError(422, 'CONTRACT_DAY_REQUIRED');
    if (contract.status === 'encerrado') return [];
    const today = await this.today(scope);
    let from: string;
    let alreadyGenerated: number;
    if (contract.status === 'rascunho') {
      from = contract.billing.startDate;
      alreadyGenerated = 0;
    } else {
      if (!contract.nextBillingDate) return [];
      from = contract.status === 'suspenso' && contract.nextBillingDate < today ? today : contract.nextBillingDate;
      alreadyGenerated = contract.billingsGenerated;
    }
    const dates = billingDates({ ...contract.billing, dayOfMonth, alreadyGenerated }, from, count);
    const decided = new Map((await this.store.repository.listAdjustments(scope, contract.id)).map((record) => [record.competence, record]));
    const projections = new Map<AdjustmentIndex, Promise<IndexAccumulation | null>>();
    const project = (index: AdjustmentIndex) => {
      if (!projections.has(index)) projections.set(index, this.indexProjection.latestAccumulated12m(scope, index, competenceOf(today)));
      return projections.get(index)!;
    };

    let amount = contractAmountCents(contract);
    const entries: ContractPreviewEntry[] = [];
    for (const dueDate of dates) {
      const competence = competenceOf(dueDate);
      const entry: ContractPreviewEntry = { dueDate, competence, amountCents: amount, projected: false };
      const adjustment = contract.adjustment;
      if (adjustment && adjustmentDue(contract, competence)) {
        const record = decided.get(competence);
        if (record && (record.status === 'aplicado' || record.status === 'proposto') && record.afterCents !== undefined) {
          amount = record.afterCents;
          entry.adjustment = withoutUndefined({ mode: record.mode, index: record.index, percent: record.accumulatedPercent, status: record.status });
        } else if (record && record.status === 'recusado') {
          entry.adjustment = { mode: record.mode, status: 'recusado' };
        } else if (adjustment.mode === 'percentual_fixo') {
          const percent = bpToPercent(adjustment.percentBp);
          amount = applyAccumulatedPercent(amount, percent);
          entry.projected = true;
          entry.adjustment = { mode: 'percentual_fixo', percent };
        } else {
          const known = await project(adjustment.index);
          entry.projected = true;
          if (known) {
            amount = applyAccumulatedPercent(amount, known.percent);
            entry.adjustment = { mode: 'indice', index: adjustment.index, percent: known.percent, basedOn: { from: known.months[0], to: known.months[known.months.length - 1] } };
          } else {
            entry.adjustment = { mode: 'indice', index: adjustment.index, percent: null, note: 'sem índice ainda' };
          }
        }
        entry.amountCents = amount;
      }
      entries.push(entry);
    }
    return entries;
  }

  /**
   * Grava a mudança de situação na transação, reconferindo o contrato com a linha travada. FIX-REV-C 1B-2: a mudança é
   * calculada sobre o contrato lido fora da trava; se ele andou desde então (o gerador cobrou, alguém editou), gravar
   * voltaria a próxima data para uma competência já cobrada. Recusa com 409; nada fica gravado.
   */
  private async transition(context: ContractsContext, seen: RecurringContract, to: ContractStatus, action: string, label: string, patch: ContractPatch): Promise<ContractWithAmount> {
    const { scope, actorId } = context;
    return this.store.transaction(scope, async (tx) => {
      const { before, after } = await this.store.repository.update(tx, scope, seen.id, patch, actorId);
      context.authorize(before.ownerId, 'edit');
      if (before.status !== seen.status && before.status === to) throw invalidTransition();
      assertVersion(before, seen.version, actorId);
      const result = this.withAmount(after);
      await context.audit({
        action,
        resource: 'sales_contracts',
        recordId: seen.id,
        summary: `Contrato nº ${after.number} ${label}`,
        before: snapshot(this.withAmount(before)),
        after: snapshot(result),
        scope,
      }, this.store.auditTransaction(tx));
      return result;
    });
  }

  private async requireContract(scope: ContractsScope, id: string): Promise<RecurringContract> {
    const contract = await this.store.repository.get(scope, id);
    if (!contract) throw contractNotFound();
    return contract;
  }

  private visibleReplay(context: ContractsContext, contract: RecurringContract): ContractWithAmount {
    context.authorize(contract.ownerId, 'view');
    return this.withAmount(contract);
  }

  private async preparePatch({ scope, reachesParty }: ContractsContext, seen: RecurringContract, command: ContractPatchCommand): Promise<ContractPatch> {
    const patch: ContractPatch = {};
    if (command.partyId !== undefined) {
      await this.customer(scope, command.partyId, command.partyId.toLowerCase() === seen.partyId.toLowerCase() ? undefined : reachesParty);
      patch.partyId = command.partyId.toLowerCase();
    }
    if (command.salespersonId !== undefined) {
      patch.salespersonId = command.salespersonId === null ? null : (await this.salesperson(scope, command.salespersonId)).id;
    }
    if (command.items !== undefined) patch.items = await this.lines(scope, command.items);
    if (command.discount !== undefined) patch.discount = command.discount;
    if (command.priceTaxMode !== undefined) patch.priceTaxMode = command.priceTaxMode;
    if (command.billing !== undefined) {
      const { dayOfMonth, ...rest } = command.billing;
      const billing: ContractBillingSettings = { ...seen.billing, ...withoutUndefined(rest) };
      if (dayOfMonth === null) delete billing.dayOfMonth;
      else if (dayOfMonth !== undefined) billing.dayOfMonth = dayOfMonth;
      patch.billing = billing;
    }
    if (command.adjustment !== undefined) patch.adjustment = command.adjustment;
    for (const key of ['financeCategoryId', 'costCenterId', 'bankAccountId', 'notes', 'terms'] as const) {
      if (command[key] !== undefined) (patch as Record<string, unknown>)[key] = command[key];
    }
    return patch;
  }

  /**
   * Desconto do contrato contra o limite da empresa, somado desde o preço de origem de cada linha (`originUnitCents`): não importa em quantas
   * edições, nem se veio no preço, na linha ou no total. Linha nova nasce com o preço de tabela (do cliente, da variação ou do item; sem nenhum,
   * o digitado). Acima do limite só quem aprova descontos grava: o preço aceito vira a origem e quem aprovou vai para a trilha.
   */
  private async discountApproval(context: ContractsContext, party: Party | null, next: Priced, current?: Priced): Promise<{ approvedDiscountBy?: string; items: ContractItemInput[] }> {
    if (next.items.length === 0) return { items: [] };
    const { scope } = context;
    const [maxDiscountBp, on] = [await this.store.maxDiscountBp(scope), await this.today(scope)];
    const listId = party?.defaultPriceListId;
    const priceList = listId && isUuid(listId) ? await this.lookups.pricing.getPriceList(scope, listId) : null;
    const known = pairLines(next.items, current?.items ?? []);
    const items: ContractItemInput[] = [];
    for (const [index, line] of next.items.entries()) {
      const before = known[index];
      const item = before ? null : await this.lookups.catalog.get(scope, line.itemId);
      const listed = item ? resolveUnitPrice({ item: pricingItem(item), ...(line.variantId ? { variantId: line.variantId } : {}), priceList, on }).unitPriceCents : null;
      items.push({ ...line, originUnitCents: before ? originOf(before) : listed ?? originOf(line) });
    }
    if (!discountSinceOrigin({ items, discount: next.discount }, current, maxDiscountBp)) return { items };
    if (context.canApproveDiscount !== true) throw discountApprovalRequired(maxDiscountBp);
    const { items: computed } = totalsOf({ items, discount: next.discount });
    return {
      approvedDiscountBy: context.actorId,
      items: items.map((line, index) => ({ ...line, originUnitCents: Math.min(line.originUnitCents!, netUnitCents(computed[index]!, line.quantity)) })),
    };
  }

  private async customer(scope: ContractsScope, partyId: string, reaches?: PartyReach): Promise<Party> {
    const party = isUuid(partyId) ? await this.lookups.parties.get(scope, partyId.toLowerCase()) : null;
    if (!party || reaches?.(party) === false) throw new ContractError('CONTRACT_PARTY_NOT_FOUND');
    if (!party.active || !party.roles.includes('customer')) throw apiError(422, 'CONTRACT_PARTY_NOT_CUSTOMER');
    return party;
  }

  private async salesperson(scope: ContractsScope, id: string) {
    const salesperson = isUuid(id) ? await this.lookups.pricing.getSalesperson(scope, id.toLowerCase()) : null;
    if (!salesperson || !salesperson.active) throw new ContractError('CONTRACT_SALESPERSON_NOT_FOUND');
    return salesperson;
  }

  /** Linhas: item e variação ativos do catálogo; preço e descrição do catálogo quando não vêm. */
  private async lines(scope: ContractsScope, commands: readonly ContractItemCommand[]): Promise<ContractItemInput[]> {
    const cache = new Map<string, CatalogItem | null>();
    const lines: ContractItemInput[] = [];
    for (const command of commands) {
      if (!isUuid(command.itemId) || (command.variantId !== undefined && !isUuid(command.variantId))) throw new ContractError('CONTRACT_ITEM_NOT_FOUND');
      const key = command.itemId.toLowerCase();
      if (!cache.has(key)) cache.set(key, await this.lookups.catalog.get(scope, key));
      const item = cache.get(key);
      if (!item) throw new ContractError('CONTRACT_ITEM_NOT_FOUND');
      const variant = command.variantId === undefined ? undefined : item.variants.find((candidate) => candidate.id === command.variantId!.toLowerCase());
      if (command.variantId !== undefined && !variant) throw new ContractError('CONTRACT_ITEM_NOT_FOUND');
      if (!item.active || (variant && !variant.active)) {
        throw new ContractApiError(422, 'CONTRACT_ITEM_INACTIVE', `O item "${item.name}" está inativo. Reative no catálogo ou escolha outro item.`, { itemId: item.id });
      }
      lines.push(withoutUndefined({
        itemId: item.id,
        variantId: variant?.id,
        description: command.description?.trim() || describe(item, variant),
        quantity: command.quantity,
        unitPriceCents: command.unitPriceCents ?? variant?.salePriceCents ?? item.salePriceCents,
        discountCents: command.discountCents,
      }));
    }
    return lines;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Desconto desde a origem
 * ---------------------------------------------------------------------------------------------- */

interface Priced { items: readonly ContractItemInput[]; discount: ContractDiscount }

const originOf = (line: ContractItemInput) => line.originUnitCents ?? line.unitPriceCents;
const totalsOf = ({ items, discount }: Priced) => computeTotals({ items: items.map((line) => ({ ...line })), ...(discount.value > 0 ? { discount } : {}) });

/** A linha de antes de cada linha de agora: mesmo item e variação, cada uma usada uma vez, na ordem. */
function pairLines(next: readonly ContractItemInput[], current: readonly ContractItemInput[]): Array<ContractItemInput | undefined> {
  const free = [...current];
  return next.map((line) => {
    const at = free.findIndex((row) => row.itemId === line.itemId && row.variantId === line.variantId);
    return at === -1 ? undefined : free.splice(at, 1)[0];
  });
}

/**
 * O desconto somado desde o preço de origem passa do limite? Quem não baixou nada por unidade (só mudou a quantidade, tirou linha ou subiu o
 * preço) não deu desconto novo: o que já estava aprovado continua valendo.
 */
export function discountSinceOrigin(next: Priced, current: Priced | undefined, maxDiscountBp: number): boolean {
  const computed = totalsOf(next);
  const reference = next.items.map((line) => ({ quantity: line.quantity, referenceUnitCents: originOf(line) }));
  const accepted = current && current.items.length > 0 ? totalsOf(current) : undefined;
  if (!exceedsDiscountLimit(computed, maxDiscountBp, reference, accepted)) return false;
  if (!current || !accepted) return true;
  const before = accepted.items;
  return pairLines(next.items, current.items).some((row, index) => {
    if (!row) return true;
    const was = before[current.items.indexOf(row)]!;
    const now = computed.items[index]!;
    return BigInt(now.lineTotalCents - now.allocatedDiscountCents) * tenThousandths(row.quantity) < BigInt(was.lineTotalCents - was.allocatedDiscountCents) * tenThousandths(next.items[index]!.quantity);
  });
}

function tenThousandths(quantity: string): bigint {
  const [whole = '0', decimals = ''] = quantity.split('.');
  return BigInt(whole + decimals.padEnd(4, '0'));
}

/* ------------------------------------------------------------------------------------------------
 * Regras auxiliares
 * ---------------------------------------------------------------------------------------------- */

/** O contrato como vai ficar, para calcular a cobrança antes de gravar. */
function contractWith(contract: RecurringContract, patch: ContractPatch): RecurringContract {
  return {
    ...contract,
    ...(patch.items ? { items: patch.items.map((item) => ({ ...item, id: item.id ?? contract.id, discountCents: item.discountCents ?? 0 })) } : {}),
    ...(patch.discount ? { discount: patch.discount } : {}),
    ...(patch.priceTaxMode ? { priceTaxMode: patch.priceTaxMode } : {}),
  };
}

/** A primeira competência com os impostos novos ou, se o contrato acaba antes, a próxima. */
function cycleDateOf(contract: RecurringContract, billing: { competence: string; dueDate: string }): string {
  if (competenceOf(billing.dueDate) === billing.competence) return billing.dueDate;
  const [year, month] = billing.competence.split('-').map(Number) as [number, number];
  return `${billing.competence}-${String(Math.min(contract.billing.dayOfMonth ?? 1, daysInMonth(year, month))).padStart(2, '0')}`;
}

function chargedCycleOf(contract: RecurringContract): { competence: string; dueDate: string } | null {
  const { dayOfMonth } = contract.billing;
  if (dayOfMonth === undefined || !contract.nextBillingDate) return null;
  const dates = billingDates({ ...contract.billing, dayOfMonth, alreadyGenerated: contract.billingsGenerated }, contract.nextBillingDate, MAX_PREVIEW_COUNT);
  const dueDate = dates.find((date) => `${competenceOf(date)}-01` >= REFORM_CHARGE_SINCE) ?? dates[0];
  return dueDate === undefined ? null : { competence: competenceOf(dueDate), dueDate };
}

function totalChanged(charge: ContractCharge, taxesOnTop: boolean): ContractApiError {
  const month = charge.competence.split('-').reverse().join('/');
  const sum = totalSumText(charge.agreedCents, charge.totalCents);
  const blocked = charge.fiscalBlock?.reasons;
  if (blocked && !taxesOnTop && charge.totalCents === charge.agreedCents) {
    return new ContractApiError(409, 'CONTRACT_TOTAL_CHANGED', `A nota das cobranças deste contrato não vai sair pelo DZ23 a partir de ${month}. ${blocked.map((reason) => `${reason.message} ${reason.nextStep}`).join(' ')} `
      + 'As cobranças continuam sendo feitas. Nada foi gravado: se quiser ativar assim mesmo, confirme de novo.', { ...charge });
  }

  const stopped = !blocked ? '' : !taxesOnTop ? ` A nota também não vai sair pelo DZ23: ${blocked.map((reason) => reason.message).join(' ')}`
    : ` A cobrança deste contrato não é gerada enquanto a nota não puder sair. ${blocked.map((reason) => `Motivo: ${reason.message}`).join(' ')}`;
  return new ContractApiError(409, 'CONTRACT_TOTAL_CHANGED',
    `Confira com o cliente quanto ele vai pagar por cobrança em ${month}: ${sum}.${stopped} Nada foi gravado: se estiver certo, confirme de novo.`, { ...charge });
}

/** 409 quando o contrato já não é o da versão lida (por igualdade; sem versão, nada a conferir). */
export function assertVersion(current: RecurringContract, version: string | undefined, actorId: string): void {
  if (version !== undefined && current.version !== version) throw contractChanged(current, actorId);
}

/** Encerrado não muda; ativo/suspenso não muda pessoa nem calendário (só por "Encerrar"). */
function assertEditable(contract: RecurringContract, command: ContractPatchCommand): void {
  if (contract.status === 'encerrado') throw apiError(409, 'CONTRACT_ENDED');
  if (contract.status === 'rascunho') return;
  const locked: string[] = [];
  if (command.partyId !== undefined && command.partyId.toLowerCase() !== contract.partyId) locked.push('partyId');
  for (const field of LOCKED_BILLING_FIELDS) {
    const value = command.billing?.[field];
    if (value === undefined) continue;
    const current = contract.billing[field];
    if (JSON.stringify(value) !== JSON.stringify(current ?? null)) locked.push(`billing.${field}`);
  }
  if (locked.length > 0) throw apiError(409, 'CONTRACT_FIELD_LOCKED', { fields: locked });
}

/** Fim "até a data" quando a data encurta o contrato; senão o fim atual (que já termina antes). */
function shortenedEnd(contract: RecurringContract, date: string): ContractEnd {
  const end = contract.billing.end;
  if (end.mode === 'ate_data') return end.date <= date ? end : { mode: 'ate_data', date };
  if (end.mode === 'n_vezes') {
    const all = billingDates({ ...contract.billing, dayOfMonth: contract.billing.dayOfMonth!, alreadyGenerated: 0 }, contract.billing.startDate, end.count);
    const last = all[all.length - 1];
    return last !== undefined && last <= date ? end : { mode: 'ate_data', date };
  }
  return { mode: 'ate_data', date };
}

function billingFrom(command: ContractBillingCommand): ContractBillingSettings {
  return withoutUndefined({
    frequency: command.frequency,
    dayOfMonth: command.dayOfMonth,
    startDate: command.startDate,
    end: command.end ?? { mode: 'sem_fim' as const },
    paymentMethod: command.paymentMethod ?? 'a_combinar',
    generateDaysBefore: command.generateDaysBefore ?? 0,
    installmentsPerBilling: 1 as const,
  });
}

function describe(item: CatalogItem, variant: CatalogVariant | undefined): string {
  const attributes = variant ? Object.entries(variant.attributes).map(([name, value]) => `${name}: ${value}`).join(', ') : '';
  const text = attributes ? `${item.name} (${attributes})` : item.name;
  return text.slice(0, 500);
}

/** O que vai para a trilha: situação, valor e calendário (sem os termos, que podem ser grandes). */
function snapshot(contract: ContractWithAmount): Record<string, unknown> {
  return withoutUndefined({
    number: contract.number,
    status: contract.status,
    partyId: contract.partyId,
    salespersonId: contract.salespersonId,
    amountCents: contract.amountCents,
    itemCount: contract.items.length,
    discount: contract.discount,
    billing: contract.billing,
    adjustment: contract.adjustment,
    priceTaxMode: contract.priceTaxMode,
    nextBillingDate: contract.nextBillingDate,
    activatedAt: contract.activatedAt,
    suspendedAt: contract.suspendedAt,
    endedOn: contract.endedOn,
    ownerId: contract.ownerId,
  });
}

/** Opcional exato: campo `undefined` some (com exactOptionalPropertyTypes, ausente ≠ undefined). */
type Defined<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> }
  & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };

function withoutUndefined<T extends object>(value: T): Defined<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Defined<T>;
}
