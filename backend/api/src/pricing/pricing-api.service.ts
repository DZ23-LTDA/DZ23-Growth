import { hkdfSync } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { DEFAULT_COMMISSION_TAX_BASE, DEFAULT_PRICE_TAX_MODE } from '../../../shared/src/price-tax.js';
import { kitPriceCents } from '../catalog/catalog-rules.js';
import { DrizzleCatalogRepository } from '../catalog/catalog.repository.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { NOTHING_SAVED, whoChanged } from '../database/row-version.js';
import { DrizzleSalesRepository } from '../sales/sales.repository.js';
import { DOCUMENT_SEQUENCE_KINDS, DocumentSequenceError, DocumentSequenceService, DrizzleDocumentSequenceRepository } from '../sequences/index.js';
import { DrizzlePricingRepository } from './pricing.repository.js';
import { isUuid } from './pricing-validation.js';
import { resolveUnitPrice } from './resolve-price.js';
import { PricingError } from './pricing.types.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { CatalogItem } from '../catalog/catalog.types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PartyReach, ReachableParty } from '../parties/party-reach.js';
import type { PartyRole } from '../parties/parties.types.js';
import type { DocumentSequenceKind, DocumentSequenceRepository } from '../sequences/index.js';
import type { CommissionTaxBase, PriceTaxGuide, PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { SalesRules, SalesSettings } from '../../../shared/src/sales.js';
import type { SalesSettingsPatch } from '../sales/sales.types.js';
import type { Change, PricingRepository, PricingScope } from './pricing.repository.js';
import type { UnitPriceSource } from './resolve-price.js';
import type {
  CommissionRule,
  CommissionRuleInput,
  CommissionRulePatch,
  PriceList,
  PriceListInput,
  PriceListItem,
  PriceListPatch,
  PricingCatalogItem,
  Salesperson,
  SalespersonInput,
  SalespersonPatch,
} from './pricing.types.js';

/**
 * F2-C3: regras da API de preços, vendedores, regras de comissão e configurações de venda que não
 * dependem de HTTP. Quem pode o quê é decidido na rota (`routes/pricing/pricing.handlers.ts`).
 *
 * - Toda escrita roda numa transação da empresa, com o evento da trilha na MESMA transação.
 * - Referências conferidas ANTES de gravar, na transação (achado da auditoria da onda 1): item e
 *   variação (do item) da tabela de preço, item e categoria da regra, existentes e não excluídos na
 *   empresa → senão 422. No Postgres a FK composta da migração 000950 é a última linha.
 * - Criação idempotente: a `idempotencyKey` vira o id (hash de empresa + pessoa + chave); repetir
 *   devolve o mesmo registro, e dois pedidos ao mesmo tempo esbarram na chave primária.
 * - Numeração (`nextNumbers`) só avança: `DocumentSequenceService.setNext` (A3) → 409.
 */

/* ------------------------------------------------------------------------------------------------
 * Contrato de armazenamento (Postgres ou memória)
 * ---------------------------------------------------------------------------------------------- */

export type ItemReference = { itemId: string; variantId?: string };
export type MissingReference =
  | { field: 'item'; itemId: string }
  | { field: 'variant'; itemId: string; variantId: string }
  | { field: 'category'; categoryId: string };

/** Catálogo visto pela API de preços: item vivo (para o preço) e conferência de referências na transação. */
export interface PricingCatalogLookup<Tx> {
  findItem(scope: PricingScope, itemId: string): Promise<PricingCatalogItem | null>;
  /** Primeira referência que não existe (ou está excluída) na empresa; `null` se todas existem. */
  firstMissing(tx: Tx, scope: PricingScope, references: { items?: readonly ItemReference[]; categoryId?: string }): Promise<MissingReference | null>;
}

export interface PricingSettingsStore<Tx> {
  getSettings(scope: PricingScope, tx?: Tx): Promise<SalesSettings>;
  saveSettings(tx: Tx, scope: PricingScope, patch: SalesSettingsPatch, actorId: string): Promise<Change<SalesSettings>>;
}

export interface PricingApiBackend<Tx = unknown> {
  readonly pricing: PricingRepository<Tx>;
  readonly settings: PricingSettingsStore<Tx>;
  readonly sequences: DocumentSequenceRepository<Tx>;
  readonly catalog: PricingCatalogLookup<Tx>;
  /** Tabela de preço padrão da pessoa: `undefined` = pessoa não existe; `listId` nulo = sem padrão. */
  partyDefaultPriceList(scope: PricingScope, partyId: string): Promise<{ party: ReachableParty; listId: string | null } | undefined>;
  /** FUSO-EMPRESA: fuso da empresa (o "hoje" do preço unitário sem data). Sem ele (memória), America/Sao_Paulo. */
  businessTimeZone?(scope: PricingScope): Promise<string>;
  transaction<T>(scope: PricingScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória (grava direto, dentro da unidade). */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

/** Item do catálogo → o que a resolução de preço precisa (kit "soma" usa o preço do kit). */
export function pricingItemOf(item: CatalogItem): PricingCatalogItem {
  return {
    id: item.id,
    type: item.type,
    salePriceCents: item.type === 'kit' ? kitPriceCents(item) : item.salePriceCents,
    ...(item.categoryId ? { categoryId: item.categoryId } : {}),
    variants: item.variants.map((variant) => ({ id: variant.id, ...(variant.salePriceCents === undefined ? {} : { salePriceCents: variant.salePriceCents }) })),
  };
}

/** Postgres: tudo na mesma transação da empresa (`withTenantScope`, RLS como dz23_app). */
export function postgresPricingApiBackend(database: DatabaseService): PricingApiBackend<DatabaseTransaction> {
  const catalog = new DrizzleCatalogRepository(database);
  return {
    pricing: new DrizzlePricingRepository(database),
    settings: new DrizzleSalesRepository(database),
    businessTimeZone: (scope) => database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)),
    sequences: new DrizzleDocumentSequenceRepository(),
    catalog: {
      async findItem(scope, itemId) {
        const item = isUuid(itemId) ? await catalog.get(scope, itemId) : null;
        return item ? pricingItemOf(item) : null;
      },
      async firstMissing(tx, scope, references) {
        if (references.categoryId !== undefined) {
          const found = isUuid(references.categoryId) ? await tx.execute(sql`
            SELECT 1 FROM public.catalog_categories
             WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${references.categoryId}::uuid AND deleted_at IS NULL
          `) : { rows: [] };
          if (found.rows.length === 0) return { field: 'category', categoryId: references.categoryId };
        }
        const items = references.items ?? [];
        for (const reference of items) {
          if (!isUuid(reference.itemId)) return { field: 'item', itemId: reference.itemId };
          if (reference.variantId !== undefined && !isUuid(reference.variantId)) return { field: 'variant', itemId: reference.itemId, variantId: reference.variantId };
        }
        if (items.length === 0) return null;
        // Um SELECT só para o lote (até 5 000 linhas): a referência vem como JSON, nada de SQL montado.
        const result = await tx.execute(sql`
          SELECT ref.item_id, ref.variant_id,
                 EXISTS (SELECT 1 FROM public.catalog_items i
                          WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
                            AND i.id = ref.item_id::uuid AND i.deleted_at IS NULL) AS item_ok,
                 (ref.variant_id IS NULL OR EXISTS (SELECT 1 FROM public.catalog_item_variants v
                          WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId}
                            AND v.item_id = ref.item_id::uuid AND v.id = ref.variant_id::uuid AND v.deleted_at IS NULL)) AS variant_ok
            FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(items.map((item) => ({ item_id: item.itemId, variant_id: item.variantId ?? null })))}::jsonb)
                 AS ref(item_id text, variant_id text)
        `);
        for (const row of result.rows as Array<{ item_id: string; variant_id: string | null; item_ok: boolean; variant_ok: boolean }>) {
          if (!row.item_ok) return { field: 'item', itemId: row.item_id };
          if (!row.variant_ok) return { field: 'variant', itemId: row.item_id, variantId: row.variant_id! };
        }
        return null;
      },
    },
    async partyDefaultPriceList(scope, partyId) {
      if (!isUuid(partyId)) return undefined;
      return database.withTenantScope(scope, async (tx) => {
        const result = await tx.execute(sql`
          SELECT id::text AS id, owner_id, roles, default_price_list_id::text AS list_id FROM public.parties
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${partyId}::uuid AND deleted_at IS NULL
        `);
        const row = result.rows[0] as { id: string; owner_id: string; roles: PartyRole[]; list_id: string | null } | undefined;
        return row ? { party: { id: row.id, ownerId: row.owner_id, roles: row.roles }, listId: row.list_id } : undefined;
      });
    },
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export type PricingAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
export type PricingContext = { scope: PricingScope; actorId: string; audit: PricingAuditWriter };

export type PricingApiErrorCode =
  | 'PRICING_ITEM_NOT_FOUND'
  | 'PRICING_VARIANT_NOT_FOUND'
  | 'PRICING_CATEGORY_NOT_FOUND'
  | 'PRICING_PARTY_NOT_FOUND'
  | 'PRICING_PATCH_EMPTY'
  | 'PRICING_IDEMPOTENCY_KEY_REUSED'
  | 'PRICE_LIST_CHANGED'
  | 'PRICE_LIST_VERSION_REQUIRED'
  | 'SALES_PRICE_MODE_LOCKED'
  | 'SALESPERSON_USER_NOT_MEMBER';

const PRICE_MODE_LOCKED = 'A cobrança de CBS e IBS por fora do preço ainda não está liberada. Até lá, vale o preço final.';
/** As duas escolhas da Reforma sempre ditas, também quando são o padrão. */
const withTaxChoices = (settings: SalesSettings) => ({ ...settings, priceTaxMode: settings.priceTaxMode ?? DEFAULT_PRICE_TAX_MODE, commissionTaxBase: settings.commissionTaxBase ?? DEFAULT_COMMISSION_TAX_BASE });

/** `{ code, message }` (+ `details`) com status HTTP, para o tratador de erros devolver como veio. */
export class PricingApiError extends Error {
  readonly expose = true;

  constructor(readonly statusCode: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PricingApiError';
  }
}

const STATUS: Readonly<Record<string, number>> = {
  PRICE_LIST_NOT_FOUND: 404,
  SALESPERSON_NOT_FOUND: 404,
  COMMISSION_RULE_NOT_FOUND: 404,
  PRICE_LIST_NAME_DUPLICATE: 409,
  PRICE_LIST_ITEM_DUPLICATE: 409,
  SALESPERSON_USER_DUPLICATE: 409,
  PRICING_ID_DUPLICATE: 409,
};

/** Erro do domínio (C1) ou da numeração (A3) → HTTP. Referência citada no corpo é 422. */
export function toPricingHttpError(error: unknown): unknown {
  if (error instanceof PricingError) return new PricingApiError(STATUS[error.code] ?? 422, error.code, error.message);
  if (error instanceof DocumentSequenceError) {
    return new PricingApiError(error.code === 'SEQUENCE_CANNOT_GO_BACK' ? 409 : 422, error.code, error.message);
  }
  return error;
}

function missingError(missing: MissingReference): PricingApiError {
  if (missing.field === 'category') {
    return new PricingApiError(422, 'PRICING_CATEGORY_NOT_FOUND', 'Categoria não encontrada no catálogo desta empresa (ou foi excluída). Escolha uma categoria da lista.', { categoryId: missing.categoryId });
  }
  if (missing.field === 'variant') {
    return new PricingApiError(422, 'PRICING_VARIANT_NOT_FOUND', 'Essa variação não existe neste item (ou foi excluída). Escolha uma variação do próprio item ou nenhuma.', { itemId: missing.itemId, variantId: missing.variantId });
  }
  return new PricingApiError(422, 'PRICING_ITEM_NOT_FOUND', 'Item não encontrado no catálogo desta empresa (ou foi excluído). Escolha um item da lista.', { itemId: missing.itemId });
}

/** Id derivado de empresa + pessoa + tipo + chave (UUID versão 8): repetir a chave devolve o mesmo registro. */
export function idempotentPricingId(scope: PricingScope, actorId: string, kind: string, idempotencyKey: string): string {
  // HKDF-SHA256 (16 bytes), como em idempotentPartyId: derivação determinística, não hash de senha.
  const material = `f2-c3:${kind}\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${actorId}\u0000${idempotencyKey}`;
  const hex = Buffer.from(hkdfSync('sha256', material, 'dz23:pricing-id:v1', '', 16)).toString('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type SalesSettingsView = SalesSettings & { priceTaxMode: PriceTaxMode; commissionTaxBase: CommissionTaxBase; nextNumbers: Record<DocumentSequenceKind, number> };
export type SalesSettingsCommand = SalesSettingsPatch & { nextNumbers?: Partial<Record<DocumentSequenceKind, number>> };

function snapshot<T extends object>(value: T): Record<string, unknown> {
  return { ...(value as Record<string, unknown>) };
}

export class PricingApiService<Tx = unknown> {
  private readonly sequenceService: DocumentSequenceService<Tx>;

  constructor(private readonly backend: PricingApiBackend<Tx>, private readonly options: { /** Sem ele, "somar na cobrança" fica fechado. */ priceTaxGuide?: (scope: PricingScope) => Promise<PriceTaxGuide> } = {}) {
    this.sequenceService = new DocumentSequenceService(backend.sequences);
  }

  /* ---------------------------------------- tabelas de preço ---------------------------------- */

  listPriceLists(scope: PricingScope, active?: boolean) {
    return this.backend.pricing.listPriceLists(scope, active === undefined ? {} : { active });
  }

  async getPriceList(scope: PricingScope, id: string): Promise<PriceList> {
    const list = await this.backend.pricing.getPriceList(scope, id);
    if (!list) throw toPricingHttpError(new PricingError('PRICE_LIST_NOT_FOUND'));
    return list;
  }

  async createPriceList(context: PricingContext, idempotencyKey: string, input: Omit<PriceListInput, 'id'>): Promise<{ priceList: PriceList; replayed: boolean }> {
    const id = idempotentPricingId(context.scope, context.actorId, 'price_list', idempotencyKey);
    const existing = await this.backend.pricing.getPriceList(context.scope, id);
    if (existing) return { priceList: existing, replayed: true };
    try {
      const priceList = await this.write(context, async (tx) => {
        await this.assertItems(tx, context.scope, input.items ?? []);
        const created = await this.backend.pricing.createPriceList(tx, context.scope, { ...input, id }, context.actorId);
        return { result: created, event: { action: 'pricing.price_list.create', resource: 'price_lists', recordId: created.id, summary: `Tabela de preço criada: ${created.name} (${created.items.length} itens)`, after: priceListAudit(created) } };
      });
      return { priceList, replayed: false };
    } catch (error) {
      if (error instanceof PricingApiError && error.code === 'PRICING_ID_DUPLICATE') {
        const winner = await this.backend.pricing.getPriceList(context.scope, id);
        if (winner) return { priceList: winner, replayed: true };
        throw new PricingApiError(409, 'PRICING_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada num registro que não existe mais. Recarregue a tela e envie de novo.');
      }
      throw error;
    }
  }

  /**
   * FIX-REV-E: o ajuste percentual (é o preço da tabela) só muda com a versão lida (400 sem ela); nos outros campos ela é conferida se
   * vier. Conferida com a tabela TRAVADA: mudou no meio → 409 e nada gravado.
   */
  async updatePriceList(context: PricingContext, id: string, input: PriceListPatch & { version?: string }): Promise<PriceList> {
    const { version, ...patch } = input;
    assertPatch(patch);
    if (version === undefined && patch.adjustmentBp !== undefined) throw versionRequired();
    return this.write(context, async (tx) => {
      assertVersion(await this.backend.pricing.lockPriceList(tx, context.scope, id), version, context.actorId);
      const { before, after } = await this.backend.pricing.updatePriceList(tx, context.scope, id, patch, context.actorId);
      return { result: after, event: { action: 'pricing.price_list.update', resource: 'price_lists', recordId: id, summary: `Tabela de preço alterada: ${after.name}`, before: priceListAudit(before), after: priceListAudit(after) } };
    });
  }

  /** FIX-REV-E: troca o conjunto inteiro, então a versão lida é obrigatória: sem ela, a segunda pessoa apagaria os preços da primeira. */
  async replacePriceListItems(context: PricingContext, id: string, items: readonly PriceListItem[], version?: string): Promise<PriceList> {
    if (version === undefined) throw versionRequired();
    return this.write(context, async (tx) => {
      const before = await this.backend.pricing.lockPriceList(tx, context.scope, id);
      assertVersion(before, version, context.actorId);
      await this.assertItems(tx, context.scope, items);
      const after = await this.backend.pricing.replacePriceListItems(tx, context.scope, id, items, context.actorId);
      return { result: after, event: { action: 'pricing.price_list.items', resource: 'price_lists', recordId: id, summary: `Itens da tabela ${after.name}: ${before.items.length} → ${after.items.length}`, before: { itemCount: before.items.length }, after: { itemCount: after.items.length } } };
    });
  }

  deletePriceList(context: PricingContext, id: string): Promise<void> {
    return this.write(context, async (tx) => {
      const before = await this.backend.pricing.getPriceList(context.scope, id, tx);
      if (!before) throw new PricingError('PRICE_LIST_NOT_FOUND');
      await this.backend.pricing.softDeletePriceList(tx, context.scope, id, context.actorId);
      return { result: undefined, event: { action: 'pricing.price_list.delete', resource: 'price_lists', recordId: id, summary: `Tabela de preço excluída: ${before.name}`, before: priceListAudit(before) } };
    });
  }

  /* ---------------------------------------- vendedores ---------------------------------------- */

  listSalespeople(scope: PricingScope, active?: boolean) {
    return this.backend.pricing.listSalespeople(scope, active === undefined ? {} : { active });
  }

  async getSalesperson(scope: PricingScope, id: string): Promise<Salesperson> {
    const person = await this.backend.pricing.getSalesperson(scope, id);
    if (!person) throw toPricingHttpError(new PricingError('SALESPERSON_NOT_FOUND'));
    return person;
  }

  findSalespersonByUserId(scope: PricingScope, userId: string) {
    return this.backend.pricing.findSalespersonByUserId(scope, userId);
  }

  async createSalesperson(context: PricingContext, idempotencyKey: string, input: Omit<SalespersonInput, 'id' | 'legacySource'>): Promise<{ salesperson: Salesperson; replayed: boolean }> {
    const id = idempotentPricingId(context.scope, context.actorId, 'salesperson', idempotencyKey);
    const existing = await this.backend.pricing.getSalesperson(context.scope, id);
    if (existing) return { salesperson: existing, replayed: true };
    try {
      const salesperson = await this.write(context, async (tx) => {
        const created = await this.backend.pricing.createSalesperson(tx, context.scope, { ...input, id }, context.actorId);
        return { result: created, event: { action: 'salesperson.create', resource: 'salespeople', recordId: created.id, summary: `Vendedor cadastrado: ${created.name}`, after: snapshot(created) } };
      });
      return { salesperson, replayed: false };
    } catch (error) {
      if (error instanceof PricingApiError && error.code === 'PRICING_ID_DUPLICATE') {
        const winner = await this.backend.pricing.getSalesperson(context.scope, id);
        if (winner) return { salesperson: winner, replayed: true };
      }
      throw error;
    }
  }

  updateSalesperson(context: PricingContext, id: string, patch: SalespersonPatch): Promise<Salesperson> {
    assertPatch(patch);
    return this.write(context, async (tx) => {
      const { before, after } = await this.backend.pricing.updateSalesperson(tx, context.scope, id, patch, context.actorId);
      return { result: after, event: { action: 'salesperson.update', resource: 'salespeople', recordId: id, summary: `Vendedor alterado: ${after.name}`, before: snapshot(before), after: snapshot(after) } };
    });
  }

  deleteSalesperson(context: PricingContext, id: string): Promise<void> {
    return this.write(context, async (tx) => {
      const before = await this.backend.pricing.getSalesperson(context.scope, id, tx);
      if (!before) throw new PricingError('SALESPERSON_NOT_FOUND');
      await this.backend.pricing.softDeleteSalesperson(tx, context.scope, id, context.actorId);
      return { result: undefined, event: { action: 'salesperson.delete', resource: 'salespeople', recordId: id, summary: `Vendedor excluído: ${before.name}`, before: snapshot(before) } };
    });
  }

  /* ---------------------------------------- regras de comissão -------------------------------- */

  listCommissionRules(scope: PricingScope, query: { active?: boolean; visibleToSalespersonIds?: readonly string[] }) {
    return this.backend.pricing.listCommissionRules(scope, query);
  }

  async getCommissionRule(scope: PricingScope, id: string): Promise<CommissionRule> {
    const rule = await this.backend.pricing.getCommissionRule(scope, id);
    if (!rule) throw toPricingHttpError(new PricingError('COMMISSION_RULE_NOT_FOUND'));
    return rule;
  }

  async createCommissionRule(context: PricingContext, idempotencyKey: string, input: Omit<CommissionRuleInput, 'id' | 'legacySource'>): Promise<{ rule: CommissionRule; replayed: boolean }> {
    const id = idempotentPricingId(context.scope, context.actorId, 'commission_rule', idempotencyKey);
    const existing = await this.backend.pricing.getCommissionRule(context.scope, id);
    if (existing) return { rule: existing, replayed: true };
    try {
      const rule = await this.write(context, async (tx) => {
        await this.assertRuleTarget(tx, context.scope, input);
        const created = await this.backend.pricing.createCommissionRule(tx, context.scope, { ...input, id }, context.actorId);
        return { result: created, event: { action: 'commission.rule.create', resource: 'commission_rules', recordId: created.id, summary: `Regra de comissão criada (${ruleLabel(created)})`, after: snapshot(created) } };
      });
      return { rule, replayed: false };
    } catch (error) {
      if (error instanceof PricingApiError && error.code === 'PRICING_ID_DUPLICATE') {
        const winner = await this.backend.pricing.getCommissionRule(context.scope, id);
        if (winner) return { rule: winner, replayed: true };
      }
      throw error;
    }
  }

  updateCommissionRule(context: PricingContext, id: string, patch: CommissionRulePatch): Promise<CommissionRule> {
    assertPatch(patch);
    return this.write(context, async (tx) => {
      const current = await this.backend.pricing.getCommissionRule(context.scope, id, tx);
      if (!current) throw new PricingError('COMMISSION_RULE_NOT_FOUND');
      // Só o alvo que MUDA é conferido (item/categoria já gravados não travam outra alteração).
      const itemId = patch.itemId === undefined ? undefined : patch.itemId ?? undefined;
      const categoryId = patch.categoryId === undefined ? undefined : patch.categoryId ?? undefined;
      await this.assertRuleTarget(tx, context.scope, {
        ...(itemId !== undefined && itemId !== current.itemId ? { itemId } : {}),
        ...(categoryId !== undefined && categoryId !== current.categoryId ? { categoryId } : {}),
      });
      const { before, after } = await this.backend.pricing.updateCommissionRule(tx, context.scope, id, patch, context.actorId);
      return { result: after, event: { action: 'commission.rule.update', resource: 'commission_rules', recordId: id, summary: `Regra de comissão alterada (${ruleLabel(after)})`, before: snapshot(before), after: snapshot(after) } };
    });
  }

  deleteCommissionRule(context: PricingContext, id: string): Promise<void> {
    return this.write(context, async (tx) => {
      const before = await this.backend.pricing.getCommissionRule(context.scope, id, tx);
      if (!before) throw new PricingError('COMMISSION_RULE_NOT_FOUND');
      await this.backend.pricing.softDeleteCommissionRule(tx, context.scope, id, context.actorId);
      return { result: undefined, event: { action: 'commission.rule.delete', resource: 'commission_rules', recordId: id, summary: `Regra de comissão excluída (${ruleLabel(before)})`, before: snapshot(before) } };
    });
  }

  /* ---------------------------------------- preço unitário ------------------------------------ */

  async unitPrice(scope: PricingScope, query: { itemId: string; variantId?: string; partyId?: string; priceListId?: string; on: string }, reaches?: PartyReach): Promise<{ unitPriceCents: number; source: UnitPriceSource; priceListId: string | null }> {
    const item = await this.backend.catalog.findItem(scope, query.itemId);
    if (!item) throw missingError({ field: 'item', itemId: query.itemId });
    let listId: string | null = query.priceListId ?? null;
    if (listId === null && query.partyId !== undefined) {
      const fromParty = await this.backend.partyDefaultPriceList(scope, query.partyId);
      if (fromParty === undefined || reaches?.(fromParty.party) === false) throw new PricingApiError(422, 'PRICING_PARTY_NOT_FOUND', 'Cliente não encontrado nesta empresa. Escolha um cliente da lista.', { partyId: query.partyId });
      listId = fromParty.listId;
    }
    const priceList = listId === null ? null : await this.backend.pricing.getPriceList(scope, listId);
    if (query.priceListId !== undefined && !priceList) throw toPricingHttpError(new PricingError('PRICE_LIST_NOT_FOUND'));
    try {
      const resolved = resolveUnitPrice({ item, ...(query.variantId ? { variantId: query.variantId } : {}), priceList, on: query.on });
      return { ...resolved, priceListId: priceList && resolved.source.startsWith('lista') ? priceList.id : null };
    } catch (error) {
      throw toPricingHttpError(error);
    }
  }

  /* ---------------------------------------- configurações de venda ---------------------------- */

  async getSettings(scope: PricingScope): Promise<SalesSettingsView> {
    return this.backend.transaction(scope, async (tx) => ({
      ...withTaxChoices(await this.backend.settings.getSettings(scope, tx)),
      nextNumbers: await this.nextNumbers(tx, scope),
    }));
  }

  /** R27-C6: o que a tela mostra antes da escolha do preço com ou sem CBS e IBS. */
  async priceTaxGuide(scope: PricingScope): Promise<PriceTaxGuide> {
    return this.options.priceTaxGuide?.(scope)
      ?? { applies: true, onTop: { available: false, reason: PRICE_MODE_LOCKED }, example: null, unchanged: { openQuotes: 0, contracts: 0, priceLists: 0 } };
  }

  /** R-F6-73: só os campos que a venda e o PDF usam, escolhidos um a um: campo novo nas configurações não vaza para cá. */
  async getSalesRules(scope: PricingScope): Promise<SalesRules> {
    const { maxDiscountBp, defaultValidityDays, quoteFooter, priceTaxMode } = await this.backend.transaction(scope, (tx) => this.backend.settings.getSettings(scope, tx));
    return { maxDiscountBp, defaultValidityDays, ...(quoteFooter !== undefined ? { quoteFooter } : {}), ...(priceTaxMode === 'sem' ? { priceTaxMode } : {}) };
  }

  async updateSettings(context: PricingContext, command: SalesSettingsCommand): Promise<SalesSettingsView> {
    const { nextNumbers = {}, ...patch } = command;
    if (Object.keys(patch).length === 0 && Object.keys(nextNumbers).length === 0) assertPatch({});
    const locked = patch.priceTaxMode === 'sem' ? (await this.priceTaxGuide(context.scope)).onTop.reason : null;
    return this.write(context, async (tx) => {
      const beforeNumbers = await this.nextNumbers(tx, context.scope);
      if (locked !== null && (await this.backend.settings.getSettings(context.scope, tx)).priceTaxMode !== 'sem') throw new PricingApiError(409, 'SALES_PRICE_MODE_LOCKED', locked);
      const settings = Object.keys(patch).length > 0
        ? await this.backend.settings.saveSettings(tx, context.scope, patch, context.actorId)
        : { before: await this.backend.settings.getSettings(context.scope, tx), after: await this.backend.settings.getSettings(context.scope, tx) };
      // Numeração só para frente (A3): menor que o próximo → 409 SEQUENCE_CANNOT_GO_BACK, nada gravado.
      for (const kind of DOCUMENT_SEQUENCE_KINDS) {
        const value = nextNumbers[kind];
        if (value !== undefined && value !== beforeNumbers[kind]) await this.sequenceService.setNext(tx, context.scope, kind, value);
      }
      const afterNumbers = await this.nextNumbers(tx, context.scope);
      const view: SalesSettingsView = { ...withTaxChoices(settings.after), nextNumbers: afterNumbers };
      return {
        result: view,
        event: {
          action: 'sales.settings.update',
          resource: 'sales_settings',
          recordId: context.scope.companyId,
          summary: 'Configurações de venda alteradas',
          before: { ...withTaxChoices(settings.before), nextNumbers: beforeNumbers },
          after: snapshot(view),
        },
      };
    });
  }

  private async nextNumbers(tx: Tx, scope: PricingScope): Promise<Record<DocumentSequenceKind, number>> {
    // F2-FIX6 (item 9): só exibição — leitura sem trava (`peekNext`), nunca `lockNext` (FOR UPDATE),
    // para o GET das configurações não esperar nem segurar a emissão de documentos.
    const entries = await Promise.all(DOCUMENT_SEQUENCE_KINDS.map(async (kind) => [kind, (await this.backend.sequences.peekNext(tx, scope, kind)) ?? 1] as const));
    return Object.fromEntries(entries) as Record<DocumentSequenceKind, number>;
  }

  /* ---------------------------------------- apoio --------------------------------------------- */

  private async assertItems(tx: Tx, scope: PricingScope, items: readonly ItemReference[]): Promise<void> {
    if (items.length === 0) return;
    const missing = await this.backend.catalog.firstMissing(tx, scope, { items });
    if (missing) throw missingError(missing);
  }

  private async assertRuleTarget(tx: Tx, scope: PricingScope, target: { itemId?: string | undefined; categoryId?: string | undefined }): Promise<void> {
    if (target.itemId === undefined && target.categoryId === undefined) return;
    const missing = await this.backend.catalog.firstMissing(tx, scope, {
      ...(target.itemId === undefined ? {} : { items: [{ itemId: target.itemId }] }),
      ...(target.categoryId === undefined ? {} : { categoryId: target.categoryId }),
    });
    if (missing) throw missingError(missing);
  }

  /** Transação da empresa + evento da trilha na mesma transação; erros do domínio viram HTTP. */
  private async write<T>(context: PricingContext, work: (tx: Tx) => Promise<{ result: T; event: Omit<AuditEvent, 'scope'> }>): Promise<T> {
    try {
      return await this.backend.transaction(context.scope, async (tx) => {
        const { result, event } = await work(tx);
        await context.audit({ ...event, scope: context.scope }, this.backend.auditTransaction(tx));
        return result;
      });
    } catch (error) {
      throw toPricingHttpError(error);
    }
  }
}

function assertPatch(patch: object): void {
  if (Object.keys(patch).length === 0) throw new PricingApiError(400, 'PRICING_PATCH_EMPTY', 'Nada para alterar: envie ao menos um campo.');
}

function versionRequired(): PricingApiError {
  return new PricingApiError(400, 'PRICE_LIST_VERSION_REQUIRED',
    'Para mudar os preços da tabela, envie a versão que você leu (ela vem em "version" ao abrir a tabela). '
      + 'Sem ela, a mudança poderia apagar os preços que outra pessoa acabou de salvar. Abra a tabela de novo e refaça a mudança.', { fields: ['version'] });
}

function assertVersion(current: PriceList, version: string | undefined, actorId: string): void {
  if (version === undefined || current.version === version) return;
  const { changedBy, who } = whoChanged(current.updatedBy, actorId, { feminine: true });
  const itemCount = current.items.length;
  const now = current.kind === 'percentual' ? `o ajuste é ${(current.adjustmentBp ?? 0) / 100}%`.replace('.', ',') : `ela tem ${itemCount} ${itemCount === 1 ? 'preço' : 'preços'}`;
  throw new PricingApiError(409, 'PRICE_LIST_CHANGED', `Esta tabela de preço mudou depois que você abriu a tela (${who}). Agora ${now}. ${NOTHING_SAVED}`, {
    changedBy,
    current: { version: current.version, itemCount, ...(current.adjustmentBp === undefined ? {} : { adjustmentBp: current.adjustmentBp }) },
  });
}

function priceListAudit(list: PriceList): Record<string, unknown> {
  const { items, version: _version, updatedBy: _updatedBy, ...header } = list;
  return { ...header, itemCount: items.length };
}

function ruleLabel(rule: CommissionRule): string {
  const target = rule.scope === 'item' ? `item ${rule.itemId}` : rule.scope === 'categoria' ? `categoria ${rule.categoryId}` : 'geral';
  return `${target}, ${rule.percentBp / 100}% sobre ${rule.base}`;
}
