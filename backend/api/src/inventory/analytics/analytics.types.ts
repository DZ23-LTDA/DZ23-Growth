/**
 * F5-B7: tipos e erros dos indicadores de estoque (curva ABC, giro e cobertura, mínimo/máximo e sugestão de compra).
 * Só leitura: nada aqui grava no razão nem em saldo (ADR-0007 §2.1). Quantidade em milésimos inteiros, dinheiro em centavos
 * inteiros, percentual em ppm inteiro (1.000.000 = 100%); nenhuma conta em ponto flutuante.
 */
import type { InventoryScope } from '../ledger/index.js';

export type { InventoryScope };

export type InventoryAnalyticsErrorCode =
  | 'INVENTORY_ANALYTICS_INVALID'
  | 'INVENTORY_ANALYTICS_PERIOD_INVALID'
  | 'INVENTORY_ANALYTICS_PERIOD_TOO_LONG'
  | 'INVENTORY_ANALYTICS_TOO_MANY_PRODUCTS';

const ERRORS: Record<InventoryAnalyticsErrorCode, { status: number; message: string }> = {
  INVENTORY_ANALYTICS_INVALID: { status: 422, message: 'Dados do indicador fora do formato: use inteiros de milésimos, centavos ou ppm, sem sinal negativo.' },
  INVENTORY_ANALYTICS_PERIOD_INVALID: {
    status: 422,
    message: 'Período fora das regras: use datas AAAA-MM-DD que existem, com o início antes ou igual ao fim, e o fim até hoje.',
  },
  INVENTORY_ANALYTICS_PERIOD_TOO_LONG: { status: 422, message: 'Período longo demais: escolha até 366 dias (por exemplo, um ano) e consulte o resto em outra vez.' },
  INVENTORY_ANALYTICS_TOO_MANY_PRODUCTS: {
    status: 422,
    message: 'Produtos demais neste recorte para calcular de uma vez. Filtre por depósito ou por produto e consulte de novo.',
  },
};

export class InventoryAnalyticsError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryAnalyticsErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryAnalyticsError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_ANALYTICS_ERROR_CODES = Object.keys(ERRORS) as InventoryAnalyticsErrorCode[];

export function inventoryAnalyticsErrorStatus(code: InventoryAnalyticsErrorCode): number {
  return ERRORS[code].status;
}

/** Período resolvido: datas de negócio (inclusivas) e os instantes UTC que as delimitam no fuso da empresa. */
export interface AnalyticsPeriod {
  from: string;
  to: string;
  /** Dias de negócio do período (inclusivo). */
  days: number;
  timeZone: string;
  /** Hoje da empresa (lote vencido = validade antes de hoje). */
  today: string;
  fromInstant: string;
  /** Começo do dia seguinte ao fim (exclusivo). */
  toInstantExclusive: string;
}

/** Depósito como os indicadores o veem (o recorte por unidade é decidido por quem chama). */
export interface AnalyticsLocation {
  id: string;
  code: string;
  businessUnitId: string | null;
}

/** Recorte da leitura: depósitos (nunca vazio quando chega ao repositório), produto opcional e janela do período. */
export interface ProductAggregateQuery {
  locationIds: readonly string[];
  productId?: string;
  fromInstant: string;
  toInstantExclusive: string;
  today: string;
  /** Teto + 1: a leitura para no teto e o serviço recusa com erro claro. */
  limit: number;
}

/**
 * Uma linha por produto com saldo (linha de depósito × lote) num depósito do recorte, somada NO BANCO. Quantidades e valores
 * dos movimentos são do caminho novo (`location_id` no recorte; ADR-0007 §2.1) desde o início do período.
 */
export interface ProductAggregateRow {
  productId: string;
  productName: string;
  /** Agora, nos depósitos do recorte. */
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
  /** Livre (em mãos − reservado − bloqueado) em lote vencido: não conta como disponível (ADR-0007 §2.8). */
  expiredFreeMilli: number;
  /** Consumo do período (saídas de venda, PDV, OS e produção menos as voltas): quantidade e valor, com sinal positivo. */
  consumedQtyMilli: number;
  consumedValueCents: number;
  /** Σ quantidade/valor dos movimentos do recorte com instante ≥ início / ≥ fim exclusivo (para abrir e fechar pelo razão). */
  qtySinceFromMilli: number;
  qtySinceToMilli: number;
  valueSinceFromCents: number;
  valueSinceToCents: number;
  /** Empresa (custo só existe por empresa, ADR-0007 §2.3). */
  companyValueCents: number;
  costUnknown: boolean;
  minStockMilli: number | null;
  maxStockMilli: number | null;
}

/** Pedido de compra em aberto (aprovado ou parcialmente recebido), somado por produto e fator de conversão. */
export interface OpenPurchaseRow {
  productId: string;
  /** Fator da unidade de compra para a de estoque, 4 casas (CX com 12 = 120000). */
  factor4: number;
  /** Quantidade ainda não recebida, na unidade de COMPRA. */
  openQtyMilli: number;
}

export interface InventoryAnalyticsRepository<Tx> {
  locations(tx: Tx, scope: InventoryScope): Promise<AnalyticsLocation[]>;
  businessTimeZone(tx: Tx, scope: InventoryScope): Promise<string>;
  productAggregates(tx: Tx, scope: InventoryScope, query: ProductAggregateQuery): Promise<ProductAggregateRow[]>;
  openPurchases(tx: Tx, scope: InventoryScope, query: { locationIds: readonly string[]; productId?: string }): Promise<OpenPurchaseRow[]>;
  /** Fator de 4 casas da linha de pedido mais recente de cada produto (múltiplo de compra); sem pedido, fora do mapa. */
  purchaseMultiples(tx: Tx, scope: InventoryScope, query: { locationIds: readonly string[]; productIds: readonly string[] }): Promise<Map<string, number>>;
}

export interface InventoryAnalyticsBackend<Tx> {
  repository: InventoryAnalyticsRepository<Tx>;
  /** UMA transação de leitura (Postgres: REPEATABLE READ READ ONLY): todas as somas do mesmo retrato. */
  readTransaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * FIX-O11A (REQ-F5-025): contagens CEGAS ativas (aberta, contando, em revisão) dos depósitos do recorte — o depósito e os
   * produtos (`null` = o depósito inteiro). Lidas no MESMO retrato. JUNCAO-O12 (FIX-O12B, T-O11-08): obrigatória no tipo — o
   * Postgres lê `inventory_counts` (`postgresInventoryAnalyticsBackend`) e a memória declara `async () => []`. Se mesmo assim
   * faltar em tempo de execução (JS solto), a guarda falha FECHADA: com `hideBlindCounts`, todo produto do recorte sai sem saldo.
   */
  blindCounts(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Array<{ locationId: string; productIds: string[] | null }>>;
}

/** Quem pede e o que pode ver. `visible` = depósito no alcance (dono: todos; outros: sem unidade + as suas unidades). */
export interface AnalyticsContext {
  scope: InventoryScope;
  canViewCost: boolean;
  /** FIX-O11A (REQ-F5-025): quem pede NÃO aprova inventário — os saldos em contagem cega saem do giro e da reposição. */
  hideBlindCounts?: boolean;
  visible(location: { id: string; businessUnitId: string | null }): boolean;
}

export interface AnalyticsBaseQuery {
  from?: string;
  to?: string;
  locationId?: string;
  productId?: string;
  page: number;
  pageSize: number;
}
