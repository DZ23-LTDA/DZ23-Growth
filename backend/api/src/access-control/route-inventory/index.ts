import { companiesRouteAccess } from './f2-companies.js';
import { fiscalReferenceRouteAccess } from './f2-tabelas-fiscais.js';
import { partiesRouteAccess } from './f2-pessoas.js';
import { catalogRouteAccess } from './f2-catalogo.js';
import { creditRouteAccess } from './f2-credito.js';
import { pricingRouteAccess } from './f2-precos.js';
import { commissionsRouteAccess } from './f2-comissoes.js';
import { salesRouteAccess } from './f2-vendas.js';
import { contractsRouteAccess } from './f2-contratos.js';
import { importsRouteAccess } from './f2-importacoes.js';
import type { RouteAccessDecision } from './builders.js';
import { salesReportsRouteAccess } from './f2-relatorios-vendas.js';
import { crmRouteAccess } from './f2-funil.js';
import { contractAdjustmentsRouteAccess } from './f2-contratos-reajuste.js';
import { lgpdTitularRouteAccess } from './f2-lgpd-titular.js';
import { quoteShareRouteAccess } from './f2-orcamento-link.js';
import { partyReceivablesRouteAccess } from './f2-recebiveis-pessoa.js';
import { financeSetupRouteAccess } from './f3-cadastros-financeiros.js';
import { bankStatementsRouteAccess } from './f3-extratos.js';
import { integrationHealthRouteAccess } from './f3-saude-integracoes.js';
import { bankConnectionsRouteAccess } from './f3-conexoes.js';
import { chargesRouteAccess } from './f3-cobrancas.js';
import { financeTitlesRouteAccess } from './f3-titulos.js';
import { cashFlowRouteAccess } from './f3-fluxo.js';
import { financeDreRouteAccess } from './f3-dre.js';
import { financeRecurrencesRouteAccess } from './f3-recorrencias.js';
import { paymentWebhooksRouteAccess } from './f3-webhooks-pagamento.js';
import { pixMandatesRouteAccess } from './f3-pix-automatico.js';
import { paymentBatchesRouteAccess } from './f3-lotes.js';
import { reconciliationRouteAccess } from './f3-conciliacao.js';
import { ddaRouteAccess } from './f3-dda.js';
import { dunningRouteAccess } from './f3-regua.js';
import { dunningDeliveryRouteAccess } from './f3-regua-entrega.js';
import { establishmentsRouteAccess } from './f4-estabelecimentos.js';

/**
 * F2-A1: inventário de rotas por fragmento.
 *
 * Cada área nova da F2 declara as suas rotas num arquivo próprio `route-inventory/f2-<area>.ts`:
 *
 *   import { deny } from './builders.js';
 *   import type { RouteAccessFragment } from './index.js';
 *   export const partiesRouteAccess: RouteAccessFragment = {
 *     name: 'f2-parties',
 *     routes: { 'GET /api/parties': deny([['customers', 'view']]) },
 *   };
 *
 * e acrescenta UMA linha em `ROUTE_ACCESS_FRAGMENTS` (arquivo de junção, editado pelo coordenador).
 * Rota repetida (entre fragmentos ou contra o inventário herdado) lança na carga do módulo, então
 * a API nem sobe com duas decisões para a mesma rota.
 */
export type RouteAccessFragment = {
  readonly name: string;
  readonly routes: Readonly<Record<string, RouteAccessDecision>>;
};

/** Fragmentos da F2, na ordem em que as tarefas os acrescentam (uma linha por fragmento). */
export const ROUTE_ACCESS_FRAGMENTS: readonly RouteAccessFragment[] = Object.freeze([companiesRouteAccess, fiscalReferenceRouteAccess, partiesRouteAccess, catalogRouteAccess, creditRouteAccess, pricingRouteAccess, commissionsRouteAccess, salesRouteAccess, contractsRouteAccess, importsRouteAccess, salesReportsRouteAccess, crmRouteAccess, contractAdjustmentsRouteAccess, lgpdTitularRouteAccess, quoteShareRouteAccess, partyReceivablesRouteAccess, financeSetupRouteAccess, bankStatementsRouteAccess, integrationHealthRouteAccess, bankConnectionsRouteAccess, chargesRouteAccess, financeTitlesRouteAccess, cashFlowRouteAccess, financeDreRouteAccess, financeRecurrencesRouteAccess, paymentWebhooksRouteAccess, pixMandatesRouteAccess, paymentBatchesRouteAccess, reconciliationRouteAccess, ddaRouteAccess, dunningRouteAccess, dunningDeliveryRouteAccess, establishmentsRouteAccess]);

/**
 * Devolve um objeto novo com a base mais as rotas de cada fragmento. Não altera `base`.
 * Lança `ROUTE_ACCESS_DUPLICATE: <rota>` quando a rota já tem decisão e
 * `ROUTE_ACCESS_DUPLICATE_FRAGMENT: <nome>` quando dois fragmentos têm o mesmo nome.
 */
export function mergeRouteAccessFragments(
  base: Record<string, RouteAccessDecision>,
  fragments: readonly RouteAccessFragment[],
): Record<string, RouteAccessDecision> {
  const merged: Record<string, RouteAccessDecision> = { ...base };
  const names = new Set<string>();
  for (const fragment of fragments) {
    if (names.has(fragment.name)) throw new Error(`ROUTE_ACCESS_DUPLICATE_FRAGMENT: ${fragment.name}`);
    names.add(fragment.name);
    for (const [route, decision] of Object.entries(fragment.routes)) {
      if (Object.hasOwn(merged, route)) throw new Error(`ROUTE_ACCESS_DUPLICATE: ${route}`);
      merged[route] = decision;
    }
  }
  return merged;
}
