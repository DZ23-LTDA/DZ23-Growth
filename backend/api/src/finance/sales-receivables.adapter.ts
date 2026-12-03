import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { MoneyError, toCents } from '../../../shared/src/money.js';
import { SALES_LIMITS } from '../../../shared/src/sales.js';
import { SalesError } from '../sales/sales.errors.js';

import type { SalesDocument, SalesInstallment } from '../../../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { ReceivableStatus, ReceivablesPort, SaleReceivableStatus } from '../sales/sales.ports.js';
import type { SalesScope } from '../sales/sales.types.js';

/**
 * F2-C5: a venda confirmada vira contas a receber no recurso `finance` (o que o Financeiro já mostra),
 * uma por parcela, com vínculo em `sales_receivable_links` — o mesmo padrão idempotente do
 * `PosFinanceLedgerService` (chave do efeito). A F3 troca este adaptador pelo razão financeiro sem
 * tocar em vendas (`ReceivablesPort`, `sales/sales.ports.ts`).
 *
 * - Idempotência: a venda é travada (advisory lock da transação) e, se já tem vínculo, devolve os
 *   mesmos títulos — com a mesma chave ou outra. O banco garante o mesmo sob concorrência (únicos por
 *   venda+parcela e efeito+parcela).
 * - Escopo: a porta recebe só a transação da venda; a empresa é a da transação (`dz23.tenant_id` e
 *   `dz23.company_id`, as mesmas que o RLS usa).
 * - Quem grava: quem atualizou a venda por último na transação (`sales_documents.updated_by`, isto é,
 *   quem confirmou ou cancelou); sem isso, o dono da venda (criação) ou "sistema:vendas" (cancelamento).
 * - Cancelar muda para `cancelada` só as parcelas em aberto (ou vencidas) sem nada recebido; as pagas
 *   e as com recebimento parcial ficam e são contadas em `paid` (a C4 devolve 409 SALE_HAS_PAYMENTS).
 * - O título fica travado no Financeiro (valor, cliente, venda, parcela): `assertFinanceRecordChange`.
 */

export type SalesReceivablesErrorCode = 'RECEIVABLES_SALE_NOT_CONFIRMED' | 'RECEIVABLES_EFFECT_KEY_INVALID' | 'RECEIVABLES_SCOPE_MISSING';

const errorInfo: Record<SalesReceivablesErrorCode, { message: string; statusCode: number }> = {
  RECEIVABLES_SALE_NOT_CONFIRMED: {
    message: 'Só venda confirmada gera contas a receber. Confirme a venda antes.',
    statusCode: 409,
  },
  RECEIVABLES_EFFECT_KEY_INVALID: {
    message: 'Chave do efeito inválida (de 8 a 200 caracteres). Tente de novo pela venda.',
    statusCode: 422,
  },
  RECEIVABLES_SCOPE_MISSING: {
    message: 'Não foi possível identificar a empresa da operação. Entre de novo e tente outra vez.',
    statusCode: 500,
  },
};

export class SalesReceivablesError extends Error {
  readonly statusCode: number;

  constructor(readonly code: SalesReceivablesErrorCode) {
    super(errorInfo[code].message);
    this.name = 'SalesReceivablesError';
    this.statusCode = errorInfo[code].statusCode;
  }
}

/** Ligação de uma parcela da venda ao título `finance`. */
export interface SaleReceivableLink {
  saleId: string;
  installment: number;
  receivableId: string;
  effectKey: string;
}

/** Título `finance` como está gravado (`deleted` = apagado do Financeiro). */
export interface StoredReceivable {
  id: string;
  data: Record<string, unknown>;
  deleted: boolean;
}

export interface NewSaleReceivable {
  id: string;
  installment: number;
  data: Record<string, unknown>;
}

/**
 * Armazenamento dos títulos e vínculos. Escritas na transação de quem chama (a da venda); leituras
 * sem `tx` abrem o próprio escopo da empresa. Postgres: `DrizzleSalesReceivablesStore`; em memória:
 * `InMemorySalesReceivablesStore` (testes).
 */
export interface SalesReceivablesStore<Tx> {
  /** Empresa da transação (a mesma do RLS). */
  scopeOf(tx: Tx): Promise<SalesScope>;
  /** Serializa efeitos da mesma venda até o fim da transação. */
  lockSale(tx: Tx, scope: SalesScope, saleId: string): Promise<void>;
  /** Quem atualizou a venda por último (confirmou/cancelou), se a venda está gravada. */
  saleActor(tx: Tx, scope: SalesScope, saleId: string): Promise<string | undefined>;
  /** Vínculos da venda em ordem de parcela, com o título (ou `null` se sumiu); `tx` + `forUpdate` trava os títulos. */
  linkedReceivables(scope: SalesScope, saleId: string, tx?: Tx, forUpdate?: boolean): Promise<Array<{ link: SaleReceivableLink; receivable: StoredReceivable | null }>>;
  /** Grava os títulos e os vínculos (um por parcela). */
  insertReceivables(tx: Tx, scope: SalesScope, input: { saleId: string; effectKey: string; actorId: string; receivables: NewSaleReceivable[] }): Promise<void>;
  /** Regrava o `data` do título (cancelamento). */
  updateReceivable(tx: Tx, scope: SalesScope, id: string, data: Record<string, unknown>, actorId: string): Promise<void>;
  /** Títulos a receber da pessoa ainda não apagados (todas as situações); com `tx`, na transação de quem chama. */
  receivablesForParty(scope: SalesScope, partyId: string, tx?: Tx): Promise<StoredReceivable[]>;
}

/**
 * F2-FIX7: títulos a receber de UMA pessoa, para a ficha do cliente (`GET /api/parties/:id/receivables`).
 * `em_aberto` = aberta + vencida. A situação é a mesma da venda (`receivableStatusOf`: aberta vira
 * vencida pelo vencimento em São Paulo; desconhecida conta como aberta).
 */
export const PARTY_RECEIVABLE_FILTERS = ['aberta', 'vencida', 'paga', 'cancelada', 'em_aberto'] as const;
export type PartyReceivableFilter = (typeof PARTY_RECEIVABLE_FILTERS)[number];

export interface PartyReceivablesQuery {
  status?: PartyReceivableFilter;
  page: number;
  pageSize: number;
}

export interface PartyReceivable {
  id: string;
  description: string;
  amountCents: number;
  paidCents: number;
  /** Em aberto (valor − recebido) só para aberta/vencida; paga e cancelada: 0. */
  openCents: number;
  /** AAAA-MM-DD (São Paulo); null sem vencimento gravado. */
  dueDate: string | null;
  status: ReceivableStatus;
  origin: string | null;
  saleId: string | null;
  saleNumber: number | null;
  installment: number | null;
  installments: number | null;
}

export interface PartyReceivablesPage {
  items: PartyReceivable[];
  total: number;
}

/** Leitura dos títulos da pessoa (o adaptador real e a porta em memória dos testes). */
export interface PartyReceivablesReader {
  listForParty(scope: SalesScope, partyId: string, query: PartyReceivablesQuery): Promise<PartyReceivablesPage>;
}

/** Ordem da ficha: vencimento (sem vencimento por último), depois nº da venda, parcela e id. */
export function comparePartyReceivables(a: PartyReceivable, b: PartyReceivable): number {
  if (a.dueDate !== b.dueDate) {
    if (a.dueDate === null) return 1;
    if (b.dueDate === null) return -1;
    return a.dueDate < b.dueDate ? -1 : 1;
  }
  const bySale = (a.saleNumber ?? Number.MAX_SAFE_INTEGER) - (b.saleNumber ?? Number.MAX_SAFE_INTEGER);
  if (bySale !== 0) return bySale;
  const byInstallment = (a.installment ?? 0) - (b.installment ?? 0);
  if (byInstallment !== 0) return byInstallment;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Filtra, ordena e pagina (a mesma regra no adaptador real e na porta em memória). */
export function pagePartyReceivables(items: readonly PartyReceivable[], query: PartyReceivablesQuery): PartyReceivablesPage {
  const wanted = query.status === undefined ? null
    : query.status === 'em_aberto' ? new Set<ReceivableStatus>(['aberta', 'vencida']) : new Set<ReceivableStatus>([query.status]);
  const filtered = items.filter((item) => wanted === null || wanted.has(item.status)).sort(comparePartyReceivables);
  const start = (query.page - 1) * query.pageSize;
  return { items: filtered.slice(start, start + query.pageSize), total: filtered.length };
}

export interface SalesReceivablesOptions {
  now?: () => Date;
  /** Fuso do "hoje" para decidir vencida (padrão: America/Sao_Paulo). */
  timeZone?: string;
}

const EFFECT_KEY_MIN = 8;
const EFFECT_KEY_MAX = 200;
const CANCEL_ACTOR_FALLBACK = 'sistema:vendas';
const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

export class SalesReceivablesAdapter<Tx = DatabaseTransaction> implements ReceivablesPort<Tx>, PartyReceivablesReader {
  private readonly now: () => Date;
  private readonly timeZone: string;

  constructor(private readonly store: SalesReceivablesStore<Tx>, options: SalesReceivablesOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  }

  async createForSale(
    tx: Tx,
    input: { sale: SalesDocument; party: { id: string; name: string }; effectKey: string; actorId?: string },
  ): Promise<{ receivableIds: string[] }> {
    const { sale, party } = input;
    const effectKey = typeof input.effectKey === 'string' ? input.effectKey.trim() : '';
    if (effectKey.length < EFFECT_KEY_MIN || effectKey.length > EFFECT_KEY_MAX) throw new SalesReceivablesError('RECEIVABLES_EFFECT_KEY_INVALID');
    if (sale.kind !== 'venda' || sale.status !== 'confirmada') throw new SalesReceivablesError('RECEIVABLES_SALE_NOT_CONFIRMED');
    if (!isUuid(sale.id)) throw new SalesError('SALES_INVALID');
    assertInstallmentsMatch(sale);

    const scope = await this.store.scopeOf(tx);
    await this.store.lockSale(tx, scope, sale.id);
    const existing = await this.store.linkedReceivables(scope, sale.id, tx);
    if (existing.length > 0) return { receivableIds: existing.map((entry) => entry.link.receivableId) };

    const payable = [...sale.installments].filter((installment) => installment.amountCents > 0).sort((a, b) => a.number - b.number);
    if (payable.length === 0) return { receivableIds: [] };
    const actorId = input.actorId ?? await this.store.saleActor(tx, scope, sale.id) ?? sale.ownerId;
    const at = this.now().toISOString();
    const receivables = payable.map((installment) => ({
      id: randomUUID(),
      installment: installment.number,
      data: buildSaleReceivableData({ sale, party, installment, count: sale.installments.length, effectKey, at }),
    }));
    await this.store.insertReceivables(tx, scope, { saleId: sale.id, effectKey, actorId, receivables });
    return { receivableIds: receivables.map((receivable) => receivable.id) };
  }

  async cancelForSale(tx: Tx, input: { saleId: string; reason: string; actorId?: string }): Promise<{ cancelled: number; paid: number }> {
    if (!isUuid(input.saleId)) return { cancelled: 0, paid: 0 };
    const scope = await this.store.scopeOf(tx);
    await this.store.lockSale(tx, scope, input.saleId);
    const linked = await this.store.linkedReceivables(scope, input.saleId, tx, true);
    if (linked.length === 0) return { cancelled: 0, paid: 0 };
    const actorId = input.actorId ?? await this.store.saleActor(tx, scope, input.saleId) ?? CANCEL_ACTOR_FALLBACK;
    const at = this.now().toISOString();
    const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'sem motivo informado';
    let cancelled = 0;
    let paid = 0;
    for (const { receivable } of linked) {
      if (!receivable || receivable.deleted) continue;
      const status = storedStatus(receivable.data);
      if (status === 'cancelada') continue;
      if (status === 'paga' || paidCentsOf(receivable.data) > 0) {
        paid += 1;
        continue;
      }
      const events = Array.isArray(receivable.data.events) ? receivable.data.events : [];
      await this.store.updateReceivable(tx, scope, receivable.id, {
        ...receivable.data,
        status: 'cancelada',
        cancelledAt: at,
        events: [...events, { at, kind: 'status', message: `Venda cancelada: ${reason}` }],
      }, actorId);
      cancelled += 1;
    }
    return { cancelled, paid };
  }

  /**
   * F3-H3 (implementação provisória até a C1 levar os recebíveis ao razão): o novo dono vai para
   * `data.ownerId` dos títulos `finance` EM ABERTO da venda (aberta ou vencida, inclusive com
   * recebimento parcial), com um evento no histórico do título. Pago, cancelado, apagado ou já do novo
   * dono: fica. Quem grava é quem atualizou a venda por último na transação (a troca aprovada).
   */
  async transferOwner(tx: Tx, input: { saleId: string; ownerId: string; actorId?: string }): Promise<{ moved: number }> {
    const ownerId = typeof input.ownerId === 'string' ? input.ownerId.trim() : '';
    if (!isUuid(input.saleId) || !ownerId) return { moved: 0 };
    const scope = await this.store.scopeOf(tx);
    await this.store.lockSale(tx, scope, input.saleId);
    const linked = await this.store.linkedReceivables(scope, input.saleId, tx, true);
    if (linked.length === 0) return { moved: 0 };
    const actorId = input.actorId ?? await this.store.saleActor(tx, scope, input.saleId) ?? CANCEL_ACTOR_FALLBACK;
    const today = businessDate(this.now(), this.timeZone);
    const at = this.now().toISOString();
    let moved = 0;
    for (const { receivable } of linked) {
      if (!receivable || receivable.deleted) continue;
      const status = receivableStatusOf(receivable.data, today, this.timeZone);
      if (status !== 'aberta' && status !== 'vencida') continue;
      if (receivable.data.ownerId === ownerId) continue;
      const events = Array.isArray(receivable.data.events) ? receivable.data.events : [];
      await this.store.updateReceivable(tx, scope, receivable.id, {
        ...receivable.data,
        ownerId,
        events: [...events, { at, kind: 'owner', message: 'Dono da venda trocado: o título passou ao novo responsável' }],
      }, actorId);
      moved += 1;
    }
    return { moved };
  }

  async statusForSale(scope: SalesScope, saleId: string, tx?: Tx): Promise<SaleReceivableStatus[]> {
    if (!isUuid(saleId)) return [];
    const today = businessDate(this.now(), this.timeZone);
    const linked = await this.store.linkedReceivables(scope, saleId, tx);
    return linked.map(({ link, receivable }) => {
      const data = receivable?.data ?? {};
      const gone = !receivable || receivable.deleted;
      const status: ReceivableStatus = gone ? 'cancelada' : receivableStatusOf(data, today, this.timeZone);
      const amountCents = amountCentsOf(data);
      return {
        installment: link.installment,
        receivableId: link.receivableId,
        status,
        amountCents,
        paidCents: status === 'paga' ? (paidCentsOf(data) || amountCents) : paidCentsOf(data),
        dueDate: dueDateOf(data, this.timeZone),
      };
    });
  }

  async openAmountForParty(scope: SalesScope, partyId: string, tx?: Tx): Promise<number> {
    const records = await this.store.receivablesForParty(scope, partyId, tx);
    const today = businessDate(this.now(), this.timeZone);
    let open = 0;
    for (const record of records) {
      if (record.deleted || record.data.direction !== 'receber' || record.data.partyId !== partyId) continue;
      // F2-FIX3 (achado 5): a mesma regra da venda (`receivableStatusOf`): situação vazia ou
      // desconhecida conta como aberta; só paga e cancelada ficam fora do valor em aberto.
      const status = receivableStatusOf(record.data, today, this.timeZone);
      if (status !== 'aberta' && status !== 'vencida') continue;
      open += Math.max(0, amountCentsOf(record.data) - paidCentsOf(record.data));
    }
    return open;
  }

  /** F2-FIX7: títulos `finance` a receber da pessoa (não apagados), todas as origens, para a ficha. */
  async listForParty(scope: SalesScope, partyId: string, query: PartyReceivablesQuery): Promise<PartyReceivablesPage> {
    const records = await this.store.receivablesForParty(scope, partyId);
    const today = businessDate(this.now(), this.timeZone);
    const items: PartyReceivable[] = [];
    for (const record of records) {
      if (record.deleted || record.data.direction !== 'receber' || record.data.partyId !== partyId) continue;
      const status = receivableStatusOf(record.data, today, this.timeZone);
      const amountCents = amountCentsOf(record.data);
      const paidCents = status === 'paga' ? (paidCentsOf(record.data) || amountCents) : paidCentsOf(record.data);
      const rawDescription = typeof record.data.description === 'string' ? record.data.description.trim() : '';
      const rawOrigin = typeof record.data.origin === 'string' ? record.data.origin.trim() : '';
      items.push({
        id: record.id,
        description: rawDescription ? rawDescription.slice(0, 200) : 'Conta a receber',
        amountCents,
        paidCents,
        openCents: status === 'aberta' || status === 'vencida' ? Math.max(0, amountCents - paidCents) : 0,
        dueDate: dueDateOf(record.data, this.timeZone) || null,
        status,
        origin: rawOrigin ? rawOrigin.slice(0, 40) : null,
        saleId: isUuid(record.data.saleId) ? record.data.saleId : null,
        saleNumber: Number.isSafeInteger(record.data.saleNumber) ? record.data.saleNumber as number : null,
        installment: Number.isSafeInteger(record.data.installment) ? record.data.installment as number : null,
        installments: Number.isSafeInteger(record.data.installments) ? record.data.installments as number : null,
      });
    }
    return pagePartyReceivables(items, query);
  }
}

/** Monta o `data` do título `finance` de uma parcela da venda. */
export function buildSaleReceivableData(input: {
  sale: SalesDocument;
  party: { id: string; name: string };
  installment: SalesInstallment;
  count: number;
  effectKey: string;
  at: string;
}): Record<string, unknown> {
  const { sale, party, installment, count, effectKey, at } = input;
  const customer = typeof party.name === 'string' && party.name.trim() ? party.name.trim() : 'Cliente';
  return {
    direction: 'receber',
    customer,
    partyId: party.id,
    description: `Venda nº ${sale.number} · parcela ${installment.number}/${count}`,
    amount: installment.amountCents / 100,
    amountCents: installment.amountCents,
    dueAt: `${installment.dueDate}T12:00:00.000Z`,
    status: 'aberta',
    origin: 'venda',
    saleId: sale.id,
    saleNumber: sale.number,
    installment: installment.number,
    installments: count,
    paymentMethod: installment.method,
    ...(sale.costCenterId ? { costCenterId: sale.costCenterId } : {}),
    ...(sale.bankAccountId ? { bankAccountId: sale.bankAccountId } : {}),
    ...(sale.financeCategoryId ? { categoryId: sale.financeCategoryId } : {}),
    ownerId: sale.ownerId,
    effectKey,
    createdAt: at,
    events: [{ at, kind: 'created', message: `Conta a receber criada pela Venda nº ${sale.number}` }],
  };
}

/**
 * Situação do título para a venda: `paga`, `cancelada` e `vencida` como gravadas; `aberta` vira
 * `vencida` quando o vencimento (data no fuso de São Paulo) é anterior a `today` (AAAA-MM-DD).
 * Situação desconhecida conta como aberta.
 */
export function receivableStatusOf(data: Record<string, unknown>, today: string, timeZone = DEFAULT_TIME_ZONE): ReceivableStatus {
  const status = storedStatus(data);
  if (status === 'paga' || status === 'cancelada' || status === 'vencida') return status;
  const due = dueDateOf(data, timeZone);
  return due !== '' && due < today ? 'vencida' : 'aberta';
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function storedStatus(data: Record<string, unknown>): string {
  return typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
}

/**
 * F2-FIX6 (item 6): confere as parcelas ANTES de gravar, para nunca bater na unicidade "venda+parcela"
 * (500): quantidade até o limite, números de 1 a N sem repetir nem pular (em qualquer ordem), data
 * AAAA-MM-DD que existe, valor inteiro não negativo e soma igual ao total. Erro → 422.
 */
function assertInstallmentsMatch(sale: SalesDocument): void {
  const installments = Array.isArray(sale.installments) ? sale.installments : [];
  if (installments.length > SALES_LIMITS.maxInstallments) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  const numbers = new Set<number>();
  let sum = 0;
  for (const installment of installments) {
    if (!installment || typeof installment !== 'object'
      || !Number.isSafeInteger(installment.amountCents) || installment.amountCents < 0
      || !Number.isInteger(installment.number) || installment.number < 1 || installment.number > installments.length
      || numbers.has(installment.number) || !isRealDate(installment.dueDate)) {
      throw new SalesError('SALES_INSTALLMENTS_INVALID');
    }
    numbers.add(installment.number);
    sum += installment.amountCents;
  }
  if (sum !== sale.totals.totalCents) throw new SalesError('SALES_INSTALLMENTS_MISMATCH');
}

/** `AAAA-MM-DD` de um dia que existe (2027-02-30 não passa). */
function isRealDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function moneyCents(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  try {
    return toCents(value);
  } catch (error) {
    if (!(error instanceof MoneyError)) throw error;
    // Valor antigo com mais de 2 casas (lançamento legado): arredonda em texto, sem conta em float.
    const parsed = typeof value === 'number' ? value : Number(value.replace(',', '.'));
    if (!Number.isFinite(parsed)) return undefined;
    try {
      return toCents(parsed.toFixed(2));
    } catch {
      return undefined;
    }
  }
}

function amountCentsOf(data: Record<string, unknown>): number {
  if (Number.isSafeInteger(data.amountCents)) return data.amountCents as number;
  return moneyCents(data.amount) ?? 0;
}

function paidCentsOf(data: Record<string, unknown>): number {
  if (Number.isSafeInteger(data.paidAmountCents)) return data.paidAmountCents as number;
  return Math.max(0, moneyCents(data.paidAmount) ?? 0);
}

function dueDateOf(data: Record<string, unknown>, timeZone: string): string {
  const raw = typeof data.dueAt === 'string' ? data.dueAt.trim() : typeof data.dueDate === 'string' ? data.dueDate.trim() : '';
  if (/^\d{4}-\d{2}-\d{2}$/u.test(raw)) return raw;
  const parsed = new Date(raw);
  return raw && !Number.isNaN(parsed.getTime()) ? businessDate(parsed, timeZone) : '';
}

/** Data (AAAA-MM-DD) do instante no fuso informado. */
function businessDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/**
 * Postgres: títulos em `workspace_records` (recurso `finance`) e vínculos em
 * `sales_receivable_links`, sempre no escopo da empresa (RLS) e com tenant_id/company_id explícitos.
 */
export class DrizzleSalesReceivablesStore implements SalesReceivablesStore<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  async scopeOf(tx: DatabaseTransaction): Promise<SalesScope> {
    const result = await tx.execute(sql`
      SELECT pg_catalog.current_setting('dz23.tenant_id', true) AS tenant_id,
             pg_catalog.current_setting('dz23.company_id', true) AS company_id
    `);
    const row = result.rows[0] as { tenant_id?: unknown; company_id?: unknown } | undefined;
    const tenantId = typeof row?.tenant_id === 'string' ? row.tenant_id.trim() : '';
    const companyId = typeof row?.company_id === 'string' ? row.company_id.trim() : '';
    if (!tenantId || !companyId) throw new SalesReceivablesError('RECEIVABLES_SCOPE_MISSING');
    return { tenantId, companyId };
  }

  async lockSale(tx: DatabaseTransaction, scope: SalesScope, saleId: string): Promise<void> {
    await tx.execute(sql`
      SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`sales-receivables:${scope.tenantId}:${scope.companyId}:${saleId}`}, 0))
    `);
  }

  async saleActor(tx: DatabaseTransaction, scope: SalesScope, saleId: string): Promise<string | undefined> {
    const result = await tx.execute(sql`
      SELECT updated_by FROM public.sales_documents
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid
      LIMIT 1
    `);
    const actor = (result.rows[0] as { updated_by?: unknown } | undefined)?.updated_by;
    return typeof actor === 'string' && actor.trim() ? actor.trim() : undefined;
  }

  async linkedReceivables(scope: SalesScope, saleId: string, tx?: DatabaseTransaction, forUpdate = false) {
    const work = async (transaction: DatabaseTransaction) => {
      if (forUpdate) {
        // Trava os títulos (o vínculo não muda: o app nem tem UPDATE nele; a venda já está travada
        // pelo advisory lock). Trava ANTES de ler o `data`:
        // uma baixa concorrente no Financeiro espera, e a leitura abaixo já vê o valor confirmado.
        await transaction.execute(sql`
          SELECT r.id FROM public.workspace_records r
          JOIN public.sales_receivable_links l ON l.workspace_record_id = r.id
          WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.sale_id = ${saleId}::uuid
            AND r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId}
          FOR UPDATE OF r
        `);
      }
      const result = await transaction.execute(sql`
        SELECT l.sale_id::text AS sale_id, l.installment, l.workspace_record_id::text AS record_id, l.effect_key,
               r.id::text AS found_id, r.data, (r.deleted_at IS NOT NULL) AS deleted
        FROM public.sales_receivable_links l
        LEFT JOIN public.workspace_records r
          ON r.id = l.workspace_record_id
         AND r.tenant_id = l.tenant_id
         AND r.company_id = l.company_id
         AND r.resource = 'finance'
        WHERE l.tenant_id = ${scope.tenantId}
          AND l.company_id = ${scope.companyId}
          AND l.sale_id = ${saleId}::uuid
        ORDER BY l.installment
      `);
      return result.rows.map((raw) => {
        const row = raw as { sale_id: string; installment: number | string; record_id: string; effect_key: string; found_id: string | null; data: unknown; deleted: boolean | null };
        return {
          link: { saleId: row.sale_id, installment: Number(row.installment), receivableId: row.record_id, effectKey: row.effect_key },
          receivable: row.found_id ? { id: row.found_id, data: asRecord(row.data), deleted: row.deleted === true } : null,
        };
      });
    };
    return tx ? work(tx) : this.database.withTenantScope(scope, work);
  }

  async insertReceivables(
    tx: DatabaseTransaction,
    scope: SalesScope,
    input: { saleId: string; effectKey: string; actorId: string; receivables: NewSaleReceivable[] },
  ): Promise<void> {
    const now = new Date();
    for (const receivable of input.receivables) {
      await tx.execute(sql`
        INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
        VALUES (${receivable.id}::uuid, ${scope.tenantId}, ${scope.companyId}, 'finance', ${JSON.stringify(receivable.data)}::jsonb,
                ${input.actorId}, ${input.actorId}, ${now}, ${now})
      `);
      await tx.execute(sql`
        INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by, updated_by, created_at, updated_at)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${input.saleId}::uuid, ${receivable.installment}, ${receivable.id}::uuid,
                ${input.effectKey}, ${input.actorId}, ${input.actorId}, ${now}, ${now})
      `);
    }
  }

  async updateReceivable(tx: DatabaseTransaction, scope: SalesScope, id: string, data: Record<string, unknown>, actorId: string): Promise<void> {
    await tx.execute(sql`
      UPDATE public.workspace_records
      SET data = ${JSON.stringify(data)}::jsonb, updated_by = ${actorId}, updated_at = ${new Date()}
      WHERE id = ${id}::uuid AND tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
        AND resource = 'finance' AND deleted_at IS NULL
    `);
  }

  async receivablesForParty(scope: SalesScope, partyId: string, transaction?: DatabaseTransaction): Promise<StoredReceivable[]> {
    const work = async (tx: DatabaseTransaction) => {
      const result = await tx.execute(sql`
        SELECT id::text AS id, data
        FROM public.workspace_records
        WHERE tenant_id = ${scope.tenantId}
          AND company_id = ${scope.companyId}
          AND resource = 'finance'
          AND deleted_at IS NULL
          AND data ->> 'direction' = 'receber'
          AND data ->> 'partyId' = ${partyId}
      `);
      return result.rows.map((raw) => {
        const row = raw as { id: string; data: unknown };
        return { id: row.id, data: asRecord(row.data), deleted: false };
      });
    };
    return transaction ? work(transaction) : this.database.withTenantScope(scope, work);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/** Adaptador real para `app.ts` (C4 liga como `ReceivablesPort`). */
export function createSalesReceivablesAdapter(database: DatabaseService, options: SalesReceivablesOptions = {}): SalesReceivablesAdapter<DatabaseTransaction> {
  return new SalesReceivablesAdapter(new DrizzleSalesReceivablesStore(database), options);
}
