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
import { fiscalProfileRouteAccess } from './f4-perfil-fiscal.js';
import { fiscalCertificatesRouteAccess } from './f4-certificados.js';
import { fiscalDocumentsRouteAccess } from './f4-documentos-fiscais.js';
import { fiscalWebhooksRouteAccess } from './f4-webhooks-fiscais.js';
import { fiscalModelsRouteAccess } from './f4-modelos.js';
import { fiscalFilesRouteAccess } from './f4-arquivos-fiscais.js';
import { fiscalPreviewRouteAccess } from './f4-previa-fiscal.js';
import { fiscalTransportRouteAccess } from './f4-transporte.js';
import { fiscalDceRouteAccess } from './f4-dce.js';
import { fiscalTelecomRouteAccess } from './f4-telecom.js';
import { fiscalGasRouteAccess } from './f4-gas.js';
import { fiscalCarrierRouteAccess } from './f4-transportador.js';
import { salesFiscalRouteAccess } from './f4-venda-nota.js';
import { fiscalCancellationRouteAccess } from './f4-cancelamento.js';
import { fiscalReceivedRouteAccess } from './f4-notas-recebidas.js';
import { fiscalTransportPreviewRouteAccess } from './f4-transporte-previa.js';
import { fiscalCorrectionLetterRouteAccess } from './f4-carta-correcao.js';
import { fiscalDeliveryRouteAccess } from './f4-envio-fiscal.js';
import { fiscalNumberVoidRouteAccess } from './f4-inutilizacao.js';
import { fiscalManifestRouteAccess } from './f4-manifestos.js';
import { focusConnectionRouteAccess } from './f4-conexao-focus.js';
import { fiscalReturnRouteAccess } from './f4-devolucao.js';
import { fiscalAutoIssueRouteAccess } from './f4-emissao-automatica.js';
import { fiscalRulesRouteAccess } from './f4-regras-fiscais.js';
import { fiscalReceivedPayablesRouteAccess } from './f4-recebidas-a-pagar.js';
import { fiscalBellRouteAccess } from './f4-sino-fiscal.js';
import { inventoryLocationsRouteAccess } from './f5-depositos.js';
import { purchasesRouteAccess } from './f5-compras.js';
import { posTerminalsRouteAccess } from './f5-pdv-terminais.js';
import { serviceOrdersRouteAccess } from './f5-ordens-servico.js';
import { inventoryLedgerRouteAccess } from './f5-estoque.js';
import { posShiftRouteAccess } from './f5-pdv-turno.js';
import { appointmentsRouteAccess } from './f5-agenda.js';
import { posTefRouteAccess } from './f5-pdv-tef.js';
import { purchaseReceiptsRouteAccess } from './f5-recebimentos.js';
import { inventoryLotsRouteAccess } from './f5-lotes.js';
import { inventoryHoldsTransfersRouteAccess } from './f5-reservas-transferencias.js';
import { inventoryCountsRouteAccess } from './f5-inventario.js';
import { inventoryProductionRouteAccess } from './f5-producao.js';
import { purchaseXmlEntryRouteAccess } from './f5-entrada-xml.js';
import { posSaleV2RouteAccess } from './f5-pdv-venda.js';
import { inventoryAnalyticsRouteAccess } from './f5-indicadores.js';
import { purchasePayablesRouteAccess } from './f5-compra-a-pagar.js';
import { serviceOrderExecutionRouteAccess } from './f5-os-execucao.js';
import { cardReconciliationRouteAccess } from './f5-conciliacao-cartoes.js';
import { purchaseReturnsRouteAccess } from './f5-devolucao-compra.js';
import { posOfflineSyncRouteAccess } from './f5-pdv-sincronizacao.js';
import { serviceOrderBillingRouteAccess } from './f5-os-faturamento.js';
import { posOverviewRouteAccess } from './f5-pdv-visao.js';
import { posSalesReportRouteAccess } from './f5-pdv-relatorio.js';
import { reportsLibraryRouteAccess } from './f6-relatorios-biblioteca.js';
import { operationalSummaryRouteAccess } from './f6-indicadores.js';
import { reportsBuilderRouteAccess } from './f6-relatorios-construtor.js';
import { reportsExportsRouteAccess } from './f6-relatorios-exportacoes.js';
import { reportsSchedulesRouteAccess } from './f6-relatorios-envios.js';
import { customerHealthRouteAccess } from './f6-saude-cliente.js';
import { inboxLinksRouteAccess } from './f7-atendimento-vinculos.js';
import { messagingPolicyRouteAccess } from './f7-politica-mensagens.js';
import { outboundMessagingRouteAccess } from './f7-saida-mensagens.js';
import { marketplaceOrdersRouteAccess } from './f7-lojas-pedidos.js';
import { oauthServerRouteAccess } from './f7-oauth.js';
import { outboundWebhooksRouteAccess } from './f7-webhooks-saida.js';
import { publicApiV1RouteAccess } from './f7-api-v1.js';
import { sofiaExtractionsRouteAccess } from './f7-sofia-extracoes.js';
import { connectionPermissionRouteAccess } from './f7-conexoes.js';
import { connectionOperationRouteAccess } from './f7-operacoes-conexao.js';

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
export const ROUTE_ACCESS_FRAGMENTS: readonly RouteAccessFragment[] = Object.freeze([companiesRouteAccess, fiscalReferenceRouteAccess, partiesRouteAccess, catalogRouteAccess, creditRouteAccess, pricingRouteAccess, commissionsRouteAccess, salesRouteAccess, contractsRouteAccess, importsRouteAccess, salesReportsRouteAccess, crmRouteAccess, contractAdjustmentsRouteAccess, lgpdTitularRouteAccess, quoteShareRouteAccess, partyReceivablesRouteAccess, financeSetupRouteAccess, bankStatementsRouteAccess, integrationHealthRouteAccess, bankConnectionsRouteAccess, chargesRouteAccess, financeTitlesRouteAccess, cashFlowRouteAccess, financeDreRouteAccess, financeRecurrencesRouteAccess, paymentWebhooksRouteAccess, pixMandatesRouteAccess, paymentBatchesRouteAccess, reconciliationRouteAccess, ddaRouteAccess, dunningRouteAccess, dunningDeliveryRouteAccess, establishmentsRouteAccess, fiscalProfileRouteAccess, fiscalCertificatesRouteAccess, fiscalDocumentsRouteAccess, fiscalWebhooksRouteAccess, fiscalModelsRouteAccess, fiscalFilesRouteAccess, fiscalPreviewRouteAccess, fiscalTransportRouteAccess, fiscalDceRouteAccess, fiscalCancellationRouteAccess, fiscalReceivedRouteAccess, fiscalTransportPreviewRouteAccess, fiscalCorrectionLetterRouteAccess, fiscalManifestRouteAccess, fiscalNumberVoidRouteAccess, fiscalDeliveryRouteAccess, salesFiscalRouteAccess, focusConnectionRouteAccess, fiscalReturnRouteAccess, fiscalAutoIssueRouteAccess, fiscalRulesRouteAccess, fiscalReceivedPayablesRouteAccess, fiscalBellRouteAccess, fiscalTelecomRouteAccess, fiscalGasRouteAccess, fiscalCarrierRouteAccess, inventoryLocationsRouteAccess, purchasesRouteAccess, posTerminalsRouteAccess, serviceOrdersRouteAccess, inventoryLedgerRouteAccess, posShiftRouteAccess, appointmentsRouteAccess, posTefRouteAccess, purchaseReceiptsRouteAccess, inventoryLotsRouteAccess, inventoryHoldsTransfersRouteAccess, inventoryCountsRouteAccess, inventoryProductionRouteAccess, purchaseXmlEntryRouteAccess, posSaleV2RouteAccess, inventoryAnalyticsRouteAccess, purchasePayablesRouteAccess, serviceOrderExecutionRouteAccess, cardReconciliationRouteAccess, purchaseReturnsRouteAccess, posOfflineSyncRouteAccess, serviceOrderBillingRouteAccess, posOverviewRouteAccess, posSalesReportRouteAccess, reportsLibraryRouteAccess, operationalSummaryRouteAccess, reportsBuilderRouteAccess, reportsExportsRouteAccess, reportsSchedulesRouteAccess, customerHealthRouteAccess, messagingPolicyRouteAccess, inboxLinksRouteAccess, outboundMessagingRouteAccess, oauthServerRouteAccess, marketplaceOrdersRouteAccess, outboundWebhooksRouteAccess, publicApiV1RouteAccess, sofiaExtractionsRouteAccess, connectionPermissionRouteAccess, connectionOperationRouteAccess]);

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
