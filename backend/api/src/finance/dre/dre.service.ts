import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { assertSafeCents } from '../../../../shared/src/money.js';

import { NET_REVENUE_SINCE, netRevenuePeriod } from '../../reports/library/sales-taxes.reader.js';
import { DEFAULT_DRE_LINES, defaultDreLayoutId } from './default-layout.js';
import { buildDreReport, validateLayout, withReformCredits, withSaleTaxes } from './dre-layout.js';
import { DrizzleDreRepository, InMemoryDreRepository, isDreUuid, translateDreError } from './dre.repository.js';
import { DreError, MAX_DRE_LAYOUT_NAME, dreDateRange, dreMonths } from './dre.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../ledger/ledger.repository.js';
import type { FinanceSetupRepository } from '../setup/setup.repository.js';
import type { DreRepository } from './dre.repository.js';
import type { DreBasis, DreLayout, DreLineDraft, DreReport, DreVisibility, FinanceScope } from './dre.types.js';

/**
 * F3-B7: DRE por competência e por caixa e os modelos (layouts) do DRE gerencial.
 *
 * - `report`: lê o razão na base pedida (só o que a pessoa enxerga), aplica o modelo (o pedido ou o
 *   padrão da empresa) e confere o resultado com a soma do razão (`ledgerCheck.differenceCents`).
 *   Perfil restrito (centro de custo; no caixa, também conta) → `partial: true`. Por competência, na empresa inteira,
 *   as deduções levam também o ICMS, o PIS e a Cofins das notas de venda, menos o crédito das compras, que ainda não estão lançados (`saleTaxes`).
 * - Modelos: criar e duplicar são idempotentes (a `idempotencyKey` vira o id por HKDF; repetir devolve o
 *   mesmo, 200, sem nova trilha); editar troca nome, padrão e/ou a lista inteira de linhas; o padrão não
 *   é apagado nem desmarcado (marque outro como padrão). Toda escrita roda numa transação da empresa com
 *   o evento da trilha na MESMA transação (`finance.dre_layout.create|duplicate|update|delete`).
 * - Quem pode o quê e o escopo do perfil são decididos na rota (`plugins/finance-dre.ts`).
 */
export interface DreBackend<Tx = unknown> {
  readonly repository: DreRepository<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresDreBackend(database: DatabaseService): DreBackend<DatabaseTransaction> {
  return {
    repository: new DrizzleDreRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryDreBackend = DreBackend<unknown> & { readonly memory: { repository: InMemoryDreRepository } };

/** Memória: lê o razão e os cadastros em memória (B1/B2) e guarda os modelos. */
export function inMemoryDreBackend(options: { setup: FinanceSetupRepository<unknown>; ledger: FinanceLedgerRepository<unknown>; now?: () => Date }): InMemoryDreBackend {
  const repository = new InMemoryDreRepository(options);
  return { repository, transaction: async (_scope, work) => work(undefined), auditTransaction: () => undefined, memory: { repository } };
}

export type DreAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
export type DreContext = { scope: FinanceScope; actorId: string; audit: DreAuditWriter };

export interface DreReportInput { from: string; to: string; basis: DreBasis; layoutId?: string; costCenterIds?: readonly string[] }
export interface DreLayoutCreate { name: string; lines: readonly DreLineDraft[] }
export interface DreLayoutUpdate { name?: string; isDefault?: boolean; lines?: readonly DreLineDraft[] }
type Created<T> = { record: T; replayed: boolean };

const NO_SALE_TAXES = { notesCents: 0, purchaseCreditCents: 0, postedCents: 0 };
/** Desde quando os meses de antes do período contam no acerto da guia: um ano, sem passar do começo da regra. */
export function saleTaxesSince(fromDate: string): string {
  const since = `${Number(fromDate.slice(0, 4)) - 1}${fromDate.slice(4)}`;
  const start = since < NET_REVENUE_SINCE ? NET_REVENUE_SINCE : since;
  return start < fromDate ? start : fromDate;
}

const CREATE_ID_INFO = 'dz23:f3:dre-layout-create:v1';

/** Id do modelo criado (ou duplicado) com a chave: mesma empresa + pessoa + ação + chave → mesmo id. */
export function idempotentDreLayoutId(scope: FinanceScope, actorId: string, action: 'create' | 'duplicate', idempotencyKey: string): string {
  return deterministicUuid(CREATE_ID_INFO, [action, scope.tenantId, scope.companyId, actorId, idempotencyKey]);
}

function layoutAudit(layout: Pick<DreLayout, 'name' | 'isDefault'> & { lines: readonly Pick<DreLineDraft, 'key'>[] }): Record<string, unknown> {
  return { name: layout.name, isDefault: layout.isDefault, lines: layout.lines.length, keys: layout.lines.map((line) => line.key) };
}

const clean = (name: string) => name.trim();

export class DreService<Tx = unknown> {
  constructor(private readonly backend: DreBackend<Tx>) {}

  /* ---------------------------------------- relatório ---------------------------------------- */

  async report(scope: FinanceScope, visibility: DreVisibility, input: DreReportInput): Promise<DreReport> {
    dreMonths(input.from, input.to);
    const { fromDate, toDate } = dreDateRange(input.from, input.to);
    const partial = visibility.costCenterIds !== 'all' || (input.basis === 'caixa' && visibility.bankAccountIds !== 'all');
    const units = visibility.businessUnitIds ?? [];
    return this.read(scope, async (tx) => {
      const layout = await this.layoutForReport(tx, scope, input.layoutId);
      const closed = await this.backend.repository.closedLayouts(tx, scope, input.layoutId);
      // Receita líquida: só por competência, e só na empresa inteira (a nota não se reparte por centro de custo).
      const applies = input.basis === 'competencia' && netRevenuePeriod({ from: fromDate, to: toDate }) !== null;
      const whole = !partial && input.costCenterIds === undefined;
      const since = applies && whole ? saleTaxesSince(fromDate) : fromDate;
      // Antes do período: só para a guia lançada num mês depois do da venda. A leitura do período vem por último: é ela que o relatório confere.
      const earlier = since < fromDate ? (await this.backend.repository.aggregate(tx, scope, { basis: input.basis, fromDate: since, toDate: fromDate, visibility })).rows.filter((row) => row.month < input.from) : [];
      const aggregate = await this.backend.repository.aggregate(tx, scope, {
        basis: input.basis, fromDate, toDate, visibility, ...(input.costCenterIds === undefined ? {} : { costCenterIds: input.costCenterIds }),
      });
      const categories = await this.backend.repository.categories(tx, scope);
      const facts = applies && whole ? await this.backend.repository.salesTaxes(tx, scope, { since, from: fromDate, to: toDate }, units) : null;
      const { rows: taxed, added, notesCents, purchaseCreditCents, postedCents } = facts ? withSaleTaxes(scope, input.from, [...earlier, ...aggregate.rows], facts, categories) : { rows: aggregate.rows, added: {}, ...NO_SALE_TAXES };
      const { rows, reformCreditCents } = withReformCredits(scope, input.from, taxed, facts?.reformCredits);
      const addedCents = Object.values(added).reduce((sum, cents) => assertSafeCents(sum + cents), 0);
      const report = buildDreReport({
        basis: input.basis, from: input.from, to: input.to, layoutId: layout.id, lines: layout.lines, closed, rows, categories,
        ledgerResultCents: assertSafeCents(aggregate.ledgerResultCents - addedCents + reformCreditCents), partial,
      });
      return applies ? { ...report, saleTaxes: { included: whole, addedCents, months: added, notesCents, purchaseCreditCents, ...(reformCreditCents === 0 ? {} : { reformCreditCents }), postedCents, salesWithoutNote: facts?.salesWithoutNote ?? 0, ...(whole && units !== 'all' ? { salesWithoutNoteByUnit: true as const } : {}) } } : report;
    });
  }

  /* ---------------------------------------- modelos ---------------------------------------- */

  listLayouts(scope: FinanceScope): Promise<DreLayout[]> {
    return this.read(scope, (tx) => this.backend.repository.listLayouts(tx, scope));
  }

  getLayout(scope: FinanceScope, id: string): Promise<DreLayout> {
    return this.read(scope, (tx) => this.findLayout(tx, scope, id));
  }

  async createLayout(context: DreContext, idempotencyKey: string, input: DreLayoutCreate): Promise<Created<DreLayout>> {
    const id = idempotentDreLayoutId(context.scope, context.actorId, 'create', idempotencyKey);
    return this.createOnce(context, id, async (tx) => {
      await this.assertLines(tx, context.scope, input.lines);
      await this.backend.repository.insertLayout(tx, context.scope, { id, name: clean(input.name), isDefault: false, lines: input.lines }, context.actorId);
      const created = await this.findLayout(tx, context.scope, id);
      return { result: created, event: { action: 'finance.dre_layout.create', resource: 'fin_dre_layouts', recordId: id,
        summary: `Modelo de DRE criado: ${created.name}`, after: layoutAudit(created) } };
    });
  }

  async duplicateLayout(context: DreContext, sourceId: string, input: { idempotencyKey: string; name?: string }): Promise<Created<DreLayout>> {
    const id = idempotentDreLayoutId(context.scope, context.actorId, 'duplicate', input.idempotencyKey);
    return this.createOnce(context, id, async (tx) => {
      const source = await this.findLayout(tx, context.scope, sourceId);
      const all = await this.backend.repository.listLayouts(tx, context.scope);
      const name = input.name === undefined ? copyName(source.name, all.map((layout) => layout.name)) : clean(input.name);
      const lines = source.lines.map(({ id: _id, position: _position, ...line }) => line);
      await this.backend.repository.insertLayout(tx, context.scope, { id, name, isDefault: false, lines }, context.actorId);
      const created = await this.findLayout(tx, context.scope, id);
      return { result: created, event: { action: 'finance.dre_layout.duplicate', resource: 'fin_dre_layouts', recordId: id,
        summary: `Modelo de DRE duplicado: ${source.name} → ${created.name}`, after: { ...layoutAudit(created), sourceId: source.id } } };
    });
  }

  updateLayout(context: DreContext, id: string, patch: DreLayoutUpdate): Promise<DreLayout> {
    if (patch.name === undefined && patch.isDefault === undefined && patch.lines === undefined) throw new DreError('DRE_LAYOUT_PATCH_EMPTY');
    return this.write(context, async (tx) => {
      const before = await this.findLayout(tx, context.scope, id);
      if (patch.isDefault === false && before.isDefault) throw new DreError('DRE_LAYOUT_DEFAULT_REQUIRED');
      if (patch.lines) await this.assertLines(tx, context.scope, patch.lines);
      await this.backend.repository.updateLayout(tx, context.scope, before.id, {
        ...(patch.name === undefined ? {} : { name: clean(patch.name) }),
        ...(patch.isDefault === undefined ? {} : { isDefault: patch.isDefault }),
        ...(patch.lines === undefined ? {} : { lines: patch.lines }),
      }, context.actorId);
      const after = await this.findLayout(tx, context.scope, before.id);
      return { result: after, event: { action: 'finance.dre_layout.update', resource: 'fin_dre_layouts', recordId: after.id,
        summary: `Modelo de DRE alterado: ${after.name}`, before: layoutAudit(before), after: layoutAudit(after) } };
    });
  }

  deleteLayout(context: DreContext, id: string): Promise<{ deleted: true }> {
    return this.write(context, async (tx) => {
      const before = await this.findLayout(tx, context.scope, id);
      if (before.isDefault) throw new DreError('DRE_LAYOUT_DEFAULT_LOCKED');
      if (!(await this.backend.repository.deleteLayout(tx, context.scope, before.id))) throw new DreError('DRE_LAYOUT_NOT_FOUND');
      return { result: { deleted: true as const }, event: { action: 'finance.dre_layout.delete', resource: 'fin_dre_layouts', recordId: before.id,
        summary: `Modelo de DRE apagado: ${before.name}`, before: layoutAudit(before) } };
    });
  }

  /* ---------------------------------------- apoio ---------------------------------------- */

  /** O modelo pedido (404 se não é desta empresa) ou o padrão; sem padrão gravado, o padrão do código. */
  private async layoutForReport(tx: Tx, scope: FinanceScope, layoutId: string | undefined): Promise<Pick<DreLayout, 'id'> & { lines: readonly DreLineDraft[] }> {
    if (layoutId !== undefined) return this.findLayout(tx, scope, layoutId);
    const layouts = await this.backend.repository.listLayouts(tx, scope);
    return layouts.find((layout) => layout.isDefault) ?? { id: defaultDreLayoutId(scope), lines: DEFAULT_DRE_LINES };
  }

  private async findLayout(tx: Tx, scope: FinanceScope, id: string): Promise<DreLayout> {
    const found = isDreUuid(id) ? await this.backend.repository.findLayout(tx, scope, id) : null;
    if (!found) throw new DreError('DRE_LAYOUT_NOT_FOUND');
    return found;
  }

  /** Layout válido (validateLayout) e categorias desta empresa. */
  private async assertLines(tx: Tx, scope: FinanceScope, lines: readonly DreLineDraft[]): Promise<void> {
    const validation = validateLayout(lines);
    if (!validation.ok) throw new DreError('DRE_LAYOUT_INVALID', { errors: validation.errors });
    const wanted = lines.flatMap((line) => line.categoryIds ?? []);
    if (wanted.length === 0) return;
    const known = new Set((await this.backend.repository.categories(tx, scope)).map((category) => category.id.toLowerCase()));
    if (wanted.some((id) => !isDreUuid(id) || !known.has(id.toLowerCase()))) throw new DreError('DRE_LAYOUT_CATEGORY_UNKNOWN');
  }

  private async createOnce(context: DreContext, id: string, create: (tx: Tx) => Promise<{ result: DreLayout; event: Omit<AuditEvent, 'scope'> }>): Promise<Created<DreLayout>> {
    const existing = await this.read(context.scope, (tx) => this.backend.repository.findLayout(tx, context.scope, id));
    if (existing) return { record: existing, replayed: true };
    try {
      return { record: await this.write(context, create), replayed: false };
    } catch (error) {
      // Corrida com o mesmo pedido: o segundo esbarra na chave primária e devolve o do primeiro.
      const winner = await this.read(context.scope, (tx) => this.backend.repository.findLayout(tx, context.scope, id)).catch(() => null);
      if (winner) return { record: winner, replayed: true };
      throw error;
    }
  }

  private async read<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      throw translateDreError(error);
    }
  }

  private async write<T>(context: DreContext, work: (tx: Tx) => Promise<{ result: T; event: Omit<AuditEvent, 'scope'> }>): Promise<T> {
    try {
      return await this.backend.transaction(context.scope, async (tx) => {
        const { result, event } = await work(tx);
        await context.audit({ ...event, scope: context.scope }, this.backend.auditTransaction(tx));
        return result;
      });
    } catch (error) {
      throw translateDreError(error);
    }
  }
}

/** "Cópia de X", "Cópia de X (2)"… — o primeiro nome livre na empresa (até 120 caracteres). */
export function copyName(source: string, taken: readonly string[]): string {
  const used = new Set(taken.map((name) => name.trim().toLowerCase()));
  const base = `Cópia de ${source}`;
  for (let index = 1; index < 1000; index += 1) {
    const suffix = index === 1 ? '' : ` (${index})`;
    const candidate = `${base.slice(0, MAX_DRE_LAYOUT_NAME - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  throw new DreError('DRE_LAYOUT_NAME_DUPLICATE');
}
