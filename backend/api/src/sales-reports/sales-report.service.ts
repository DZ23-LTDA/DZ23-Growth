import { agreedCentsOf } from '../../../shared/src/price-installments.js';
import { divideRoundHalfEven } from '../../../shared/src/rounding.js';
import { decideAccess } from '../access-control/access-policy.js';
import { statusForSales } from '../sales/sales.ports.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
import type { SalesDocument } from '../../../shared/src/sales.js';
import type { ReceivablesPort, SaleReceivableStatus } from '../sales/sales.ports.js';
import type { SalesDocumentSummary, SalesListQuery, SalesListResult, SalesScope } from '../sales/sales.types.js';

/**
 * F2-C8: relatório de vendas por período, agrupado por dia, mês, vendedor, cliente ou item, e
 * reconciliado com as contas a receber vinculadas (C5).
 *
 * Regras:
 * - Só venda `confirmada` entra; cancelada sai. Orçamento e pedido não são venda.
 * - Bruto = líquido + desconto do cabeçalho (itens já com o desconto da linha, + frete + outros);
 *   descontos = desconto do cabeçalho; líquido = total da venda. Assim bruto − descontos = líquido.
 * - R27-B6: venda é o preço combinado. O que soma por fora (CBS, IBS, IPI, ICMS-ST) é cobrado e repassado: não entra no bruto, no líquido, no
 *   ticket nem nos grupos; vem à parte em `taxesOnTopCents` (só quando há) e entra na conferência, porque o cliente deve o total com ele.
 * - Ticket médio = líquido ÷ quantidade, meio para cima (centavo inteiro).
 * - Recebíveis: soma das parcelas não canceladas das vendas do relatório (`statusForSale`). Em aberto
 *   = aberta/vencida, valor − recebido; recebido = o que já entrou. `differenceCents` = líquido (com o
 *   imposto por fora) − recebíveis e deve ser 0; diferente de 0 vai na resposta (a tela mostra o alerta), nunca some.
 * - "Só os seus" (vendedor): totais E grupos só com as vendas dele (`ownerIds`, filtrado no
 *   repositório, antes de somar). `groupBy=vendedor` mostra só a linha dele.
 * - Colunas de recebíveis só para quem vê TODOS os títulos a receber (`canSeeAllReceivables`); senão
 *   `null` + `restricted: true`, e o financeiro nem é lido.
 */

export const SALES_REPORT_GROUPS = ['dia', 'mes', 'vendedor', 'cliente', 'item'] as const;
export type SalesReportGroupBy = (typeof SALES_REPORT_GROUPS)[number];
export const SALES_REPORT_KINDS = ['venda'] as const;
export type SalesReportKind = (typeof SALES_REPORT_KINDS)[number];

/** Maior período de um relatório (dias, contando o primeiro e o último). */
export const SALES_REPORT_MAX_DAYS = 366;
/** Mais vendas que isto num período: 422 pedindo período menor (o relatório lê todas). */
export const SALES_REPORT_MAX_SALES = 10_000;
export const SALES_REPORT_SOURCE = 'vendas confirmadas + contas a receber vinculadas';
/** Leituras do financeiro em paralelo (uma por venda). */
const READS_IN_PARALLEL = 8;
const PAGE_SIZE = 200;
const NO_SALESPERSON_KEY = 'sem-vendedor';

export type SalesReportErrorCode = 'SALES_REPORT_PERIOD_INVALID' | 'SALES_REPORT_PERIOD_TOO_LONG' | 'SALES_REPORT_TOO_LARGE';

const ERROR_MESSAGES: Record<SalesReportErrorCode, string> = {
  SALES_REPORT_PERIOD_INVALID: 'A data inicial é depois da data final. Confira o período e tente de novo.',
  SALES_REPORT_PERIOD_TOO_LONG: `O período passa de ${SALES_REPORT_MAX_DAYS} dias. Escolha um período de até um ano.`,
  SALES_REPORT_TOO_LARGE: `O período tem mais de ${SALES_REPORT_MAX_SALES.toLocaleString('pt-BR')} vendas. Escolha um período menor.`,
};

/** `{ code, message }` com status HTTP; o tratador de erros da API devolve como veio. */
export class SalesReportError extends Error {
  readonly expose = true;
  readonly statusCode = 422;

  constructor(readonly code: SalesReportErrorCode, readonly details: Record<string, unknown> = {}) {
    super(ERROR_MESSAGES[code]);
    this.name = 'SalesReportError';
  }
}

export interface SalesReportQuery {
  /** AAAA-MM-DD (data de emissão da venda), inclusive. */
  from: string;
  to: string;
  groupBy: SalesReportGroupBy;
  kind: SalesReportKind;
}

export interface SalesReportViewer {
  /** "Só os seus": só vendas destes donos (lista vazia = nada). Ausente = todas. */
  ownerIds?: readonly string[];
  /** Vê todos os títulos a receber (sem "só os seus" e sem limite de conta/centro de custo). */
  canSeeReceivables: boolean;
}

export interface SalesReportTotals {
  count: number;
  grossCents: number;
  discountCents: number;
  netCents: number;
  averageTicketCents: number;
  /** Imposto somado por fora e cobrado do cliente nestas vendas; ausente quando não há. */
  taxesOnTopCents?: number;
  receivableOpenCents: number | null;
  receivedCents: number | null;
}

export interface SalesReportGroup {
  key: string;
  label: string;
  count: number;
  netCents: number;
}

export interface SalesReport {
  from: string;
  to: string;
  groupBy: SalesReportGroupBy;
  kind: SalesReportKind;
  totals: SalesReportTotals;
  groups: SalesReportGroup[];
  reconciliation: { salesNetCents: number; receivablesCents: number | null; differenceCents: number | null };
  /** As colunas de recebíveis vieram `null` por falta de acesso. */
  restricted: boolean;
  generatedAt: string;
  source: typeof SALES_REPORT_SOURCE;
}

/** O que o relatório lê de outros domínios (Postgres em produção; memória no app de teste). */
export interface SalesReportReaders {
  sales: {
    list(scope: SalesScope, query: SalesListQuery): Promise<SalesListResult>;
    get(scope: SalesScope, id: string): Promise<SalesDocument | null>;
    /** As leituras em lote existem em todo repositório do app; sem elas (leitor de um relatório só), um registro por vez. */
    getMany?(scope: SalesScope, ids: readonly string[]): Promise<ReadonlyMap<string, SalesDocument>>;
  };
  receivables: Pick<ReceivablesPort<unknown>, 'statusForSale' | 'statusForSales'>;
  parties: {
    get(scope: SalesScope, id: string): Promise<{ name: string } | null>;
    namesOf?(scope: SalesScope, ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  };
  salespeople: {
    getSalesperson(scope: SalesScope, id: string): Promise<{ name: string } | null>;
    salespersonNames?(scope: SalesScope, ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  };
  now?: () => Date;
}

/**
 * Vê os valores de TODOS os títulos a receber: dono do perfil, ou `finance_receivables.view` sem
 * "só os seus" e sem limite de conta bancária ou centro de custo. Qualquer outra coisa (acesso
 * malformado inclusive) nega: os totais do relatório misturam títulos de todas as contas.
 */
export function canSeeAllReceivables(actorId: string, access: EffectiveAccess): boolean {
  if (typeof access !== 'object' || access === null) return false;
  if (access.isOwner === true) return true;
  const grants: unknown[] = Array.isArray(access.grants) ? access.grants : [];
  // F2-FIX9: concessão malformada (nula, ações fora de lista, "só os seus" ausente) nega, sem estourar.
  if (!grants.every(isWellFormedGrant)) return false;
  if (!decideAccess(actorId, access, { resource: 'finance_receivables', action: 'view' }).allowed) return false;
  const free = (grants as EffectiveAccess['grants']).some((grant) => grant.resource === 'finance_receivables' && grant.actions.includes('view') && grant.ownOnly === false);
  const scopes = access.scopes;
  return free && typeof scopes === 'object' && scopes !== null && scopes.bankAccountIds === 'all' && scopes.costCenterIds === 'all';
}

/** Dias corridos de `from` até `to`, contando os dois. */
export function periodDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

function isWellFormedGrant(grant: unknown): boolean {
  if (typeof grant !== 'object' || grant === null) return false;
  const candidate = grant as { resource?: unknown; actions?: unknown; ownOnly?: unknown };
  return typeof candidate.resource === 'string' && Array.isArray(candidate.actions) && typeof candidate.ownOnly === 'boolean';
}

/** AAAA-MM-DD que existe no calendário (a rota já confere; aqui é a defesa do serviço). */
function isCalendarDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function assertReportPeriod(from: string, to: string): void {
  // F2-FIX9: data inválida virava NaN e passava pelo limite de 366 dias (NaN > 366 é false).
  if (!isCalendarDate(from) || !isCalendarDate(to)) throw new SalesReportError('SALES_REPORT_PERIOD_INVALID');
  if (to < from) throw new SalesReportError('SALES_REPORT_PERIOD_INVALID');
  if (periodDays(from, to) > SALES_REPORT_MAX_DAYS) throw new SalesReportError('SALES_REPORT_PERIOD_TOO_LONG', { maxDays: SALES_REPORT_MAX_DAYS });
}

/** F3-FIX9 (L-11): divisão de centavos sem float, NBR 5891 (empate → par; o sinal segue o da conta). Divisor 0 → 0. */
export function divideCentsNbr5891(cents: number, divisor: number): number {
  if (divisor === 0) return 0;
  const value = BigInt(cents);
  const by = BigInt(divisor);
  const negative = (value < 0n) !== (by < 0n);
  const quotient = divideRoundHalfEven(value < 0n ? -value : value, by < 0n ? -by : by);
  return quotient === 0n ? 0 : Number(negative ? -quotient : quotient);
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

function dayLabel(date: string): string {
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
}

function monthLabel(month: string): string {
  const [year, number] = month.split('-');
  return `${MONTHS[Number(number) - 1] ?? number} de ${year}`;
}

/** Em aberto da parcela (aberta ou vencida): valor − recebido, nunca negativo. */
export function openCentsOf(row: SaleReceivableStatus): number {
  return row.status === 'aberta' || row.status === 'vencida' ? Math.max(0, row.amountCents - row.paidCents) : 0;
}

/** Executa `work` para cada item com no máximo `limit` ao mesmo tempo, mantendo a ordem do resultado. */
export async function mapInBatches<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

type Bucket = { key: string; count: number; netCents: number; label?: string; sort: string };

export class SalesReportService {
  private readonly now: () => Date;

  constructor(private readonly readers: SalesReportReaders) {
    this.now = readers.now ?? (() => new Date());
  }

  async summary(scope: SalesScope, query: SalesReportQuery, viewer: SalesReportViewer): Promise<SalesReport> {
    assertReportPeriod(query.from, query.to);
    const sales = await this.confirmedSales(scope, query, viewer);

    let grossCents = 0;
    let discountCents = 0;
    let netCents = 0;
    let taxesOnTopCents = 0;
    for (const sale of sales) {
      const agreed = agreedCentsOf(sale.totals);
      netCents += agreed;
      taxesOnTopCents += sale.totals.totalCents - agreed;
      discountCents += sale.totals.discountCents;
      grossCents += agreed + sale.totals.discountCents;
    }

    let receivableOpenCents: number | null = null;
    let receivedCents: number | null = null;
    let receivablesCents: number | null = null;
    if (viewer.canSeeReceivables) {
      const statuses = [...(await statusForSales(this.readers.receivables, scope, sales.map((sale) => sale.id))).values()];
      receivableOpenCents = 0;
      receivedCents = 0;
      receivablesCents = 0;
      for (const row of statuses.flat()) {
        if (row.status === 'cancelada') continue;
        receivablesCents += row.amountCents;
        receivedCents += row.paidCents;
        receivableOpenCents += openCentsOf(row);
      }
    }

    return {
      from: query.from,
      to: query.to,
      groupBy: query.groupBy,
      kind: query.kind,
      totals: {
        count: sales.length,
        grossCents,
        discountCents,
        netCents,
        averageTicketCents: divideCentsNbr5891(netCents, sales.length),
        ...(taxesOnTopCents === 0 ? {} : { taxesOnTopCents }),
        receivableOpenCents,
        receivedCents,
      },
      groups: await this.groups(scope, query.groupBy, sales),
      reconciliation: {
        salesNetCents: netCents + taxesOnTopCents,
        receivablesCents,
        differenceCents: receivablesCents === null ? null : netCents + taxesOnTopCents - receivablesCents,
      },
      restricted: !viewer.canSeeReceivables,
      generatedAt: this.now().toISOString(),
      source: SALES_REPORT_SOURCE,
    };
  }

  /** Todas as vendas confirmadas do período (páginas de 200), sem repetir id se a lista mudar no meio. */
  private async confirmedSales(scope: SalesScope, query: SalesReportQuery, viewer: SalesReportViewer): Promise<SalesDocumentSummary[]> {
    if (viewer.ownerIds !== undefined && viewer.ownerIds.length === 0) return [];
    const base: SalesListQuery = {
      kind: query.kind,
      status: 'confirmada',
      issuedFrom: query.from,
      issuedTo: query.to,
      ...(viewer.ownerIds !== undefined ? { ownerIds: viewer.ownerIds } : {}),
      pageSize: PAGE_SIZE,
    };
    const byId = new Map<string, SalesDocumentSummary>();
    for (let page = 1; ; page += 1) {
      const result = await this.readers.sales.list(scope, { ...base, page });
      if (result.total > SALES_REPORT_MAX_SALES) throw new SalesReportError('SALES_REPORT_TOO_LARGE', { maxSales: SALES_REPORT_MAX_SALES });
      for (const sale of result.items) if (sale.kind === 'venda' && sale.status === 'confirmada') byId.set(sale.id, sale);
      if (result.items.length < PAGE_SIZE || page * PAGE_SIZE >= result.total) break;
    }
    return [...byId.values()];
  }

  private async groups(scope: SalesScope, groupBy: SalesReportGroupBy, sales: readonly SalesDocumentSummary[]): Promise<SalesReportGroup[]> {
    const buckets = new Map<string, Bucket>();
    const add = (key: string, netCents: number, sort: string, label?: string) => {
      const bucket = buckets.get(key) ?? { key, count: 0, netCents: 0, sort, ...(label !== undefined ? { label } : {}) };
      bucket.count += 1;
      bucket.netCents += netCents;
      if (label !== undefined) bucket.label = label;
      buckets.set(key, bucket);
    };

    if (groupBy === 'item') {
      const reader = this.readers.sales;
      const documents = reader.getMany ? (await reader.getMany(scope, sales.map((sale) => sale.id))).values()
        : await mapInBatches(sales, READS_IN_PARALLEL, (sale) => reader.get(scope, sale.id));
      for (const doc of documents) {
        if (!doc) continue;
        const lines = new Map<string, { netCents: number; label: string }>();
        for (const item of doc.items) {
          const line = lines.get(item.itemId) ?? { netCents: 0, label: item.description };
          line.netCents += item.lineTotalCents - item.allocatedDiscountCents;
          lines.set(item.itemId, line);
        }
        for (const [itemId, line] of lines) add(itemId, line.netCents, '', line.label);
      }
    } else {
      for (const sale of sales) {
        const agreed = agreedCentsOf(sale.totals);
        if (groupBy === 'dia') add(sale.issueDate, agreed, sale.issueDate, dayLabel(sale.issueDate));
        else if (groupBy === 'mes') add(sale.issueDate.slice(0, 7), agreed, sale.issueDate.slice(0, 7), monthLabel(sale.issueDate.slice(0, 7)));
        else if (groupBy === 'vendedor') add(sale.salespersonId ?? NO_SALESPERSON_KEY, agreed, '');
        else add(sale.partyId, agreed, '');
      }
    }

    if (groupBy === 'vendedor' || groupBy === 'cliente') {
      const names = await this.namesOf(scope, groupBy, [...buckets.keys()].filter((key) => key !== NO_SALESPERSON_KEY));
      for (const bucket of buckets.values()) {
        bucket.label = groupBy === 'vendedor' && bucket.key === NO_SALESPERSON_KEY ? 'Sem vendedor'
          : names.get(bucket.key) ?? (groupBy === 'vendedor' ? 'Vendedor removido' : 'Cliente removido');
      }
    }

    const chronological = groupBy === 'dia' || groupBy === 'mes';
    return [...buckets.values()]
      .sort((left, right) => (chronological
        ? left.sort.localeCompare(right.sort)
        : right.netCents - left.netCents || (left.label ?? '').localeCompare(right.label ?? '', 'pt-BR') || left.key.localeCompare(right.key)))
      .map((bucket) => ({ key: bucket.key, label: bucket.label ?? bucket.key, count: bucket.count, netCents: bucket.netCents }));
  }

  private async namesOf(scope: SalesScope, groupBy: 'vendedor' | 'cliente', ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const { salespeople, parties } = this.readers;
    if (groupBy === 'vendedor' && salespeople.salespersonNames) return salespeople.salespersonNames(scope, ids);
    if (groupBy === 'cliente' && parties.namesOf) return parties.namesOf(scope, ids);
    const found = await mapInBatches(ids, READS_IN_PARALLEL, async (id) => [
      id, (groupBy === 'vendedor' ? await salespeople.getSalesperson(scope, id) : await parties.get(scope, id))?.name] as const);
    return new Map(found.filter((row): row is readonly [string, string] => row[1] !== undefined));
  }
}

/* ------------------------------------------------------------------------------------------------
 * CSV (BOM, `;`, cabeçalho fixo)
 * ---------------------------------------------------------------------------------------------- */

/** Marca de ordem de bytes (U+FEFF): o Excel em pt-BR abre o UTF-8 com acento certo. */
export const SALES_REPORT_CSV_BOM = String.fromCharCode(0xfeff);
export const SALES_REPORT_CSV_HEADER = 'Grupo;Vendas;Valor líquido (R$)';
export const SALES_REPORT_CSV_LINE_END = '\r\n';

/** Reais com vírgula e 2 casas, sem milhar (planilha em pt-BR lê como número): -0,05; 1234,56. */
export function csvMoney(cents: number): string {
  const negative = cents < 0;
  const absolute = Math.abs(cents);
  return `${negative ? '-' : ''}${Math.trunc(absolute / 100)},${String(absolute % 100).padStart(2, '0')}`;
}

/** Texto seguro para planilha: começa com = + - @ (fórmula) → apóstrofo; `;`, aspas ou quebra → entre aspas. */
export function csvText(value: string): string {
  let text = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  if (/[;"\r\n]/u.test(text)) text = `"${text.replace(/"/gu, '""')}"`;
  return text;
}

export function salesReportCsv(report: SalesReport): string {
  const lines = [`${SALES_REPORT_CSV_BOM}${SALES_REPORT_CSV_HEADER}`];
  for (const group of report.groups) lines.push(`${csvText(group.label)};${group.count};${csvMoney(group.netCents)}`);
  lines.push(`Total;${report.totals.count};${csvMoney(report.totals.netCents)}`);
  return `${lines.join(SALES_REPORT_CSV_LINE_END)}${SALES_REPORT_CSV_LINE_END}`;
}
