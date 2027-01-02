import { agreedCentsOf } from '../../../shared/src/price-installments.js';
import { statusForSales } from '../sales/sales.ports.js';
import { openCentsOf } from './sales-report.service.js';

import type { PartyCreditStatus } from '../parties/index.js';
import type { ReceivablesPort } from '../sales/sales.ports.js';
import type { SalesDocumentSummary, SalesListQuery, SalesListResult, SalesScope } from '../sales/sales.types.js';

/**
 * F2-C8: resumo do cliente (ficha 360°): vendas, valor em aberto e vencido, orçamentos abertos e
 * crédito. Cada parte respeita o próprio acesso, e a que não pode ser vista vem `null` e o nome dela
 * entra em `restricted` (a tela mostra "sem acesso", não zero):
 *   - `sales`: vendas e orçamentos (vendedor "só os seus": só os documentos dele);
 *   - `receivables`: em aberto e vencido do razão, todas as origens, numa leitura só (FIX-O22A / T-O21-03:
 *     `receivableTotalsForParty`, o vencido nunca maior que o aberto); sem ele (fakes), o aberto por
 *     `openAmountForParty` e o vencido pelas parcelas das vendas confirmadas da pessoa, TODAS as vendas,
 *     porque é valor do financeiro e não da carteira do vendedor — só para quem vê todos os títulos a receber;
 *   - `credit_checks`: data da última consulta de crédito. A situação (`creditStatus`) é da própria
 *     pessoa e sai para quem vê a pessoa (como no `GET /api/parties/:id`).
 * LGPD: pessoa anonimizada (`anonymizedAt`) não traz NADA de consulta de crédito — situação e data
 * vêm `null` e as consultas nem são lidas —, qualquer que seja o acesso (`anonymized: true`).
 */
export type PartySummarySection = 'sales' | 'receivables' | 'credit_checks';

export interface PartySalesSummary {
  partyId: string;
  salesCount: number | null;
  /** AAAA-MM-DD da venda confirmada mais recente. */
  lastSaleAt: string | null;
  /** Σ do preço combinado, sem o imposto somado por fora (o em aberto é o que o cliente deve, com ele). */
  totalSoldCents: number | null;
  openReceivablesCents: number | null;
  overdueReceivablesCents: number | null;
  quotesOpen: number | null;
  /** `null` para pessoa anonimizada (LGPD). */
  creditStatus: PartyCreditStatus | null;
  lastCreditCheckAt: string | null;
  /** Pessoa anonimizada (LGPD): nada de consulta de crédito. */
  anonymized: boolean;
  restricted: PartySummarySection[];
}

export type PartySummarySalesAccess = { mode: 'all' } | { mode: 'own'; ownerId: string } | { mode: 'none' };

export interface PartySummaryViewer {
  sales: PartySummarySalesAccess;
  /** Vê todos os títulos a receber (`canSeeAllReceivables`). */
  receivables: boolean;
  /** `credit_checks.view` valendo para o dono da pessoa. */
  creditChecks: boolean;
}

export interface PartySummaryReaders {
  sales: { list(scope: SalesScope, query: SalesListQuery): Promise<SalesListResult> };
  receivables: Pick<ReceivablesPort<unknown>, 'statusForSale' | 'openAmountForParty' | 'receivableTotalsForParty'>;
  creditChecks: { list(scope: SalesScope, partyId: string, limit: number): Promise<Array<{ createdAt: string }>> };
}

const PAGE_SIZE = 200;
const OPEN_QUOTE_STATUSES = ['rascunho', 'enviado', 'aprovado'] as const;

export class PartySummaryService {
  constructor(private readonly readers: PartySummaryReaders) {}

  async summary(scope: SalesScope, party: { id: string; creditStatus: PartyCreditStatus; anonymizedAt?: string | null }, viewer: PartySummaryViewer): Promise<PartySalesSummary> {
    const restricted: PartySummarySection[] = [];
    const anonymized = typeof party.anonymizedAt === 'string' && party.anonymizedAt !== '';
    const result: PartySalesSummary = {
      partyId: party.id,
      salesCount: null,
      lastSaleAt: null,
      totalSoldCents: null,
      openReceivablesCents: null,
      overdueReceivablesCents: null,
      quotesOpen: null,
      creditStatus: anonymized ? null : party.creditStatus,
      lastCreditCheckAt: null,
      anonymized,
      restricted,
    };

    // Todas as vendas confirmadas da pessoa (lidas uma vez): base do vencido e, sem "só os seus", das vendas.
    let everySale: SalesDocumentSummary[] | undefined;
    const allSales = async () => (everySale ??= await this.confirmedSales(scope, party.id, undefined));

    if (viewer.sales.mode === 'none') {
      restricted.push('sales');
    } else {
      const ownerIds = viewer.sales.mode === 'own' ? [viewer.sales.ownerId] : undefined;
      const sales = ownerIds ? await this.confirmedSales(scope, party.id, ownerIds) : await allSales();
      result.salesCount = sales.length;
      result.totalSoldCents = sales.reduce((total, sale) => total + agreedCentsOf(sale.totals), 0);
      result.lastSaleAt = sales.reduce<string | null>((latest, sale) => (latest === null || sale.issueDate > latest ? sale.issueDate : latest), null);
      const quotes = await this.readers.sales.list(scope, {
        kind: 'orcamento', status: OPEN_QUOTE_STATUSES, partyId: party.id, ...(ownerIds ? { ownerIds } : {}), pageSize: 1,
      });
      result.quotesOpen = quotes.total;
    }

    if (!viewer.receivables) {
      restricted.push('receivables');
    } else {
      const receivables = this.readers.receivables;
      if (receivables.receivableTotalsForParty) {
        // FIX-O21A (T-O20-02, decisão R-O20-02): o "Vencido" vem do razão, como o "Em aberto" (mesmo corte de dia útil no fuso da
        // empresa, mesmas origens): a parcela renegociada não conta o aberto ANTIGO; conta o título novo vencido, com o ajuste.
        // FIX-O22A (T-O21-03): os dois numa leitura só (mesma transação, mesma soma): o "Vencido" nunca passa do "Em aberto".
        const totals = await receivables.receivableTotalsForParty(scope, party.id);
        result.openReceivablesCents = totals.openCents;
        result.overdueReceivablesCents = totals.overdueCents;
      } else {
        result.openReceivablesCents = await receivables.openAmountForParty(scope, party.id);
        const statuses = [...(await statusForSales(receivables, scope, (await allSales()).map((sale) => sale.id))).values()];
        // FIX-O18C (T-O17-05): vencido é o status que o razão informa; não se compara a data da parcela com o "hoje" de Brasília aqui.
        // Porta sem `receivableTotalsForParty` (só fakes de teste): aproxima pelo aberto das parcelas vencidas das vendas. Em produção
        // o "Vencido" soma as contas a receber vencidas de QUALQUER origem, do razão (decisão R-O20-02), pelo ramo de cima.
        result.overdueReceivablesCents = statuses.flat()
          .filter((row) => row.status === 'vencida')
          .reduce((total, row) => total + openCentsOf(row), 0);
      }
    }

    if (anonymized) {
      // LGPD: nada de consulta de crédito de pessoa anonimizada (nem a leitura).
    } else if (!viewer.creditChecks) {
      restricted.push('credit_checks');
    } else {
      const [latest] = await this.readers.creditChecks.list(scope, party.id, 1);
      result.lastCreditCheckAt = latest?.createdAt ?? null;
    }

    return result;
  }

  private async confirmedSales(scope: SalesScope, partyId: string, ownerIds: readonly string[] | undefined): Promise<SalesDocumentSummary[]> {
    const byId = new Map<string, SalesDocumentSummary>();
    for (let page = 1; ; page += 1) {
      const result = await this.readers.sales.list(scope, {
        kind: 'venda', status: 'confirmada', partyId, ...(ownerIds ? { ownerIds } : {}), page, pageSize: PAGE_SIZE,
      });
      for (const sale of result.items) if (sale.partyId === partyId && sale.status === 'confirmada') byId.set(sale.id, sale);
      if (result.items.length < PAGE_SIZE || page * PAGE_SIZE >= result.total) break;
    }
    return [...byId.values()];
  }
}
