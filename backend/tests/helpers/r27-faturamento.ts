import { VENDAS_ITENS_DATASET } from '../../api/src/reports/builder/datasets/vendas-itens.dataset.js';
import { runDefinition } from '../../api/src/reports/builder/run-definition.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../../api/src/reports/engine/index.js';
import { postgresSalesChannelReader } from '../../api/src/reports/library/sales-channel.reader.js';
import { createSalesReport, salesReport } from '../../api/src/reports/library/sales.report.js';
import { REPORT_CHECKS } from '../../api/src/reports/reconciliation/index.js';

import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { DatabaseService } from '../../api/src/database/index.js';

const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const TZ = 'America/Sao_Paulo';
const { aggregates: _database, ...byServices } = postgresSalesChannelReader;
/** O mesmo relatório somado venda a venda pelos serviços, a referência da soma do banco. */
const reference = createSalesReport({ reader: byServices });

/**
 * R27-B6: o faturamento por TODOS os caminhos que o mostram (relatório somado no banco, referência venda a venda, construtor por item e
 * conferência pela fonte bruta), no Postgres real. Quem chama compara com o valor esperado.
 */
export async function revenueEverywhere(database: DatabaseService, company: { tenantId: string; companyId: string }, period: { from: string; to: string }, now: Date) {
  const scope = reportScopeOf({ ...company, actorId: 'dono-1', access: OWNER, memberBusinessUnitIds: [], timeZone: TZ, now });
  const options = { executor: postgresReportReadExecutor(database), now: () => now };
  const query = (agruparPor: string) => ({ preset: 'personalizado', ...period, agruparPor });
  const report = await runReport(salesReport, scope, query('canal'), options);
  const byService = await runReport(reference, scope, query('canal'), options);
  const groups: Record<string, number> = {};
  for (const grouping of ['dia', 'mes', 'vendedor', 'cliente', 'item']) {
    groups[grouping] = (await runReport(salesReport, scope, query(grouping), options)).rows.reduce((sum, row) => sum + row.faturamentoCents, 0);
  }
  const items = Object.fromEntries((await runReport(salesReport, scope, query('item'), options)).rows.map((row) => [row.rotulo, row.faturamentoCents]));
  const built = await runDefinition({ dataset: VENDAS_ITENS_DATASET, title: 'Vendas por item SINTETICO', query: { page: 1, pageSize: 100 }, overrides: { period: { ...period } }, scope,
    definition: { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['vendas_quantidade', 'quantidade_itens', 'faturamento_liquido'], filters: [], sort: [], period: { preset: 'mes_atual' } } }, options);
  const raw = await database.withTenantScope({ ...company, businessUnitIds: [] }, (tx) => REPORT_CHECKS.find((check) => check.reportKey === 'vendas')!.variants[0]!.read(tx, { ...company, timeZone: TZ, today: period.to, now: now.toISOString(), ...period }));
  const own = (source: Record<string, unknown>) => ({ faturamento: Number(source.faturamentoCents), cobrado: Number(source.totalCobradoCents), vendas: Number(source.vendas) });
  return {
    report: own(report.totals), reference: own(byService.totals), raw: own(raw), groups, items, built: { faturamento: Number(built.totals.faturamento_liquido), vendas: Number(built.totals.vendas_quantidade) },
    differences: [...report.reconciliation, ...byService.reconciliation].map((line) => line.differenceCents),
  };
}