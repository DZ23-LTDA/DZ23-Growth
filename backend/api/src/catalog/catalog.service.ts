import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { DEFAULT_BUSINESS_TIME_ZONE, businessToday } from '../../../shared/src/business-date.js';
import { formatFiscalCode, normalizeFiscalCode } from '../../../shared/src/fiscal-codes.js';
import { formatBRL } from '../../../shared/src/money.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { NOTHING_SAVED, whoChanged } from '../database/row-version.js';
import {
  PRICE_ADJUSTMENT_MAX_ITEMS,
  PRICE_ADJUSTMENT_TOKEN_TTL_MS,
  PriceAdjustmentError,
  assertPriceAdjustmentTokenFresh,
  buildPriceAdjustmentRows,
  priceAdjustmentIdempotencyHash,
  priceRowsHash,
  readPriceAdjustmentToken,
  signPriceAdjustmentToken,
} from '../routes/catalog/price-adjustment.js';
import { DrizzleCatalogRepository } from './catalog.repository.js';
import { CatalogError } from './catalog.errors.js';
import { mergeCatalogPatch } from './catalog-prepare.js';
import { CATALOG_LIMITS, catalogFiscalNotValidOnMessage, validateCatalogItem } from './catalog-rules.js';
import { InMemoryCatalogRepository } from './in-memory-catalog.repository.js';
import { PostgresInventoryControlReader, assertInventoryControlChange, inventoryControlChanged } from './inventory-control.js';

import type { FiscalCodeType } from '../../../shared/src/fiscal-codes.js';
import type { AuditEvent } from '../audit-trail/audit-trail.service.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PriceAdjustmentRequest, PriceAdjustmentRow } from '../routes/catalog/price-adjustment.js';
import type { InMemoryCatalogTransaction } from './in-memory-catalog.repository.js';
import type { InventoryControlReader } from './inventory-control.js';
import type {
  CatalogCategory,
  CatalogCategoryInput,
  CatalogFiscal,
  CatalogFiscalInput,
  CatalogIssue,
  CatalogItem,
  CatalogItemInput,
  CatalogItemPatch,
  CatalogListQuery,
  CatalogListResult,
  CatalogPriceWriter,
  CatalogRepository,
  CatalogScope,
} from './catalog.types.js';

/**
 * F2-B4: serviço do catálogo atrás da API (`/api/catalog/*`).
 *
 * - Cada escrita roda numa transação do escopo da empresa, com o evento da trilha na MESMA
 *   transação (falha da trilha desfaz a escrita).
 * - Códigos fiscais (NCM, CEST, NBS, cClassTrib) são conferidos contra as tabelas oficiais da A5, pela
 *   data do dia DA EMPRESA (fuso da empresa, F4-B6; nunca o dia do servidor): fora da tabela inteira
 *   (digitação) → 422 FISCAL_CODE_UNKNOWN; existe mas não vale na data → aceito com o aviso
 *   FISCAL_CODE_NOT_VALID_ON (a emissão é que bloqueia, na C3); tabela do tipo ainda não carregada →
 *   aceito com aviso FISCAL_CODES_UNVERIFIED. Na edição só o código que mudou é reconferido para o 422
 *   (o que já estava gravado não trava outra alteração); o aviso vale para todo código do item.
 * - Criação idempotente: a `idempotencyKey` vira o id do item (hash de empresa + pessoa + chave);
 *   repetir devolve o mesmo item, e duas requisições ao mesmo tempo esbarram na chave primária.
 * - Reajuste em lote: prévia assinada (sem estado no servidor) e aplicação que trava as linhas,
 *   confere o hash dos preços e grava num UPDATE só; a chave de idempotência da aplicação fica
 *   registrada no próprio evento da trilha (`catalog.price_adjustment`, record_id = hash da chave).
 *
 * Quem pode o quê (perfil de acesso) é decidido na rota, antes de chegar aqui.
 */

/** Transação + repositório + registro de reajustes: Postgres ou memória, com o mesmo contrato. */
export interface CatalogBackend<Tx = unknown> {
  readonly repository: CatalogRepository<Tx> & CatalogPriceWriter<Tx>;
  readonly ledger: PriceAdjustmentLedger<Tx>;
  transaction<T>(scope: CatalogScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para gravar a trilha junto; `undefined` em memória (grava direto, antes do fim). */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Fuso (nome IANA) da empresa: decide o "hoje" da conferência fiscal. Sem ele, America/Sao_Paulo. */
  businessTimeZone?(scope: CatalogScope): Promise<string>;
  /**
   * FIX-O11B: leitura do estoque do item para mudar "controla lote/validade" (ADR-0007 §2.7). O Postgres sempre tem; o
   * catálogo de memória sem estoque não tem (sem estoque, nada a conferir).
   */
  inventoryControl?: InventoryControlReader<Tx>;
}

/** Idempotência da aplicação do reajuste. */
export interface PriceAdjustmentLedger<Tx = unknown> {
  /** Serializa a chave na transação e devolve o resultado já aplicado com ela (ou null). */
  claim(tx: Tx, scope: CatalogScope, keyHash: string): Promise<{ updated: number } | null>;
  /** Depois de confirmar a transação (memória). No Postgres o evento da trilha já é o registro. */
  remember(scope: CatalogScope, keyHash: string, result: { updated: number }): void;
}

export const PRICE_ADJUSTMENT_AUDIT = { action: 'catalog.price_adjustment', resource: 'catalog_price_adjustments' } as const;

export function postgresCatalogBackend(database: DatabaseService, repository = new DrizzleCatalogRepository(database)): CatalogBackend<DatabaseTransaction> {
  return {
    repository,
    ledger: {
      async claim(tx, scope, keyHash) {
        await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${PRICE_ADJUSTMENT_AUDIT.action}:${scope.tenantId}:${scope.companyId}:${keyHash}`}, 0))`);
        const found = await tx.execute(sql`
          SELECT changes -> 'updatedCount' ->> 1 AS updated
            FROM public.audit_trail
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
             AND resource = ${PRICE_ADJUSTMENT_AUDIT.resource} AND record_id = ${keyHash} AND action = ${PRICE_ADJUSTMENT_AUDIT.action}
           LIMIT 1
        `);
        const row = found.rows[0] as { updated?: unknown } | undefined;
        if (!row) return null;
        const updated = Number(row.updated ?? 0);
        return { updated: Number.isSafeInteger(updated) ? updated : 0 };
      },
      remember() {},
    },
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    businessTimeZone: (scope) => database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)),
    inventoryControl: new PostgresInventoryControlReader(),
  };
}

export function inMemoryCatalogBackend(
  repository = new InMemoryCatalogRepository(),
  options: {
    businessTimeZone?: (scope: CatalogScope) => Promise<string>;
    /** FIX-O11B: estoque simulado do item (teste); sem ele, o item não tem estoque. */
    inventoryControl?: InventoryControlReader<InMemoryCatalogTransaction>;
  } = {},
): CatalogBackend<InMemoryCatalogTransaction> {
  const applied = new Map<string, { updated: number }>();
  const key = (scope: CatalogScope, keyHash: string) => JSON.stringify([scope.tenantId, scope.companyId, keyHash]);
  return {
    repository,
    ledger: {
      async claim(_tx, scope, keyHash) {
        return applied.get(key(scope, keyHash)) ?? null;
      },
      remember(scope, keyHash, result) {
        applied.set(key(scope, keyHash), { ...result });
      },
    },
    transaction: (_scope, work) => repository.transaction(work),
    auditTransaction: () => undefined,
    ...(options.businessTimeZone ? { businessTimeZone: options.businessTimeZone } : {}),
    ...(options.inventoryControl ? { inventoryControl: options.inventoryControl } : {}),
  };
}

/** O que o catálogo usa das tabelas fiscais (FiscalReferenceService da A5/B6 atende). */
export interface CatalogFiscalChecker {
  hasTable(scope: { tenantId: string }, type: FiscalCodeType): Promise<boolean>;
  /** Código exato na data `on` (AAAA-MM-DD, dia da empresa); lança (404 FISCAL_CODE_NOT_FOUND) quando não está na tabela. */
  lookup(
    scope: { tenantId: string },
    input: { type: FiscalCodeType; code: string; on: string },
  ): Promise<{ code: string; description: string; valid: boolean; validFrom?: string; validTo?: string | null }>;
}

export type CatalogWarningCode = CatalogIssue['code'] | 'FISCAL_CODES_UNVERIFIED' | 'FISCAL_CODE_NOT_VALID_ON' | 'FISCAL_WARNINGS_UNAVAILABLE';

/** F2-FIX2: reconfere o acesso com o item TRAVADO na transação (lança para negar e desfazer). */
export type CatalogItemAuthorizer = (locked: CatalogItem) => void | Promise<void>;

export interface CatalogWarning {
  code: CatalogWarningCode;
  severity: 'warning';
  field?: string;
  message: string;
}

export type CatalogApiErrorCode = 'FISCAL_CODE_UNKNOWN' | 'CATALOG_FISCAL_UNAVAILABLE' | 'CATALOG_ITEM_CHANGED' | 'CATALOG_VERSION_REQUIRED';

/** Erro do serviço com status HTTP (`{ code, message }` com próxima ação; `details` para a tela). */
export class CatalogApiError extends Error {
  readonly expose = true;

  constructor(readonly code: CatalogApiErrorCode, message: string, readonly statusCode: number, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CatalogApiError';
  }
}

export type CatalogAuditWriter<Tx> = (events: readonly AuditEvent[], tx: Tx) => Promise<void>;

export interface CatalogContext<Tx> {
  scope: CatalogScope;
  actorId: string;
  audit: CatalogAuditWriter<Tx>;
}

export interface CatalogItemResult {
  item: CatalogItem;
  warnings: CatalogWarning[];
}

export interface PriceAdjustmentPreview {
  previewToken: string;
  rows: PriceAdjustmentRow[];
  count: number;
  expiresAt: string;
}

type FiscalField = 'ncm' | 'cest' | 'nbs' | 'cClassTrib' | 'cTribNac';

const FISCAL_FIELDS: ReadonlyArray<{ field: FiscalField; type: FiscalCodeType; label: string }> = [
  { field: 'ncm', type: 'ncm', label: 'NCM' },
  { field: 'cest', type: 'cest', label: 'CEST' },
  { field: 'nbs', type: 'nbs', label: 'NBS' },
  { field: 'cClassTrib', type: 'cclasstrib', label: 'cClassTrib' },
  { field: 'cTribNac', type: 'ctribnac', label: 'código de tributação nacional (cTribNac)' },
];

const UNVERIFIED_MESSAGE = 'A tabela oficial deste código ainda não foi carregada: conferimos só o formato. Revise quando a tabela estiver disponível.';
const WARNINGS_UNAVAILABLE_MESSAGE = 'Item salvo. Não deu para conferir agora os códigos fiscais nas tabelas oficiais; abra o item de novo em instantes para ver os avisos.';

export interface CatalogServiceOptions<Tx> {
  backend: CatalogBackend<Tx>;
  fiscal: CatalogFiscalChecker;
  /** Segredo do servidor para assinar a prévia do reajuste (derivado de JWT_SECRET no plugin). */
  tokenSecret: string;
  now?: () => number;
}

export class CatalogService<Tx> {
  private readonly backend: CatalogBackend<Tx>;
  private readonly fiscal: CatalogFiscalChecker;
  private readonly tokenSecret: string;
  private readonly now: () => number;

  constructor(options: CatalogServiceOptions<Tx>) {
    this.backend = options.backend;
    this.fiscal = options.fiscal;
    this.tokenSecret = options.tokenSecret;
    this.now = options.now ?? (() => Date.now());
  }

  private get repository(): CatalogRepository<Tx> & CatalogPriceWriter<Tx> {
    return this.backend.repository;
  }

  list(scope: CatalogScope, query: CatalogListQuery): Promise<CatalogListResult> {
    return this.repository.list(scope, query);
  }

  async get(scope: CatalogScope, id: string): Promise<CatalogItem> {
    const item = await this.repository.get(scope, id);
    if (!item) throw new CatalogError('CATALOG_ITEM_NOT_FOUND');
    return item;
  }

  /**
   * Avisos do item gravado: regras (NCM_MISSING…) e códigos não conferidos (tabela vazia).
   * F2-FIX2: NUNCA lança. Roda depois do commit da escrita (e na leitura): se a tabela fiscal não
   * responder, a resposta segue 2xx com o aviso FISCAL_WARNINGS_UNAVAILABLE no lugar dos avisos
   * fiscais — escrita gravada nunca vira 503.
   */
  async warningsFor(scope: CatalogScope, item: CatalogItem): Promise<CatalogWarning[]> {
    const rules = validateCatalogItem(mergeCatalogPatch(item, {}))
      .filter((issue) => issue.severity === 'warning')
      .map((issue) => ({ code: issue.code, severity: 'warning' as const, ...(issue.field ? { field: issue.field } : {}), message: issue.message }));
    const fiscalWarnings: CatalogWarning[] = [];
    try {
      const on = await this.factDate(scope);
      for (const { field, type, label } of FISCAL_FIELDS) {
        const code = item.fiscal[field];
        if (code === undefined || normalizeFiscalCode(type, code) === null) continue;
        if (!(await this.fiscal.hasTable({ tenantId: scope.tenantId }, type))) {
          fiscalWarnings.push({ code: 'FISCAL_CODES_UNVERIFIED', severity: 'warning', field: `fiscal.${field}`, message: UNVERIFIED_MESSAGE });
          continue;
        }
        const found = await this.lookupOn(scope, type, code, on);
        if (found && found.valid) continue;
        fiscalWarnings.push({
          code: 'FISCAL_CODE_NOT_VALID_ON',
          severity: 'warning',
          field: `fiscal.${field}`,
          message: catalogFiscalNotValidOnMessage({
            label, code: formatFiscalCode(type, code), on, ...(found?.validFrom ? { validFrom: found.validFrom } : {}), ...(found ? { validTo: found.validTo ?? null } : {}),
          }),
        });
      }
    } catch {
      return [...rules, { code: 'FISCAL_WARNINGS_UNAVAILABLE', severity: 'warning', message: WARNINGS_UNAVAILABLE_MESSAGE }];
    }
    return [...rules, ...fiscalWarnings];
  }

  /**
   * Dia da empresa (fuso da empresa) em que o código precisa valer: o relógio do serviço no fuso dela, nunca o
   * dia do servidor. O catálogo não tem fato gerador; a emissão (C3) confere de novo pela data do documento.
   */
  private async factDate(scope: CatalogScope): Promise<string> {
    const timeZone = this.backend.businessTimeZone ? await this.backend.businessTimeZone(scope) : DEFAULT_BUSINESS_TIME_ZONE;
    return businessToday(new Date(this.now()), timeZone);
  }

  /** O código na tabela, na data; `null` quando não consta na tabela inteira (qualquer outra falha sobe). */
  private async lookupOn(scope: CatalogScope, type: FiscalCodeType, code: string, on: string) {
    try {
      return await this.fiscal.lookup({ tenantId: scope.tenantId }, { type, code, on });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'FISCAL_CODE_NOT_FOUND') return null;
      throw error;
    }
  }

  async create(ctx: CatalogContext<Tx>, input: CatalogItemInput, idempotencyKey: string): Promise<CatalogItemResult & { replayed: boolean }> {
    const id = idempotentItemId('catalog.item.create', ctx, idempotencyKey);
    const existing = await this.repository.get(ctx.scope, id);
    if (existing) return { item: existing, warnings: await this.warningsFor(ctx.scope, existing), replayed: true };
    const normalized = { ...input, fiscal: normalizeFiscalInput(input.fiscal) };
    await this.assertFiscalCodes(ctx.scope, normalized.fiscal, undefined);
    let item: CatalogItem;
    try {
      item = await this.backend.transaction(ctx.scope, async (tx) => {
        const created = await this.repository.create(tx, ctx.scope, normalized, ctx.actorId, { id });
        await ctx.audit([itemEvent('catalog.item.create', created, `Item cadastrado: ${created.name} (código ${created.sku}).`, undefined, created)], tx);
        return created;
      });
    } catch (error) {
      // Mesma chave ao mesmo tempo: a outra requisição gravou primeiro (chave primária).
      const raced = await this.repository.get(ctx.scope, id).catch(() => null);
      if (raced) return { item: raced, warnings: await this.warningsFor(ctx.scope, raced), replayed: true };
      throw error;
    }
    return { item, warnings: await this.warningsFor(ctx.scope, item), replayed: false };
  }

  /**
   * `authorize` (F2-FIX2): reconfere o perfil com o item travado, antes de gravar, na mesma transação.
   * FIX-REV-E: preço, custo, variações e kit só mudam com a versão que a pessoa leu (400 sem ela), conferida com o item TRAVADO: um
   * reajuste em massa no meio → 409 e nada gravado. Nos outros campos ela é conferida se vier.
   */
  async update(ctx: CatalogContext<Tx>, id: string, input: CatalogItemPatch & { version?: string }, authorize?: CatalogItemAuthorizer): Promise<CatalogItemResult> {
    const { version, ...patch } = input;
    const current = await this.get(ctx.scope, id);
    const priced = PRICED_FIELDS.filter((field) => patch[field] !== undefined);
    if (version === undefined && priced.length > 0) throw versionRequired();
    const normalized: CatalogItemPatch = patch.fiscal === undefined ? patch : { ...patch, fiscal: normalizeFiscalInput(patch.fiscal) };
    if (normalized.fiscal !== undefined) await this.assertFiscalCodes(ctx.scope, normalized.fiscal, current.fiscal);
    const touchesInventoryControl = normalized.tracksLots !== undefined || normalized.tracksExpiry !== undefined;
    const { after } = await this.backend.transaction(ctx.scope, async (tx) => {
      const locked = await this.repository.lock(tx, ctx.scope, id);
      if (authorize) await authorize(locked);
      if (version !== undefined && locked.version !== version) throw itemChanged(locked, ctx.actorId);
      if (touchesInventoryControl) await this.assertInventoryControl(tx, ctx.scope, locked, normalized);
      const changed = await this.repository.update(tx, ctx.scope, id, keepVariantCosts(locked, normalized), ctx.actorId);
      const summary = `Item alterado: ${changed.after.name} (código ${changed.after.sku})${inventoryControlSummary(changed.before, changed.after)}.`;
      await ctx.audit([itemEvent('catalog.item.update', changed.after, summary, changed.before, changed.after)], tx);
      return changed;
    });
    return { item: after, warnings: await this.warningsFor(ctx.scope, after) };
  }

  /**
   * FIX-O11B (ADR-0007 §2.7): mudar "controla lote/validade" com o item travado. Só confere o estoque quando a mudança é
   * válida pela regra do cadastro (produto; validade com lote) — a inválida segue para o 422 do repositório. Recusa → 409,
   * nada gravado (a transação volta, sem trilha).
   */
  private async assertInventoryControl(tx: Tx, scope: CatalogScope, locked: CatalogItem, patch: CatalogItemPatch): Promise<void> {
    const before = { tracksLots: locked.tracksLots, tracksExpiry: locked.tracksExpiry };
    const next = { tracksLots: patch.tracksLots ?? before.tracksLots, tracksExpiry: patch.tracksExpiry ?? before.tracksExpiry };
    if (!inventoryControlChanged(before, next)) return;
    if (locked.type !== 'produto' || (next.tracksExpiry && !next.tracksLots)) return;
    const reader = this.backend.inventoryControl;
    if (!reader) return;
    assertInventoryControlChange(before, next, await reader.read(tx, scope, locked.id));
  }

  /** `authorize` (F2-FIX2): reconfere o perfil com o item travado; a trilha grava o estado travado. */
  async remove(ctx: CatalogContext<Tx>, id: string, authorize?: CatalogItemAuthorizer): Promise<void> {
    await this.get(ctx.scope, id);
    await this.backend.transaction(ctx.scope, async (tx) => {
      const locked = await this.repository.lock(tx, ctx.scope, id);
      if (authorize) await authorize(locked);
      await this.repository.softDelete(tx, ctx.scope, id, ctx.actorId);
      await ctx.audit([itemEvent('catalog.item.delete', locked, `Item excluído: ${locked.name} (código ${locked.sku}).`, locked, undefined)], tx);
    });
  }

  /**
   * Cópia do item com nome "(cópia)", SKU livre (`-COPIA`, `-COPIA-2`…) no item e nas variações e
   * sem código de barras (GTIN é de um produto só). Com chave, repetir devolve a mesma cópia.
   */
  async duplicate(ctx: CatalogContext<Tx>, sourceId: string, idempotencyKey?: string): Promise<CatalogItemResult & { replayed: boolean }> {
    const source = await this.get(ctx.scope, sourceId);
    const id = idempotencyKey === undefined ? undefined : idempotentItemId(`catalog.item.duplicate:${source.id}`, ctx, idempotencyKey);
    if (id !== undefined) {
      const existing = await this.repository.get(ctx.scope, id);
      if (existing) return { item: existing, warnings: await this.warningsFor(ctx.scope, existing), replayed: true };
    }
    const input = mergeCatalogPatch(source, {});
    const copy: CatalogItemInput = {
      ...input,
      name: copyName(source.name),
      sku: await this.freeSku(ctx.scope, source.sku, new Set()),
      variants: [],
      isDemo: false,
    };
    delete copy.gtin;
    delete copy.importBatchId;
    const taken = new Set<string>([copy.sku.toLowerCase()]);
    for (const variant of source.variants) {
      const sku = await this.freeSku(ctx.scope, variant.sku, taken);
      taken.add(sku.toLowerCase());
      copy.variants!.push({
        attributes: { ...variant.attributes },
        sku,
        ...(variant.salePriceCents === undefined ? {} : { salePriceCents: variant.salePriceCents }),
        ...(variant.costPriceCents === undefined ? {} : { costPriceCents: variant.costPriceCents }),
        active: variant.active,
      });
    }
    try {
      const item = await this.backend.transaction(ctx.scope, async (tx) => {
        const created = await this.repository.create(tx, ctx.scope, copy, ctx.actorId, id === undefined ? {} : { id });
        await ctx.audit([itemEvent('catalog.item.duplicate', created, `Item duplicado de ${source.name} (código ${source.sku}): ${created.name} (código ${created.sku}).`, undefined, created)], tx);
        return created;
      });
      return { item, warnings: await this.warningsFor(ctx.scope, item), replayed: false };
    } catch (error) {
      if (id !== undefined) {
        const raced = await this.repository.get(ctx.scope, id).catch(() => null);
        if (raced) return { item: raced, warnings: await this.warningsFor(ctx.scope, raced), replayed: true };
      }
      throw error;
    }
  }

  listCategories(scope: CatalogScope): Promise<CatalogCategory[]> {
    return this.repository.listCategories(scope);
  }

  createCategory(ctx: CatalogContext<Tx>, input: CatalogCategoryInput): Promise<CatalogCategory> {
    return this.backend.transaction(ctx.scope, async (tx) => {
      const category = await this.repository.createCategory(tx, ctx.scope, input, ctx.actorId);
      await ctx.audit([categoryEvent('catalog.category.create', category, `Categoria criada: ${category.name}.`, undefined, category)], tx);
      return category;
    });
  }

  updateCategory(ctx: CatalogContext<Tx>, id: string, patch: Partial<CatalogCategoryInput>): Promise<CatalogCategory> {
    return this.backend.transaction(ctx.scope, async (tx) => {
      const { before, after } = await this.repository.updateCategory(tx, ctx.scope, id, patch, ctx.actorId);
      await ctx.audit([categoryEvent('catalog.category.update', after, `Categoria alterada: ${after.name}.`, before, after)], tx);
      return after;
    });
  }

  async deleteCategory(ctx: CatalogContext<Tx>, id: string): Promise<void> {
    const category = (await this.repository.listCategories(ctx.scope)).find((candidate) => candidate.id === id);
    if (!category) throw new CatalogError('CATEGORY_NOT_FOUND');
    await this.backend.transaction(ctx.scope, async (tx) => {
      await this.repository.softDeleteCategory(tx, ctx.scope, id, ctx.actorId);
      await ctx.audit([categoryEvent('catalog.category.delete', category, `Categoria excluída: ${category.name}.`, category, undefined)], tx);
    });
  }

  /** Prévia: nada muda; devolve as linhas (antes/depois) e o token que a aplicação exige. */
  async previewPriceAdjustment(ctx: Omit<CatalogContext<Tx>, 'audit'>, request: PriceAdjustmentRequest): Promise<PriceAdjustmentPreview> {
    const targets = await this.backend.transaction(ctx.scope, (tx) => this.repository.listPriceTargets(tx, ctx.scope, request.filter, { limit: PRICE_ADJUSTMENT_MAX_ITEMS + 1 }));
    const rows = buildPriceAdjustmentRows(targets, request);
    const expiresAt = this.now() + PRICE_ADJUSTMENT_TOKEN_TTL_MS;
    const previewToken = signPriceAdjustmentToken({
      tenantId: ctx.scope.tenantId,
      companyId: ctx.scope.companyId,
      actorId: ctx.actorId,
      filter: request.filter,
      mode: request.mode,
      value: request.value,
      rounding: request.rounding,
      hash: priceRowsHash(rows),
      count: rows.length,
      expiresAt,
    }, this.tokenSecret);
    return { previewToken, rows, count: rows.length, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * Aplica a prévia. A mesma `idempotencyKey` devolve o mesmo resultado sem reaplicar; preço que
   * mudou desde a prévia → 409 PRICE_ADJUSTMENT_STALE e nada muda (a transação é desfeita).
   */
  async applyPriceAdjustment(ctx: CatalogContext<Tx>, input: { previewToken: string; idempotencyKey: string }): Promise<{ updated: number }> {
    const binding = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, actorId: ctx.actorId };
    // A chave da aplicação é por inquilino + empresa + PESSOA + chave do cliente (achado da auditoria).
    const keyHash = priceAdjustmentIdempotencyHash(binding, input.idempotencyKey);
    // Assinatura, empresa e pessoa do token conferidas ANTES de qualquer resposta, inclusive a repetição.
    const payload = readPriceAdjustmentToken(input.previewToken, this.tokenSecret, binding);
    const outcome = await this.backend.transaction(ctx.scope, async (tx) => {
      const previous = await this.backend.ledger.claim(tx, ctx.scope, keyHash);
      // Repetição já aplicada devolve o mesmo resultado mesmo depois dos 10 minutos da prévia.
      if (previous) return { result: previous, replayed: true };
      assertPriceAdjustmentTokenFresh(payload, this.now());
      const targets = await this.repository.listPriceTargets(tx, ctx.scope, payload.filter, { limit: PRICE_ADJUSTMENT_MAX_ITEMS + 1, lock: true });
      const adjustable = targets.filter((target) => !(target.type === 'kit' && target.kitPricing === 'soma'));
      if (priceRowsHash(adjustable.map((target) => ({ id: target.id, beforeCents: target.salePriceCents }))) !== payload.hash) {
        throw new PriceAdjustmentError('PRICE_ADJUSTMENT_STALE');
      }
      const changes = buildPriceAdjustmentRows(targets, payload).filter((row) => row.afterCents !== row.beforeCents);
      const updated = await this.repository.applySalePrices(tx, ctx.scope, changes, ctx.actorId);
      if (updated !== changes.length) throw new PriceAdjustmentError('PRICE_ADJUSTMENT_STALE');
      // F2-FIX2: kits "soma" que usam os itens reajustados acompanham, na mesma transação.
      const kits = await this.repository.recalculateSumKits(tx, ctx.scope, changes, ctx.actorId);
      const kitsSummary = kits === 0 ? '' : `; ${kits} ${kits === 1 ? 'kit' : 'kits'} "soma" recalculado${kits === 1 ? '' : 's'}`;
      const filterSummary = {
        ...(payload.filter.categoryId ? { categoryId: payload.filter.categoryId } : {}),
        ...(payload.filter.type ? { type: payload.filter.type } : {}),
        ...(payload.filter.itemIds ? { selectedItems: payload.filter.itemIds.length } : {}),
      };
      await ctx.audit([{
        action: PRICE_ADJUSTMENT_AUDIT.action,
        resource: PRICE_ADJUSTMENT_AUDIT.resource,
        recordId: keyHash,
        summary: `Reajuste de preço em lote: ${updated} ${updated === 1 ? 'item' : 'itens'} (${describeRule(payload)})${kitsSummary}.`,
        after: { updatedCount: updated, kitsRecalculated: kits, mode: payload.mode, value: payload.value, rounding: payload.rounding, filter: filterSummary },
      }], tx);
      return { result: { updated }, replayed: false };
    });
    if (!outcome.replayed) this.backend.ledger.remember(ctx.scope, keyHash, outcome.result);
    return { updated: outcome.result.updated };
  }

  private async hasTable(scope: CatalogScope, type: FiscalCodeType): Promise<boolean> {
    try {
      return await this.fiscal.hasTable({ tenantId: scope.tenantId }, type);
    } catch {
      throw fiscalUnavailable();
    }
  }

  /**
   * Confere na tabela oficial cada código que veio (e, na edição, que mudou). Formato errado não é
   * consultado: a regra do catálogo recusa com FISCAL_FORMAT_INVALID. Só o código que NÃO consta na tabela
   * inteira (digitação) recusa; o que existe mas não vale na data do dia da empresa grava e vira o aviso
   * FISCAL_CODE_NOT_VALID_ON (F4-B6; a emissão bloqueia, não o cadastro).
   */
  private async assertFiscalCodes(scope: CatalogScope, fiscal: CatalogFiscalInput | undefined, before: CatalogFiscal | undefined): Promise<void> {
    if (!fiscal) return;
    const unknown: Array<{ field: string; code: string; label: string; type: FiscalCodeType }> = [];
    let on: string | undefined;
    for (const { field, type, label } of FISCAL_FIELDS) {
      const code = fiscal[field];
      if (code === undefined || normalizeFiscalCode(type, code) === null) continue;
      if (before && before[field] === code) continue;
      if (!(await this.hasTable(scope, type))) continue;
      let found: unknown;
      try {
        on ??= await this.factDate(scope);
        found = await this.lookupOn(scope, type, code, on);
      } catch {
        throw fiscalUnavailable();
      }
      if (!found) unknown.push({ field: `fiscal.${field}`, code, label, type });
    }
    const first = unknown[0];
    if (!first) return;
    throw new CatalogApiError(
      'FISCAL_CODE_UNKNOWN',
      `O ${first.label} ${formatFiscalCode(first.type, first.code)} não está na tabela oficial. Confira os dígitos ou busque o código pela descrição.`,
      422,
      { fields: unknown.map(({ field, code }) => ({ field, code, reason: 'not_found' })) },
    );
  }

  /** `base-COPIA`, `base-COPIA-2`…: primeiro SKU livre na empresa (e fora de `taken`), até 60 caracteres. */
  private async freeSku(scope: CatalogScope, base: string, taken: ReadonlySet<string>): Promise<string> {
    for (let attempt = 1; attempt <= 100; attempt += 1) {
      const suffix = attempt === 1 ? '-COPIA' : `-COPIA-${attempt}`;
      const candidate = `${base.slice(0, CATALOG_LIMITS.sku - suffix.length)}${suffix}`;
      if (taken.has(candidate.toLowerCase())) continue;
      if (!(await this.repository.findBySku(scope, candidate))) return candidate;
    }
    throw new CatalogError('SKU_DUPLICATE', { details: { field: 'sku' } });
  }
}

/** Id do item criado com chave: hash de ação + empresa + pessoa + chave, no formato de UUID (v5). */
export function idempotentItemId(purpose: string, ctx: { scope: CatalogScope; actorId: string }, idempotencyKey: string): string {
  const bytes = createHash('sha256').update(`${purpose}\u0000${ctx.scope.tenantId}\u0000${ctx.scope.companyId}\u0000${ctx.actorId}\u0000${idempotencyKey}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Máscara oficial aceita na entrada; o catálogo grava só os dígitos. Formato errado segue como veio. */
function normalizeFiscalInput(fiscal: CatalogFiscalInput | undefined): CatalogFiscalInput {
  if (!fiscal) return {};
  const result: CatalogFiscalInput = { ...fiscal };
  for (const { field, type } of FISCAL_FIELDS) {
    const value = fiscal[field];
    if (typeof value !== 'string') continue;
    result[field] = normalizeFiscalCode(type, value) ?? value;
  }
  return result;
}

function copyName(name: string): string {
  const suffix = ' (cópia)';
  return `${name.slice(0, CATALOG_LIMITS.name - suffix.length)}${suffix}`;
}

function describeRule(rule: { mode: string; value: number; rounding: string }): string {
  const value = rule.mode === 'percentual' ? `${(rule.value / 100).toFixed(2).replace('.', ',')} %` : `${rule.value} centavos`;
  return `${rule.mode} ${value}, arredondamento ${rule.rounding}`;
}

function fiscalUnavailable(): CatalogApiError {
  return new CatalogApiError('CATALOG_FISCAL_UNAVAILABLE', 'Não foi possível conferir o código fiscal agora. Tente de novo em instantes.', 503);
}

/** Retrato do item para a trilha: só o que ajuda a entender a mudança (sem descrição longa). */
/** FIX-REV-E: o que carrega preço ou custo (as variações e o kit substituem o conjunto inteiro, com os preços dentro). */
/** FIX-REV-E: quem não vê custo recebe as variações sem ele (R-F5-08). Variação já gravada que volta sem custo mantém o que tem; antes, apagava. */
function keepVariantCosts(locked: CatalogItem, patch: CatalogItemPatch): CatalogItemPatch {
  if (patch.variants === undefined) return patch;
  const costs = new Map(locked.variants.map((variant) => [variant.id, variant.costPriceCents]));
  return {
    ...patch,
    variants: patch.variants.map((variant) => {
      const cost = variant.id === undefined ? undefined : costs.get(variant.id);
      return variant.costPriceCents === undefined && cost !== undefined ? { ...variant, costPriceCents: cost } : variant;
    }),
  };
}

const PRICED_FIELDS = ['salePriceCents', 'costPriceCents', 'variants', 'kit'] as const;

function versionRequired(): CatalogApiError {
  return new CatalogApiError('CATALOG_VERSION_REQUIRED',
    'Para mudar preço, custo, variações ou kit, envie a versão que você leu (ela vem em "version" ao abrir o item). '
      + 'Sem ela, a mudança poderia apagar um reajuste que acabou de ser feito. Abra o item de novo e refaça a mudança.', 400, { fields: ['version'] });
}

/** FIX-REV-E: 409 de quem salva sobre um item que já andou. Só depois de `authorize`; sem o custo, que nem todos podem ver. */
function itemChanged(current: CatalogItem, actorId: string): CatalogApiError {
  const { changedBy, who } = whoChanged(current.updatedBy, actorId);
  return new CatalogApiError('CATALOG_ITEM_CHANGED',
    `Este item mudou depois que você abriu a tela (${who}). O preço de venda agora é ${formatBRL(current.salePriceCents)}. ${NOTHING_SAVED}`, 409,
    { changedBy, current: { version: current.version, salePriceCents: current.salePriceCents } });
}

function itemSnapshot(item: CatalogItem): Record<string, unknown> {
  return {
    type: item.type,
    format: item.format,
    name: item.name,
    sku: item.sku,
    unit: item.unit,
    salePriceCents: item.salePriceCents,
    costPriceCents: item.costPriceCents ?? null,
    categoryId: item.categoryId ?? null,
    active: item.active,
    tracksLots: item.tracksLots,
    tracksExpiry: item.tracksExpiry,
    ncm: item.fiscal.ncm ?? null,
    cest: item.fiscal.cest ?? null,
    nbs: item.fiscal.nbs ?? null,
    cClassTrib: item.fiscal.cClassTrib ?? null,
    serviceCodeLc116: item.fiscal.serviceCodeLc116 ?? null,
    cTribNac: item.fiscal.cTribNac ?? null,
    variants: item.variants.length,
    kitComponents: item.kit?.components.length ?? 0,
  };
}

/** FIX-O11B: o resumo da trilha diz quando o controle de lote/validade mudou (o antes e o depois vão no retrato). */
function inventoryControlSummary(before: CatalogItem, after: CatalogItem): string {
  const parts: string[] = [];
  if (before.tracksLots !== after.tracksLots) parts.push(`controle de lote ${after.tracksLots ? 'ligado' : 'desligado'}`);
  if (before.tracksExpiry !== after.tracksExpiry) parts.push(`controle de validade ${after.tracksExpiry ? 'ligado' : 'desligado'}`);
  return parts.length === 0 ? '' : `; ${parts.join(', ')}`;
}

function itemEvent(action: string, item: CatalogItem, summary: string, before: CatalogItem | undefined, after: CatalogItem | undefined): AuditEvent {
  return {
    action,
    resource: 'catalog_items',
    recordId: item.id,
    summary,
    ...(before ? { before: itemSnapshot(before) } : {}),
    ...(after ? { after: itemSnapshot(after) } : {}),
  };
}

function categoryEvent(action: string, category: CatalogCategory, summary: string, before: CatalogCategory | undefined, after: CatalogCategory | undefined): AuditEvent {
  const snapshot = (value: CatalogCategory) => ({ name: value.name, parentId: value.parentId ?? null });
  return {
    action,
    resource: 'catalog_categories',
    recordId: category.id,
    summary,
    ...(before ? { before: snapshot(before) } : {}),
    ...(after ? { after: snapshot(after) } : {}),
  };
}
