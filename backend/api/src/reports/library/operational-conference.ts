import { assertSafeCents } from '../../../../shared/src/money.js';
import { titleVisibilityFor } from '../../finance/ledger/title-visibility.js';
import { partyListScope } from '../../routes/parties/party-access.js';
import { salesListScope } from '../../sales/sales-access.js';
import { reportOwnOnly } from '../engine/index.js';
import { operationalIndicators } from '../indicators/operational-summary.service.js';

import type { OperationalBlockKey, OperationalIndicator, OperationalSummaryBlocks } from '../indicators/operational-summary.service.js';
import type { OperationalRawQuery, OperationalRawReader } from '../reconciliation/operational-raw.reader.js';
import type { Period, ReconciliationLine, ReportRunContext } from '../types.js';

/*
 * F6-FECHO-REQ (REQ-F6-034): o bloco de conferência do resumo da empresa e das listas de tarefas, catálogo e atendimentos. Uma linha por
 * número mostrado: o valor do relatório × o valor refeito da fonte bruta (`operational-raw.reader.ts`), no mesmo retrato e com o mesmo
 * recorte de quem vê. Área que a pessoa não vê, ou desligada, não tem número e não tem linha.
 */

const SOURCES: Readonly<Record<OperationalBlockKey, string>> = Object.freeze({
  clientes: 'cadastro de pessoas com o papel de cliente',
  crm: 'oportunidades do funil, por situação e dia da decisão',
  tarefas: 'registros de tarefas, com a situação e o prazo lidos de novo no banco',
  produtos: 'cadastro de produtos e serviços, por tipo e situação',
  conversas: 'conversas do atendimento, por situação e prazo',
  financeiro: 'parcelas, baixas e estornos dos títulos',
  caixa: 'vendas não canceladas do caixa, por dia',
});
const UNITS: Readonly<Record<OperationalIndicator['kind'], ReconciliationLine['unit']>> = Object.freeze({ centavos: undefined, inteiro: 'quantidade', pontos_base: 'pontos_base' });

function line(label: string, report: number, source: number, sourceName: string, unit: ReconciliationLine['unit']): ReconciliationLine {
  return { label, reportCents: report, sourceCents: source, differenceCents: assertSafeCents(report - source), source: sourceName, ...(unit === undefined ? {} : { unit }) };
}

/** "Só os seus" da fonte de cada bloco (o financeiro usa `titles`). */
function ownerOf(ctx: ReportRunContext, block: OperationalBlockKey): string | null {
  if (block === 'clientes' || block === 'crm') {
    const reach = block === 'clientes' ? partyListScope(ctx.actorId, ctx.access, 'customer') : salesListScope(ctx.actorId, ctx.access);
    return reach.mode === 'own' ? reach.ownerId : null;
  }
  const resource = ({ tarefas: 'tasks', produtos: 'products', conversas: 'inbox', caixa: 'pos' } as const)[block as 'tarefas' | 'produtos' | 'conversas' | 'caixa'];
  return resource !== undefined && reportOwnOnly(ctx.access, resource) ? ctx.actorId : null;
}

function rawQuery(ctx: ReportRunContext, period: Period, block: OperationalBlockKey): OperationalRawQuery {
  return {
    tenantId: ctx.tenantId, companyId: ctx.companyId, timeZone: ctx.timeZone, today: ctx.today, now: ctx.generatedAt, from: period.from, to: period.to,
    ownerId: ownerOf(ctx, block), businessUnitIds: ctx.businessUnitIds === null ? null : [...ctx.businessUnitIds],
    titles: { receber: titleVisibilityFor(ctx.actorId, ctx.access, 'receber'), pagar: titleVisibilityFor(ctx.actorId, ctx.access, 'pagar') },
  };
}

export interface OperationalConferenceInput {
  ctx: ReportRunContext;
  period: Period;
  block: OperationalBlockKey;
  blocks: OperationalSummaryBlocks;
  reader: OperationalRawReader;
  /** Nome da área antes do indicador (só no resumo, que junta várias). */
  area?: string;
  /** Quantidade de linhas da lista, conferida com o total da fonte. */
  listed?: { label: string; total: number; metricKey: string };
}

export async function operationalConference(input: OperationalConferenceInput): Promise<ReconciliationLine[]> {
  const indicators = operationalIndicators(input.blocks, input.block);
  if (indicators.length === 0) return [];
  const raw = await input.reader(input.ctx.tx, input.block, rawQuery(input.ctx, input.period, input.block));
  const sourceOf = (metricKey: string): number | null => {
    const value = raw[metricKey];
    // Indicador novo sem leitura bruta não pode passar por conferido.
    if (value === undefined) throw new Error(`REPORT_CONFERENCE_SOURCE_MISSING:${metricKey}`);
    return value;
  };
  const source = SOURCES[input.block];
  const lines = indicators.flatMap(({ metricKey, label, kind, value }) => {
    const expected = sourceOf(metricKey);
    // "Sem base" dos dois lados não tem número para comparar; de um lado só, é diferença.
    if (value === null && expected === null) return [];
    return [line(input.area === undefined ? label : `${input.area}: ${label}`, value ?? 0, expected ?? 0, source, UNITS[kind])];
  });
  if (input.listed) lines.push(line(input.listed.label, input.listed.total, sourceOf(input.listed.metricKey) ?? 0, source, 'quantidade'));
  return lines;
}
