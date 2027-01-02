/**
 * R27 (REV2, PEND-226): `vendas-marcadas-sem-nota.csv` do pacote do contador: as vendas do mês marcadas como nota por outro sistema ou dispensadas,
 * com a situação da nota, o motivo, quem marcou e quando. O `manifesto.csv` não muda. São as vendas da empresa inteira (a venda sem nota não tem
 * estabelecimento emissor); o pacote de quem só vê as próprias notas não leva o arquivo, a mesma regra do histórico das marcações.
 */
import { postgresYearEndPending } from '../alerts/year-end-pending.js';
import { fiscalActorNames } from '../actor-names.js';
import { centsToDecimal, csvField } from './manifest.js';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalActorNameResolver } from '../actor-names.js';
import type { YearEndSale, YearEndSituation } from '../alerts/year-end-pending.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

export type MarkedSaleRow = Pick<YearEndSale, 'number' | 'factDate' | 'totalCents' | 'missingCents' | 'situation'> & { mark: NonNullable<YearEndSale['mark']>; markedByName: string | null };
/** As marcadas de um mês (AAAA-MM), pela data do fato. */
export type MarkedSalesReader = (scope: FiscalScope, competence: string) => Promise<MarkedSaleRow[]>;

export const MARKED_SALES_FILE = 'vendas-marcadas-sem-nota.csv';
export const MARKED_SALES_HEADER = ['venda', 'data', 'valor_da_venda', 'valor_sem_nota', 'situacao_da_nota', 'marcada_como', 'motivo', 'numero_da_nota', 'chave', 'marcada_por', 'marcada_em'] as const;

const SITUATIONS: Readonly<Record<YearEndSituation, string>> = {
  sem_nota: 'sem nota', rejeitada: 'nota rejeitada', nota_de_teste: 'só nota de teste', em_processamento: 'nota em processamento', sem_configuracao: 'sem nota',
};
const KINDS = { outro_sistema: 'nota emitida por outro sistema', dispensada: 'dispensada de nota' } as const;

export function markedSalesCsv(rows: readonly MarkedSaleRow[]): string {
  const lines = rows.map(({ mark, ...sale }) => [
    csvField(sale.number), sale.factDate, centsToDecimal(sale.totalCents), centsToDecimal(sale.missingCents), SITUATIONS[sale.situation], KINDS[mark.kind], csvField(mark.reason),
    csvField(mark.documentNumber ?? ''), csvField(mark.accessKey ?? ''), csvField(sale.markedByName ?? 'pessoa sem nome cadastrado'), mark.createdAt,
  ].join(','));
  return `${[MARKED_SALES_HEADER.join(','), ...lines].join('\r\n')}\r\n`;
}

const PAGE = 1_000;

export function postgresMarkedSales(database: DatabaseService, actorNames: FiscalActorNameResolver): MarkedSalesReader {
  const source = postgresYearEndPending(database);
  return async (scope, competence) => {
    const since = `${competence}-01`;
    const until = new Date(Date.UTC(Number(competence.slice(0, 4)), Number(competence.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const sales: YearEndSale[] = [];
    for (;;) {
      // A janela só vale para as pendentes, que este arquivo não usa: a marcada vem de qualquer data, e `since`/`until` escolhem o mês.
      const page = await source.list(scope, { from: since, startsOn: since, deadline: since, showFrom: since }, { owner: null, businessUnitIds: null, situation: 'marcada', limit: PAGE, offset: sales.length, since, until });
      sales.push(...page.items);
      if (page.items.length < PAGE) break;
    }
    const nameOf = await fiscalActorNames(actorNames, sales.flatMap((sale) => (sale.mark ? [{ actorId: sale.mark.createdBy }] : [])));
    return sales.flatMap(({ mark, ...sale }) => (mark ? [{ ...sale, mark, markedByName: nameOf({ actorId: mark.createdBy }) }] : []));
  };
}
