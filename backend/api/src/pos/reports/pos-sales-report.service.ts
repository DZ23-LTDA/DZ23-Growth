import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { allocateProportionally } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { csvMoney, csvText } from '../../sales-reports/index.js';

import type { PosPaymentMethod } from '../pos.types.js';

/**
 * F5-R1: relatório de vendas do caixa (PDV v2), calculado no SERVIDOR. Substitui a antiga aba "Relatórios" do caixa, que somava as
 * vendas no navegador e saiu na F5-L1 (mapeamento no README da FIX-O9-D, G-03). Lê as tabelas v2 do PDV (`pos_sales`, itens e
 * pagamentos em centavos e milésimos inteiros) e devolve, para o período (obrigatório, dias no fuso da EMPRESA: R-F6-31) e os filtros de turno,
 * terminal e vendedor:
 *   - totais: vendas válidas (quantidade, total, descontos de linha + da venda, ticket médio) e cancelamentos (quantidade e valor);
 *   - por forma de pagamento: só vendas válidas, com o troco descontado do dinheiro (Σ formas = total válido);
 *   - por vendedor: o dono da venda é quem abriu o turno (ADR-0008 H13); nome = o operador do turno mais recente dele no período;
 *   - por produto: quantidade (milésimos) e total líquido, com o desconto da venda rateado pelas linhas (`allocateProportionally`, a
 *     mesma regra da venda; Σ produtos = total válido); a lista traz os mais vendidos até `POS_SALES_REPORT_PRODUCT_LIMIT`;
 *   - CSV venda a venda (`posSalesReportCsv`).
 * A venda é contada pelo dia em que foi feita (`created_at`): uma venda do período cancelada depois entra só em "cancelamentos".
 * Toda conta é inteira (centavos e milésimos); nenhuma soma é deixada para o navegador.
 */
export const POS_SALES_REPORT_MAX_DAYS = 366;
/** Mais vendas que isto no período: 422 pedindo um período menor (o relatório lê todas as linhas). */
export const POS_SALES_REPORT_MAX_SALES = 20_000;
/** Quantos produtos a lista traz (os mais vendidos); `count` é o total de produtos diferentes. */
export const POS_SALES_REPORT_PRODUCT_LIMIT = 100;

export const POS_SALES_REPORT_CSV_BOM = String.fromCharCode(0xfeff);
export const POS_SALES_REPORT_CSV_HEADER = 'Data;Venda;Vendedor;Vendedor informado;Cliente;Terminal;Turno;Total (R$);Desconto (R$);Situação;Itens';
export const POS_SALES_REPORT_CSV_LINE_END = '\r\n';

export type PosSalesReportScope = { tenantId: string; companyId: string; businessUnitIds: readonly string[] };

/** O que a pessoa pede (a rota já validou o formato; o serviço confere de novo o período). */
export interface PosSalesReportFilter {
  from: string;
  to: string;
  shiftId?: string | undefined;
  terminalId?: string | undefined;
  sellerId?: string | undefined;
}

/** Quem pede: `ownOnly` = toda concessão de "caixa: ver" é "só os seus" e a pessoa não é o dono da empresa. */
export interface PosSalesReportViewer {
  actorId: string;
  ownOnly: boolean;
}

/* ------------------------------------------------------------------------------------------------
 * Leitor (Postgres no `pos-sales-report.repository.ts`)
 * ---------------------------------------------------------------------------------------------- */

export interface PosSalesReportReadQuery {
  from: string;
  to: string;
  timeZone: string;
  /** Filtro de vendedor (dono do turno): a própria pessoa em "só os seus", senão o vendedor pedido; `null` = todos. */
  ownerId: string | null;
  /** "Só os seus": o turno pedido só é visível se a pessoa o abriu (senão 404). `null` = sem essa restrição. */
  visibleOwnerId: string | null;
  shiftId: string | null;
  terminalId: string | null;
  maxSales: number;
}

export interface PosReportSaleRow {
  id: string;
  createdAt: string;
  /** Dia da venda gravado nela (AAAA-MM-DD): é por ele que o período filtra e soma. */
  businessDate: string;
  status: 'concluida' | 'cancelada';
  /** Quem abriu o turno da venda. */
  ownerId: string | null;
  /** Operador do turno (nome). */
  operator: string | null;
  /** Vendedor digitado no caixa (texto livre). */
  vendor: string | null;
  clientId: string | null;
  terminalId: string | null;
  terminalName: string | null;
  shiftId: string;
  totalCents: number;
  /** Desconto do cabeçalho da venda (os descontos de linha estão nos itens). */
  discountCents: number;
  changeCents: number;
}

export interface PosReportItemRow {
  saleId: string;
  productId: string;
  name: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
}

export interface PosReportPaymentRow {
  saleId: string;
  method: PosPaymentMethod;
  amountCents: number;
}

export type PosSalesReportReadResult =
  | { kind: 'ok'; sales: PosReportSaleRow[]; items: PosReportItemRow[]; payments: PosReportPaymentRow[] }
  | { kind: 'too_large'; count: number }
  | { kind: 'shift_not_found' }
  | { kind: 'terminal_not_found' };

export interface PosSalesReportReader {
  /** Fuso da empresa (`companies.timezone`), numa leitura ANTES da do relatório (nunca dentro dela). Sem ele (memória): o padrão. */
  businessTimeZone?(scope: PosSalesReportScope): Promise<string>;
  read(scope: PosSalesReportScope, query: PosSalesReportReadQuery): Promise<PosSalesReportReadResult>;
}

/* ------------------------------------------------------------------------------------------------
 * Resposta
 * ---------------------------------------------------------------------------------------------- */

export interface PosSalesReportTotals {
  salesCount: number;
  totalCents: number;
  discountCents: number;
  averageTicketCents: number;
  canceledCount: number;
  canceledTotalCents: number;
}

export interface PosSalesReportPaymentGroup { method: PosPaymentMethod; salesCount: number; amountCents: number }
export interface PosSalesReportSellerGroup { sellerId: string | null; sellerName: string; salesCount: number; totalCents: number; discountCents: number }
export interface PosSalesReportProductGroup { productId: string; name: string; qtyMilli: number; totalCents: number }

export interface PosSalesReport {
  from: string;
  to: string;
  timeZone: string;
  generatedAt: string;
  ownOnly: boolean;
  filters: { shiftId: string | null; terminalId: string | null; sellerId: string | null };
  totals: PosSalesReportTotals;
  byPayment: PosSalesReportPaymentGroup[];
  bySeller: PosSalesReportSellerGroup[];
  byProduct: { count: number; limit: number; items: PosSalesReportProductGroup[] };
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type PosSalesReportErrorCode =
  | 'POS_REPORT_PERIOD_INVALID'
  | 'POS_REPORT_PERIOD_TOO_LONG'
  | 'POS_REPORT_TOO_LARGE'
  | 'POS_REPORT_SELLER_NOT_FOUND'
  | 'POS_REPORT_SHIFT_NOT_FOUND'
  | 'POS_REPORT_TERMINAL_NOT_FOUND';

const ERRORS: Record<PosSalesReportErrorCode, { status: number; message: string }> = {
  POS_REPORT_PERIOD_INVALID: { status: 422, message: 'Confira o período: as datas precisam existir e a inicial não pode vir depois da final.' },
  POS_REPORT_PERIOD_TOO_LONG: { status: 422, message: `O período passa de ${POS_SALES_REPORT_MAX_DAYS} dias. Escolha um período de até ${POS_SALES_REPORT_MAX_DAYS} dias.` },
  POS_REPORT_TOO_LARGE: { status: 422, message: `O período tem mais de ${POS_SALES_REPORT_MAX_SALES.toLocaleString('pt-BR')} vendas do caixa. Escolha um período menor.` },
  POS_REPORT_SELLER_NOT_FOUND: { status: 404, message: 'Vendedor não encontrado no caixa desta empresa. Escolha outro vendedor ou limpe o filtro.' },
  POS_REPORT_SHIFT_NOT_FOUND: { status: 404, message: 'Turno de caixa não encontrado nesta empresa. Escolha outro turno ou limpe o filtro.' },
  POS_REPORT_TERMINAL_NOT_FOUND: { status: 404, message: 'Terminal de caixa não encontrado nesta empresa. Escolha outro terminal ou limpe o filtro.' },
};

export const POS_SALES_REPORT_ERROR_CODES = Object.keys(ERRORS) as PosSalesReportErrorCode[];

export function posSalesReportErrorStatus(code: PosSalesReportErrorCode): number {
  return ERRORS[code].status;
}

export class PosSalesReportError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PosSalesReportErrorCode, readonly details: Record<string, unknown> = {}) {
    super(ERRORS[code].message);
    this.name = 'PosSalesReportError';
    this.statusCode = ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Contas inteiras
 * ---------------------------------------------------------------------------------------------- */

/** Soma inteira segura (centavos ou milésimos): passar do inteiro seguro é erro, nunca arredondamento silencioso. */
function add(left: number, right: number): number {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) throw new Error('POS_REPORT_SUM_OUT_OF_RANGE');
  return sum;
}

/** Linha gravada: bruto pela NBR 5891 (meio para o par), menos o desconto da linha — a mesma conta da venda v2. */
function lineTotalCents(row: PosReportItemRow): number {
  return Number(divideRoundHalfEven(BigInt(row.qtyMilli) * BigInt(row.unitPriceCents), 1000n)) - row.discountCents;
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function assertPeriod(from: string, to: string): void {
  if (!isCalendarDate(from) || !isCalendarDate(to) || to < from) throw new PosSalesReportError('POS_REPORT_PERIOD_INVALID');
  const days = Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000) + 1;
  if (days > POS_SALES_REPORT_MAX_DAYS) throw new PosSalesReportError('POS_REPORT_PERIOD_TOO_LONG', { maxDays: POS_SALES_REPORT_MAX_DAYS });
}

const NO_SELLER = 'Sem vendedor';
/** Dono conhecido, mas o turno não tem nome de operador: rótulo fixo, nunca o id interno (o `sellerId` continua distinguindo). */
const UNNAMED_SELLER = 'Operador sem nome';

/** Nome de cada vendedor (dono do turno): o operador do turno da venda mais recente dele. */
function sellerNames(sales: readonly PosReportSaleRow[]): Map<string | null, string> {
  const latest = new Map<string | null, PosReportSaleRow>();
  for (const sale of sales) {
    const current = latest.get(sale.ownerId);
    if (!current || sale.createdAt > current.createdAt || (sale.createdAt === current.createdAt && sale.id > current.id)) latest.set(sale.ownerId, sale);
  }
  return new Map([...latest].map(([ownerId, sale]) => [ownerId, sale.operator?.trim() || (ownerId ? UNNAMED_SELLER : NO_SELLER)]));
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return groups;
}

/** Por produto: linha − a parte do desconto da venda (rateio pela linha, maior resto), do mais vendido ao menos vendido. */
function productGroups(valid: readonly PosReportSaleRow[], itemsBySale: ReadonlyMap<string, readonly PosReportItemRow[]>): PosSalesReportProductGroup[] {
  const products = new Map<string, PosSalesReportProductGroup>();
  for (const sale of valid) {
    const lines = itemsBySale.get(sale.id) ?? [];
    const totals = lines.map(lineTotalCents);
    const shares = sale.discountCents > 0 && totals.some((value) => value > 0) ? allocateProportionally(sale.discountCents, totals) : totals.map(() => 0);
    lines.forEach((row, index) => {
      const group = products.get(row.productId) ?? { productId: row.productId, name: row.name, qtyMilli: 0, totalCents: 0 };
      group.qtyMilli = add(group.qtyMilli, row.qtyMilli);
      group.totalCents = add(group.totalCents, totals[index]! - shares[index]!);
      products.set(row.productId, group);
    });
  }
  return [...products.values()]
    .sort((a, b) => b.qtyMilli - a.qtyMilli || b.totalCents - a.totalCents || a.name.localeCompare(b.name, 'pt-BR') || a.productId.localeCompare(b.productId));
}

/** TODOS os produtos de uma venda válida, sem o teto da lista da tela (`POS_SALES_REPORT_PRODUCT_LIMIT`): para quem soma por produto. */
export function posSaleProducts(sale: PosReportSaleRow, items: readonly PosReportItemRow[]): PosSalesReportProductGroup[] {
  return sale.status === 'concluida' ? productGroups([sale], new Map([[sale.id, items]])) : [];
}

export function buildPosSalesReportBody(rows: { sales: readonly PosReportSaleRow[]; items: readonly PosReportItemRow[]; payments: readonly PosReportPaymentRow[] }): Pick<PosSalesReport, 'totals' | 'byPayment' | 'bySeller' | 'byProduct'> {
  const valid = rows.sales.filter((sale) => sale.status === 'concluida');
  const validIds = new Set(valid.map((sale) => sale.id));
  const itemsBySale = groupBy(rows.items.filter((row) => validIds.has(row.saleId)), (row) => row.saleId);
  const paymentsBySale = groupBy(rows.payments.filter((row) => validIds.has(row.saleId)), (row) => row.saleId);
  const names = sellerNames(rows.sales);

  // Totais.
  let totalCents = 0;
  let discountCents = 0;
  let canceledCount = 0;
  let canceledTotalCents = 0;
  const discountOf = new Map<string, number>();
  for (const sale of valid) {
    const lineDiscounts = (itemsBySale.get(sale.id) ?? []).reduce((sum, row) => add(sum, row.discountCents), 0);
    const saleDiscount = add(sale.discountCents, lineDiscounts);
    discountOf.set(sale.id, saleDiscount);
    totalCents = add(totalCents, sale.totalCents);
    discountCents = add(discountCents, saleDiscount);
  }
  for (const sale of rows.sales) {
    if (sale.status !== 'cancelada') continue;
    canceledCount += 1;
    canceledTotalCents = add(canceledTotalCents, sale.totalCents);
  }
  const averageTicketCents = valid.length === 0 ? 0 : Number(divideRoundHalfEven(BigInt(totalCents), BigInt(valid.length)));

  // Por forma de pagamento: o troco sai do dinheiro (regra da venda: só o dinheiro dá troco).
  const payments = new Map<PosPaymentMethod, { salesCount: number; amountCents: number }>();
  for (const sale of valid) {
    const bySaleMethod = new Map<PosPaymentMethod, number>();
    for (const row of paymentsBySale.get(sale.id) ?? []) bySaleMethod.set(row.method, add(bySaleMethod.get(row.method) ?? 0, row.amountCents));
    if (sale.changeCents > 0) bySaleMethod.set('dinheiro', (bySaleMethod.get('dinheiro') ?? 0) - sale.changeCents);
    for (const [method, amount] of bySaleMethod) {
      const group = payments.get(method) ?? { salesCount: 0, amountCents: 0 };
      group.salesCount += 1;
      group.amountCents = add(group.amountCents, amount);
      payments.set(method, group);
    }
  }
  const byPayment = [...payments].map(([method, group]) => ({ method, ...group }))
    .sort((a, b) => b.amountCents - a.amountCents || a.method.localeCompare(b.method));

  // Por vendedor (dono do turno).
  const sellers = new Map<string | null, PosSalesReportSellerGroup>();
  for (const sale of valid) {
    const group = sellers.get(sale.ownerId) ?? { sellerId: sale.ownerId, sellerName: names.get(sale.ownerId) ?? NO_SELLER, salesCount: 0, totalCents: 0, discountCents: 0 };
    group.salesCount += 1;
    group.totalCents = add(group.totalCents, sale.totalCents);
    group.discountCents = add(group.discountCents, discountOf.get(sale.id) ?? 0);
    sellers.set(sale.ownerId, group);
  }
  const bySeller = [...sellers.values()].sort((a, b) => b.totalCents - a.totalCents || a.sellerName.localeCompare(b.sellerName, 'pt-BR'));

  // Por produto: a lista da tela para nos mais vendidos; `count` diz quantos são.
  const sortedProducts = productGroups(valid, itemsBySale);

  return {
    totals: { salesCount: valid.length, totalCents, discountCents, averageTicketCents, canceledCount, canceledTotalCents },
    byPayment,
    bySeller,
    byProduct: { count: sortedProducts.length, limit: POS_SALES_REPORT_PRODUCT_LIMIT, items: sortedProducts.slice(0, POS_SALES_REPORT_PRODUCT_LIMIT) },
  };
}

/* ------------------------------------------------------------------------------------------------
 * CSV venda a venda
 * ---------------------------------------------------------------------------------------------- */

/** Uma linha por venda (válidas e canceladas), em ordem de data e id; data e hora no fuso da empresa. Texto seguro para planilha; valores em reais com vírgula. */
export function posSalesReportCsv(sales: readonly PosReportSaleRow[], items: readonly PosReportItemRow[], timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string {
  const dateTime = new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
  });
  const names = sellerNames(sales);
  const lineDiscounts = new Map<string, number>();
  const itemCounts = new Map<string, number>();
  for (const row of items) {
    lineDiscounts.set(row.saleId, add(lineDiscounts.get(row.saleId) ?? 0, row.discountCents));
    itemCounts.set(row.saleId, add(itemCounts.get(row.saleId) ?? 0, 1));
  }
  const ordered = [...sales].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const lines = [`${POS_SALES_REPORT_CSV_BOM}${POS_SALES_REPORT_CSV_HEADER}`];
  for (const sale of ordered) {
    lines.push([
      dateTime.format(new Date(sale.createdAt)).replace(',', ''),
      csvText(sale.id),
      csvText(names.get(sale.ownerId) ?? NO_SELLER),
      csvText(sale.vendor ?? ''),
      csvText(sale.clientId ?? ''),
      csvText(sale.terminalName ?? ''),
      csvText(sale.shiftId),
      csvMoney(sale.totalCents),
      csvMoney(add(sale.discountCents, lineDiscounts.get(sale.id) ?? 0)),
      sale.status === 'cancelada' ? 'Cancelada' : 'Concluída',
      String(itemCounts.get(sale.id) ?? 0),
    ].join(';'));
  }
  return `${lines.join(POS_SALES_REPORT_CSV_LINE_END)}${POS_SALES_REPORT_CSV_LINE_END}`;
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class PosSalesReportService {
  private readonly reader: PosSalesReportReader;
  private readonly now: () => Date;

  constructor(options: { reader: PosSalesReportReader; now?: () => Date }) {
    this.reader = options.reader;
    this.now = options.now ?? (() => new Date());
  }

  async report(scope: PosSalesReportScope, filter: PosSalesReportFilter, viewer: PosSalesReportViewer): Promise<PosSalesReport> {
    const { timeZone, ...rows } = await this.load(scope, filter, viewer);
    return {
      from: filter.from,
      to: filter.to,
      timeZone,
      generatedAt: this.now().toISOString(),
      ownOnly: viewer.ownOnly,
      filters: { shiftId: filter.shiftId ?? null, terminalId: filter.terminalId ?? null, sellerId: filter.sellerId ?? null },
      ...buildPosSalesReportBody(rows),
    };
  }

  async csv(scope: PosSalesReportScope, filter: PosSalesReportFilter, viewer: PosSalesReportViewer): Promise<{ filename: string; body: string }> {
    const rows = await this.load(scope, filter, viewer);
    return { filename: `vendas-caixa-${filter.from}-a-${filter.to}.csv`, body: posSalesReportCsv(rows.sales, rows.items, rows.timeZone) };
  }

  private async load(scope: PosSalesReportScope, filter: PosSalesReportFilter, viewer: PosSalesReportViewer) {
    assertPeriod(filter.from, filter.to);
    // "Só os seus" pedindo outro vendedor: 404 igual ao inexistente, antes de qualquer leitura.
    if (viewer.ownOnly && filter.sellerId !== undefined && filter.sellerId !== viewer.actorId) throw new PosSalesReportError('POS_REPORT_SELLER_NOT_FOUND');
    // Unidades SEMPRE como lista (cópia ordenada, sem repetição): lista vazia nunca vira "sem filtro".
    const units = [...new Set(scope.businessUnitIds)].sort();
    const target = { ...scope, businessUnitIds: units };
    const timeZone = this.reader.businessTimeZone ? await this.reader.businessTimeZone(target) : DEFAULT_BUSINESS_TIME_ZONE;
    const result = await this.reader.read(target, {
      from: filter.from,
      to: filter.to,
      timeZone,
      ownerId: viewer.ownOnly ? viewer.actorId : (filter.sellerId ?? null),
      visibleOwnerId: viewer.ownOnly ? viewer.actorId : null,
      shiftId: filter.shiftId ?? null,
      terminalId: filter.terminalId ?? null,
      maxSales: POS_SALES_REPORT_MAX_SALES,
    });
    if (result.kind === 'shift_not_found') throw new PosSalesReportError('POS_REPORT_SHIFT_NOT_FOUND');
    if (result.kind === 'terminal_not_found') throw new PosSalesReportError('POS_REPORT_TERMINAL_NOT_FOUND');
    if (result.kind === 'too_large') throw new PosSalesReportError('POS_REPORT_TOO_LARGE', { maxSales: POS_SALES_REPORT_MAX_SALES });
    return { ...result, timeZone };
  }
}
