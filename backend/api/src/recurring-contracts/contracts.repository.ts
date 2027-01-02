import { randomUUID } from 'node:crypto';

import { and, asc, desc, eq, getTableColumns, inArray, isNull, lte, sql } from 'drizzle-orm';

import { toCents } from '../../../shared/src/money.js';
import { DEFAULT_PRICE_TAX_MODE } from '../../../shared/src/price-tax.js';
import { nextUpdatedAt, versionOf } from '../database/row-version.js';
import { shownPriceTaxMode } from '../sales/sales-prepare.js';

import {
  applyPatch,
  assertContractTransition,
  isUuid,
  normalizeAccumulated,
  normalizeQuantity,
  validateAdjustment,
  validateBilling,
  validateContract,
  validateItems,
} from './contracts-validation.js';
import { salesContractAdjustments, salesContractBillings, salesContractItems, salesContracts } from './contracts.schema.js';
import { ContractError } from './contracts.types.js';

import type { RowWindow } from '../core/list-page.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type {
  SalesContractAdjustmentRow,
  SalesContractBillingRow,
  SalesContractItemRow,
  SalesContractRow,
} from './contracts.schema.js';
import type {
  ContractAdjustmentInput,
  ContractAdjustmentPatch,
  ContractAdjustmentRecord,
  ContractBilling,
  ContractBillingInput,
  ContractBillingPatch,
  ContractErrorCode,
  ContractInput,
  ContractItemInput,
  ContractPatch,
  ContractStatus,
  RecurringContract,
  RecurringContractItem,
  RecurringContractSummary,
} from './contracts.types.js';

export type ContractsScope = { tenantId: string; companyId: string };
export type ContractQuery = {
  /** Sem janela, todos: é o que as rotinas e os relatórios leem. */
  window?: RowWindow | undefined;
  status?: ContractStatus;
  partyId?: string;
  /** Busca no número, na pessoa (nome e fantasia) e nas observações. */
  q?: string;
  /** "Só os seus": contratos destes donos. */
  ownerIds?: readonly string[];
  /** Próxima cobrança até esta data (inclusive), para o gerador (D4). */
  nextBillingUntil?: string;
};
export type Change<T> = { before: T; after: T };

/** Cabeçalho do contrato como o repositório guarda (sem itens nem carimbos). */
export type ContractHeader = Omit<RecurringContract, 'items' | 'createdAt' | 'updatedAt' | 'version' | 'createdBy' | 'updatedBy'>;

/**
 * Contrato de armazenamento dos contratos recorrentes (F2-D1). Escritas rodam na transação de
 * quem chama (`Tx`, já no escopo da empresa, onde a D3 grava a auditoria); leituras abrem a
 * própria transação de escopo ou usam a `tx` informada. Apagado (`deleted_at`) some de todas as
 * leituras. Recusas são `ContractError`.
 *
 * `insertBillingOnce`/`insertAdjustmentOnce` gravam no máximo uma linha por competência: a
 * repetição (inclusive concorrente) devolve `null` sem abortar a transação.
 */
export interface ContractsRepository<Tx = DatabaseTransaction> {
  list(scope: ContractsScope, query?: ContractQuery, tx?: Tx): Promise<RecurringContractSummary[]>;
  get(scope: ContractsScope, id: string, tx?: Tx): Promise<RecurringContract | null>;
  create(tx: Tx, scope: ContractsScope, input: ContractInput, actorId: string): Promise<RecurringContract>;
  /** FIX-REV-D: o contrato com a linha travada (FOR UPDATE) até o fim da transação; `CONTRACT_NOT_FOUND` se não existe. */
  lock(tx: Tx, scope: ContractsScope, id: string): Promise<RecurringContract>;
  update(tx: Tx, scope: ContractsScope, id: string, patch: ContractPatch, actorId: string): Promise<Change<RecurringContract>>;
  softDelete(tx: Tx, scope: ContractsScope, id: string, actorId: string): Promise<void>;

  listBillings(scope: ContractsScope, contractId: string, tx?: Tx): Promise<ContractBilling[]>;
  insertBillingOnce(tx: Tx, scope: ContractsScope, input: ContractBillingInput, actorId: string): Promise<ContractBilling | null>;
  updateBilling(tx: Tx, scope: ContractsScope, id: string, patch: ContractBillingPatch, actorId: string): Promise<ContractBilling>;

  listAdjustments(scope: ContractsScope, contractId: string, tx?: Tx): Promise<ContractAdjustmentRecord[]>;
  insertAdjustmentOnce(tx: Tx, scope: ContractsScope, input: ContractAdjustmentInput, actorId: string): Promise<ContractAdjustmentRecord | null>;
  updateAdjustment(tx: Tx, scope: ContractsScope, id: string, patch: ContractAdjustmentPatch, actorId: string): Promise<ContractAdjustmentRecord>;
}

/* ------------------------------------------------------------------------------------------------
 * Preparação compartilhada (Postgres e memória)
 * ---------------------------------------------------------------------------------------------- */

/** Cabeçalho completo a partir da entrada, com os padrões do banco. */
export function contractHeaderFromInput(input: ContractInput): ContractHeader {
  const { items: _items, id, ...rest } = input;
  return defined<ContractHeader>({
    ...rest,
    id: id ?? randomUUID(),
    status: rest.status ?? 'rascunho',
    discount: rest.discount ?? { type: 'valor', value: 0 },
    adjustment: rest.adjustment ?? null,
    priceTaxMode: shownPriceTaxMode(rest.priceTaxMode ?? undefined),
    billingsGenerated: rest.billingsGenerated ?? 0,
  }, ['adjustment']);
}

/** Itens validados, com id, desconto zero por padrão, descrição sem espaço nas pontas e quantidade normalizada. */
export function prepareContractItems(items: readonly ContractItemInput[]): RecurringContractItem[] {
  validateItems(items);
  return items.map((item) => defined<RecurringContractItem>({
    id: item.id ?? randomUUID(),
    itemId: item.itemId,
    variantId: item.variantId,
    description: item.description.trim(),
    quantity: normalizeQuantity(item.quantity),
    unitPriceCents: item.unitPriceCents,
    discountCents: item.discountCents ?? 0,
    originUnitCents: item.originUnitCents,
  }));
}

/** Aplica o patch ao cabeçalho (`adjustment: null` = sem reajuste). Número, id e itens ficam fora. */
export function patchContractHeader(header: ContractHeader, patch: ContractPatch): ContractHeader {
  const { items: _items, ...rest } = patch;
  // O padrão não aparece no contrato: voltar a ele é tirar o campo.
  return applyPatch(header, rest.priceTaxMode === undefined ? rest : { ...rest, priceTaxMode: shownPriceTaxMode(rest.priceTaxMode ?? undefined) ?? null }, ['adjustment']);
}

export function billingFromInput(input: ContractBillingInput): Omit<ContractBilling, 'createdAt' | 'updatedAt'> {
  const billing = defined<Omit<ContractBilling, 'createdAt' | 'updatedAt'>>({ ...input, id: input.id ?? randomUUID(), status: input.status ?? 'gerada' });
  validateBilling(billing);
  return billing;
}

export function adjustmentFromInput(input: ContractAdjustmentInput): Omit<ContractAdjustmentRecord, 'createdAt' | 'updatedAt' | 'version'> {
  const adjustment = defined<Omit<ContractAdjustmentRecord, 'createdAt' | 'updatedAt' | 'version'>>({ ...input, id: input.id ?? randomUUID(), status: input.status ?? 'proposto' });
  validateAdjustment(adjustment);
  if (adjustment.accumulatedPercent !== undefined) adjustment.accumulatedPercent = normalizeAccumulated(adjustment.accumulatedPercent);
  return adjustment;
}

/** Centavos → texto decimal do `numeric(14,2)` ("1999" → "19.99"), sem float. */
export function centsToDecimal(cents: number): string {
  const negative = cents < 0;
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** Tira as chaves `undefined` (e `null`, salvo as de `keepNull`): opcional ausente nunca vira chave vazia. */
export function defined<T>(value: Record<string, unknown>, keepNull: readonly string[] = []): T {
  return Object.fromEntries(Object.entries(value).filter(([key, entry]) => entry !== undefined && (entry !== null || keepNull.includes(key)))) as T;
}

/** Texto de busca da memória: minúsculo e sem acento (o banco usa dz23_private.search_normalize). */
export function normalizeSearch(value: string): string {
  return value.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/* ------------------------------------------------------------------------------------------------
 * Postgres (Drizzle)
 * ---------------------------------------------------------------------------------------------- */

const UNIQUE_ERRORS: Record<string, ContractErrorCode> = {
  sales_contracts_pkey: 'CONTRACT_ID_DUPLICATE',
  sales_contracts_number_key: 'CONTRACT_NUMBER_DUPLICATE',
  sales_contract_items_pkey: 'CONTRACT_ITEM_INVALID',
  sales_contract_items_line_key: 'CONTRACT_ITEM_INVALID',
  sales_contract_billings_pkey: 'CONTRACT_BILLING_INVALID',
  sales_contract_adjustments_pkey: 'CONTRACT_ADJUSTMENT_INVALID',
};

const FOREIGN_KEY_ERRORS: Record<string, ContractErrorCode> = {
  sales_contracts_party_fkey: 'CONTRACT_PARTY_NOT_FOUND',
  sales_contracts_salesperson_fkey: 'CONTRACT_SALESPERSON_NOT_FOUND',
  sales_contract_items_item_fkey: 'CONTRACT_ITEM_NOT_FOUND',
  sales_contract_items_variant_fkey: 'CONTRACT_ITEM_NOT_FOUND',
  sales_contract_items_contract_fkey: 'CONTRACT_NOT_FOUND',
  sales_contract_billings_contract_fkey: 'CONTRACT_NOT_FOUND',
  sales_contract_adjustments_contract_fkey: 'CONTRACT_NOT_FOUND',
  // F3-C5 (migração 20261203001900): referências do financeiro → cadastros do razão da mesma empresa.
  sales_contracts_finance_category_fkey: 'CONTRACT_FINANCE_REF_NOT_FOUND',
  sales_contracts_cost_center_fkey: 'CONTRACT_FINANCE_REF_NOT_FOUND',
  sales_contracts_bank_account_fkey: 'CONTRACT_FINANCE_REF_NOT_FOUND',
};

const CHECK_ERRORS: ReadonlyArray<[prefix: string, code: ContractErrorCode]> = [
  ['sales_contract_items_', 'CONTRACT_ITEM_INVALID'],
  ['sales_contract_billings_', 'CONTRACT_BILLING_INVALID'],
  ['sales_contract_adjustments_', 'CONTRACT_ADJUSTMENT_INVALID'],
  ['sales_contracts_', 'CONTRACT_INVALID'],
];

// FIX-REV-D: a versão que a tela lê e devolve (microssegundos do banco).
const CONTRACT_COLUMNS = { ...getTableColumns(salesContracts), version: versionOf(salesContracts.updatedAt) };
const ADJUSTMENT_COLUMNS = { ...getTableColumns(salesContractAdjustments), version: versionOf(salesContractAdjustments.updatedAt) };

/**
 * Postgres. Os filtros por tenant/empresa repetem o RLS de propósito (defesa em profundidade): o
 * RLS da transação é quem garante; o filtro deixa a consulta usar o índice.
 */
export class DrizzleContractsRepository implements ContractsRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  private read<T>(scope: ContractsScope, tx: DatabaseTransaction | undefined, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return tx ? work(tx) : this.database.withTenantScope(scope, work);
  }

  async list(scope: ContractsScope, query: ContractQuery = {}, tx?: DatabaseTransaction): Promise<RecurringContractSummary[]> {
    if (query.partyId !== undefined && !isUuid(query.partyId)) return [];
    if (query.ownerIds !== undefined && query.ownerIds.length === 0) return [];
    const q = query.q?.trim();
    return this.read(scope, tx, async (t) => {
      const contracts = t.select({
        contract: CONTRACT_COLUMNS,
        itemCount: sql<number>`(SELECT pg_catalog.count(*)::int FROM public.sales_contract_items AS item WHERE item.tenant_id = "sales_contracts"."tenant_id" AND item.company_id = "sales_contracts"."company_id" AND item.contract_id = "sales_contracts"."id")`,
      }).from(salesContracts)
        .where(and(
          this.inScope(scope),
          isNull(salesContracts.deletedAt),
          query.status === undefined ? undefined : eq(salesContracts.status, query.status),
          query.partyId === undefined ? undefined : eq(salesContracts.partyId, query.partyId),
          query.ownerIds === undefined ? undefined : inArray(salesContracts.ownerId, [...query.ownerIds]),
          query.nextBillingUntil === undefined ? undefined : lte(salesContracts.nextBillingDate, query.nextBillingUntil),
          q ? sql`pg_catalog.strpos(${salesContracts.searchText}, dz23_private.search_normalize(${q})) > 0` : undefined,
        ))
        .orderBy(desc(salesContracts.number));
      const rows = await (query.window ? contracts.limit(query.window.limit).offset(query.window.offset) : contracts);
      return rows.map(({ contract, itemCount }) => {
        const { items: _items, terms: _terms, ...summary } = contractFromRows(contract, []);
        return { ...summary, itemCount: Number(itemCount) };
      });
    });
  }

  async get(scope: ContractsScope, id: string, tx?: DatabaseTransaction): Promise<RecurringContract | null> {
    if (!isUuid(id)) return null;
    return this.read(scope, tx, (t) => this.load(t, scope, id, false));
  }

  async create(tx: DatabaseTransaction, scope: ContractsScope, input: ContractInput, actorId: string): Promise<RecurringContract> {
    const header = contractHeaderFromInput(input);
    validateContract(header);
    const items = prepareContractItems(input.items ?? []);
    await guard(tx.insert(salesContracts).values({
      ...scopeValues(scope),
      id: header.id,
      number: header.number,
      ...contractColumns(header),
      createdBy: actorId,
      updatedBy: actorId,
    }));
    await this.insertItems(tx, scope, header.id, items, actorId);
    return (await this.load(tx, scope, header.id, false))!;
  }

  async update(tx: DatabaseTransaction, scope: ContractsScope, id: string, patch: ContractPatch, actorId: string): Promise<Change<RecurringContract>> {
    const before = await this.lock(tx, scope, id);
    const { items: _items, createdAt: _createdAt, updatedAt: _updatedAt, version: _version, createdBy: _createdBy, updatedBy: _updatedBy, ...header } = before;
    const next = patchContractHeader(header, patch);
    validateContract(next);
    // F2-D3: recusa antes do banco; o gatilho trg_sales_contracts_guard (001450) é a última linha.
    assertContractTransition(before.status, next.status);
    const items = patch.items === undefined ? null : prepareContractItems(patch.items);
    await guard(tx.update(salesContracts)
      .set({ ...contractColumns(next), updatedBy: actorId, updatedAt: nextUpdatedAt(salesContracts.updatedAt) })
      .where(and(this.inScope(scope), eq(salesContracts.id, id))));
    if (items) {
      await tx.delete(salesContractItems).where(and(
        eq(salesContractItems.tenantId, scope.tenantId),
        eq(salesContractItems.companyId, scope.companyId),
        eq(salesContractItems.contractId, id),
      ));
      await this.insertItems(tx, scope, id, items, actorId);
    }
    return { before, after: (await this.load(tx, scope, id, false))! };
  }

  async softDelete(tx: DatabaseTransaction, scope: ContractsScope, id: string, actorId: string): Promise<void> {
    await this.lock(tx, scope, id);
    await tx.update(salesContracts)
      .set({ deletedAt: sql`pg_catalog.now()`, updatedBy: actorId, updatedAt: nextUpdatedAt(salesContracts.updatedAt) })
      .where(and(this.inScope(scope), eq(salesContracts.id, id)));
  }

  async listBillings(scope: ContractsScope, contractId: string, tx?: DatabaseTransaction): Promise<ContractBilling[]> {
    if (!isUuid(contractId)) return [];
    return this.read(scope, tx, async (t) => {
      const rows = await t.select().from(salesContractBillings)
        .where(and(
          eq(salesContractBillings.tenantId, scope.tenantId),
          eq(salesContractBillings.companyId, scope.companyId),
          eq(salesContractBillings.contractId, contractId),
        ))
        .orderBy(asc(salesContractBillings.competence));
      return rows.map(billingFromRow);
    });
  }

  async insertBillingOnce(tx: DatabaseTransaction, scope: ContractsScope, input: ContractBillingInput, actorId: string): Promise<ContractBilling | null> {
    const billing = billingFromInput(input);
    await this.requireAlive(tx, scope, billing.contractId);
    const [row] = await guard(tx.insert(salesContractBillings).values({
      ...scopeValues(scope),
      id: billing.id,
      contractId: billing.contractId,
      competence: billing.competence,
      dueDate: billing.dueDate,
      amount: centsToDecimal(billing.amountCents),
      salesDocumentId: billing.salesDocumentId ?? null,
      status: billing.status,
      createdBy: actorId,
      updatedBy: actorId,
    }).onConflictDoNothing({
      target: [salesContractBillings.tenantId, salesContractBillings.companyId, salesContractBillings.contractId, salesContractBillings.competence],
    }).returning());
    return row ? billingFromRow(row) : null;
  }

  async updateBilling(tx: DatabaseTransaction, scope: ContractsScope, id: string, patch: ContractBillingPatch, actorId: string): Promise<ContractBilling> {
    const [row] = isUuid(id) ? await tx.select().from(salesContractBillings)
      .where(and(eq(salesContractBillings.tenantId, scope.tenantId), eq(salesContractBillings.companyId, scope.companyId), eq(salesContractBillings.id, id)))
      .for('update') : [];
    if (!row) throw new ContractError('CONTRACT_BILLING_NOT_FOUND');
    const { createdAt: _createdAt, updatedAt: _updatedAt, ...current } = billingFromRow(row);
    const next = applyPatch(current, patch);
    validateBilling(next);
    const [updated] = await guard(tx.update(salesContractBillings)
      .set({ status: next.status, salesDocumentId: next.salesDocumentId ?? null, updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
      .where(and(eq(salesContractBillings.tenantId, scope.tenantId), eq(salesContractBillings.companyId, scope.companyId), eq(salesContractBillings.id, id)))
      .returning());
    return billingFromRow(updated!);
  }

  async listAdjustments(scope: ContractsScope, contractId: string, tx?: DatabaseTransaction): Promise<ContractAdjustmentRecord[]> {
    if (!isUuid(contractId)) return [];
    return this.read(scope, tx, async (t) => {
      const rows = await t.select(ADJUSTMENT_COLUMNS).from(salesContractAdjustments)
        .where(and(
          eq(salesContractAdjustments.tenantId, scope.tenantId),
          eq(salesContractAdjustments.companyId, scope.companyId),
          eq(salesContractAdjustments.contractId, contractId),
        ))
        .orderBy(asc(salesContractAdjustments.competence));
      return rows.map(adjustmentFromRow);
    });
  }

  async insertAdjustmentOnce(tx: DatabaseTransaction, scope: ContractsScope, input: ContractAdjustmentInput, actorId: string): Promise<ContractAdjustmentRecord | null> {
    const adjustment = adjustmentFromInput(input);
    await this.requireAlive(tx, scope, adjustment.contractId);
    const [row] = await guard(tx.insert(salesContractAdjustments).values({
      ...scopeValues(scope),
      id: adjustment.id,
      contractId: adjustment.contractId,
      competence: adjustment.competence,
      ...adjustmentColumns(adjustment),
      mode: adjustment.mode,
      indexCode: adjustment.index ?? null,
      beforeAmount: centsToDecimal(adjustment.beforeCents),
      createdBy: actorId,
      updatedBy: actorId,
    }).onConflictDoNothing({
      target: [salesContractAdjustments.tenantId, salesContractAdjustments.companyId, salesContractAdjustments.contractId, salesContractAdjustments.competence],
    }).returning(ADJUSTMENT_COLUMNS));
    return row ? adjustmentFromRow(row) : null;
  }

  async updateAdjustment(tx: DatabaseTransaction, scope: ContractsScope, id: string, patch: ContractAdjustmentPatch, actorId: string): Promise<ContractAdjustmentRecord> {
    const [row] = isUuid(id) ? await tx.select(ADJUSTMENT_COLUMNS).from(salesContractAdjustments)
      .where(and(eq(salesContractAdjustments.tenantId, scope.tenantId), eq(salesContractAdjustments.companyId, scope.companyId), eq(salesContractAdjustments.id, id)))
      .for('update') : [];
    if (!row) throw new ContractError('CONTRACT_ADJUSTMENT_NOT_FOUND');
    const { createdAt: _createdAt, updatedAt: _updatedAt, version: _version, ...current } = adjustmentFromRow(row);
    const next = applyPatch(current, patch);
    validateAdjustment(next);
    const [updated] = await guard(tx.update(salesContractAdjustments)
      .set({ ...adjustmentColumns(next), updatedBy: actorId, updatedAt: nextUpdatedAt(salesContractAdjustments.updatedAt) })
      .where(and(eq(salesContractAdjustments.tenantId, scope.tenantId), eq(salesContractAdjustments.companyId, scope.companyId), eq(salesContractAdjustments.id, id)))
      .returning(ADJUSTMENT_COLUMNS));
    return adjustmentFromRow(updated!);
  }

  private inScope(scope: ContractsScope) {
    return and(eq(salesContracts.tenantId, scope.tenantId), eq(salesContracts.companyId, scope.companyId));
  }

  private async insertItems(tx: DatabaseTransaction, scope: ContractsScope, contractId: string, items: readonly RecurringContractItem[], actorId: string): Promise<void> {
    if (items.length === 0) return;
    await guard(tx.insert(salesContractItems).values(items.map((item, index) => ({
      ...scopeValues(scope),
      id: item.id,
      contractId,
      lineNumber: index + 1,
      itemId: item.itemId,
      variantId: item.variantId ?? null,
      description: item.description,
      quantity: item.quantity,
      unitPrice: centsToDecimal(item.unitPriceCents),
      discountAmount: centsToDecimal(item.discountCents),
      originUnitPrice: item.originUnitCents === undefined ? null : centsToDecimal(item.originUnitCents),
      createdBy: actorId,
      updatedBy: actorId,
    }))));
  }

  private async load(tx: DatabaseTransaction, scope: ContractsScope, id: string, lock: boolean): Promise<RecurringContract | null> {
    const query = tx.select(CONTRACT_COLUMNS).from(salesContracts)
      .where(and(this.inScope(scope), eq(salesContracts.id, id), isNull(salesContracts.deletedAt)));
    const [row] = lock ? await query.for('update') : await query;
    if (!row) return null;
    const items = await tx.select().from(salesContractItems)
      .where(and(
        eq(salesContractItems.tenantId, scope.tenantId),
        eq(salesContractItems.companyId, scope.companyId),
        eq(salesContractItems.contractId, id),
      ))
      .orderBy(asc(salesContractItems.lineNumber));
    return contractFromRows(row, items);
  }

  async lock(tx: DatabaseTransaction, scope: ContractsScope, id: string): Promise<RecurringContract> {
    const contract = isUuid(id) ? await this.load(tx, scope, id, true) : null;
    if (!contract) throw new ContractError('CONTRACT_NOT_FOUND');
    return contract;
  }

  /** Cobrança e reajuste só para contrato vivo desta empresa (a FK composta é a última linha). */
  private async requireAlive(tx: DatabaseTransaction, scope: ContractsScope, contractId: string): Promise<void> {
    const [row] = await tx.select({ id: salesContracts.id }).from(salesContracts)
      .where(and(this.inScope(scope), eq(salesContracts.id, contractId), isNull(salesContracts.deletedAt)));
    if (!row) throw new ContractError('CONTRACT_NOT_FOUND');
  }
}

type PgFailure = { code?: string; constraint?: string; message?: string; cause?: PgFailure };

/** Traduz a recusa do banco (único, FK, CHECK, gatilho de transição da F2-D3) para `ContractError`; o resto sobe como veio. */
async function guard<T>(operation: PromiseLike<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    let failure = error as PgFailure | undefined;
    for (let depth = 0; failure && depth < 5 && !(typeof failure.code === 'string' && /^[0-9A-Z]{5}$/u.test(failure.code)); depth += 1) {
      failure = failure.cause;
    }
    const constraint = failure?.constraint;
    if (failure?.code === '23505' && constraint && UNIQUE_ERRORS[constraint]) throw new ContractError(UNIQUE_ERRORS[constraint]!);
    if (failure?.code === '23503' && constraint && FOREIGN_KEY_ERRORS[constraint]) throw new ContractError(FOREIGN_KEY_ERRORS[constraint]!);
    // F2-D3: o gatilho trg_sales_contracts_guard (001450) recusa transição fora da tabela (23514, sem constraint).
    if (failure?.code === '23514' && failure.message === 'CONTRACT_TRANSITION_INVALID') throw new ContractError('CONTRACT_TRANSITION_INVALID');
    // F4-FIX-DS-D (item 10): o gatilho trg_sales_contract_billings_fiscal_lock (001240) recusa cancelar a cobrança com nota viva.
    if (failure?.code === '42501' && failure.message === 'SALE_LOCKED_BY_FISCAL_DOCUMENT') throw new ContractError('SALE_LOCKED_BY_FISCAL_DOCUMENT');
    if (failure?.code === '23514' && constraint) {
      const match = CHECK_ERRORS.find(([prefix]) => constraint.startsWith(prefix));
      if (match) throw new ContractError(match[1]);
    }
    throw error;
  }
}

function scopeValues(scope: ContractsScope) {
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

function contractColumns(contract: ContractHeader) {
  const { billing, discount, adjustment } = contract;
  const end = billing.end;
  return {
    partyId: contract.partyId,
    salespersonId: contract.salespersonId ?? null,
    status: contract.status,
    discountType: discount.type,
    discountAmount: discount.type === 'valor' ? centsToDecimal(discount.value) : null,
    discountBp: discount.type === 'percentual' ? discount.value : null,
    billingFrequency: billing.frequency,
    billingDay: billing.dayOfMonth ?? null,
    startDate: billing.startDate,
    endMode: end.mode,
    endDate: end.mode === 'ate_data' ? end.date : null,
    endCount: end.mode === 'n_vezes' ? end.count : null,
    paymentMethod: billing.paymentMethod,
    generateDaysBefore: billing.generateDaysBefore,
    installmentsPerBilling: billing.installmentsPerBilling,
    priceTaxMode: contract.priceTaxMode ?? DEFAULT_PRICE_TAX_MODE,
    adjustmentMode: adjustment?.mode ?? null,
    adjustmentIndex: adjustment?.mode === 'indice' ? adjustment.index : null,
    adjustmentPercentBp: adjustment?.mode === 'percentual_fixo' ? adjustment.percentBp : null,
    adjustmentMonth: adjustment?.month ?? null,
    financeCategoryId: contract.financeCategoryId ?? null,
    costCenterId: contract.costCenterId ?? null,
    bankAccountId: contract.bankAccountId ?? null,
    terms: contract.terms === undefined ? null : contract.terms,
    notes: contract.notes ?? null,
    billingsGenerated: contract.billingsGenerated,
    nextBillingDate: contract.nextBillingDate ?? null,
    activatedAt: contract.activatedAt === undefined ? null : new Date(contract.activatedAt),
    suspendedAt: contract.suspendedAt === undefined ? null : new Date(contract.suspendedAt),
    endedOn: contract.endedOn ?? null,
    ownerId: contract.ownerId,
    legacySource: contract.legacySource ?? null,
  };
}

function adjustmentColumns(adjustment: Omit<ContractAdjustmentRecord, 'createdAt' | 'updatedAt' | 'version'>) {
  return {
    accumulatedPercent: adjustment.accumulatedPercent ?? null,
    afterAmount: adjustment.afterCents === undefined ? null : centsToDecimal(adjustment.afterCents),
    status: adjustment.status,
    notifiedAt: adjustment.notifiedAt === undefined ? null : new Date(adjustment.notifiedAt),
    decidedBy: adjustment.decidedBy ?? null,
    decidedAt: adjustment.decidedAt === undefined ? null : new Date(adjustment.decidedAt),
    note: adjustment.note ?? null,
  };
}

function contractFromRows(row: SalesContractRow & { version: string }, items: readonly SalesContractItemRow[]): RecurringContract {
  const end = row.endMode === 'ate_data'
    ? { mode: 'ate_data' as const, date: row.endDate! }
    : row.endMode === 'n_vezes' ? { mode: 'n_vezes' as const, count: row.endCount! } : { mode: 'sem_fim' as const };
  const adjustment = row.adjustmentMode === 'indice'
    ? { mode: 'indice' as const, index: row.adjustmentIndex!, month: row.adjustmentMonth! }
    : row.adjustmentMode === 'percentual_fixo'
      ? { mode: 'percentual_fixo' as const, percentBp: row.adjustmentPercentBp!, month: row.adjustmentMonth! }
      : null;
  return defined<RecurringContract>({
    id: row.id,
    number: row.number,
    partyId: row.partyId,
    salespersonId: row.salespersonId,
    status: row.status,
    items: items.map(itemFromRow),
    discount: row.discountType === 'valor'
      ? { type: 'valor', value: toCents(row.discountAmount ?? '0') }
      : { type: 'percentual', value: row.discountBp ?? 0 },
    billing: defined({
      frequency: row.billingFrequency,
      dayOfMonth: row.billingDay,
      startDate: row.startDate,
      end,
      paymentMethod: row.paymentMethod,
      generateDaysBefore: row.generateDaysBefore,
      installmentsPerBilling: 1,
    }),
    adjustment,
    priceTaxMode: shownPriceTaxMode(row.priceTaxMode),
    financeCategoryId: row.financeCategoryId,
    costCenterId: row.costCenterId,
    bankAccountId: row.bankAccountId,
    terms: row.terms,
    notes: row.notes,
    billingsGenerated: row.billingsGenerated,
    nextBillingDate: row.nextBillingDate,
    activatedAt: row.activatedAt?.toISOString(),
    suspendedAt: row.suspendedAt?.toISOString(),
    endedOn: row.endedOn,
    ownerId: row.ownerId,
    legacySource: row.legacySource,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
    createdBy: row.createdBy ?? '',
    updatedBy: row.updatedBy ?? '',
  }, ['adjustment']);
}

function itemFromRow(row: SalesContractItemRow): RecurringContractItem {
  return defined<RecurringContractItem>({
    id: row.id,
    itemId: row.itemId,
    variantId: row.variantId,
    description: row.description,
    quantity: normalizeQuantity(row.quantity),
    unitPriceCents: toCents(row.unitPrice),
    discountCents: toCents(row.discountAmount),
    originUnitCents: row.originUnitPrice === null ? undefined : toCents(row.originUnitPrice),
  });
}

function billingFromRow(row: SalesContractBillingRow): ContractBilling {
  return defined<ContractBilling>({
    id: row.id,
    contractId: row.contractId,
    competence: row.competence,
    dueDate: row.dueDate,
    amountCents: toCents(row.amount),
    salesDocumentId: row.salesDocumentId,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function adjustmentFromRow(row: SalesContractAdjustmentRow & { version: string }): ContractAdjustmentRecord {
  return defined<ContractAdjustmentRecord>({
    id: row.id,
    contractId: row.contractId,
    competence: row.competence,
    mode: row.mode,
    index: row.indexCode,
    accumulatedPercent: row.accumulatedPercent === null ? undefined : normalizeAccumulated(row.accumulatedPercent),
    beforeCents: toCents(row.beforeAmount),
    afterCents: row.afterAmount === null ? undefined : toCents(row.afterAmount),
    status: row.status,
    notifiedAt: row.notifiedAt?.toISOString(),
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt?.toISOString(),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
  });
}
