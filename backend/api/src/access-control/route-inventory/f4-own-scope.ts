/**
 * FIX-O9 (item 2): escopo de "só os seus" de TODA leitura da F4 (rota de fragmento `f4-*` cujas exigências são todas `ver`).
 * O portão (`requireAccess`) deixa passar quem tem a concessão "só os seus"; o que a rota faz DEPOIS decide se vaza:
 *   - `dono`: filtra pelo dono da operação de origem (registro de outra pessoa → 404; lista e contadores só do que é dela;
 *     ou lista vazia marcada `restricted`);
 *   - `empresa`: dado da empresa inteira, sem dono por registro (configuração, cadastros do estabelecimento, recebidas,
 *     frota, assinantes da NFCom, unidades e leituras da NFGás, numeração) — "só os seus" recebe 403 `*_OWN_ONLY`
 *     (`requireCompanyWideAccess`; falha fechada: não há o que filtrar);
 *   - `catalogo`: só o catálogo de referência (modelos e capacidades), nenhum registro da empresa.
 * A matriz `tests/f4-matriz-acesso.test.ts` exige que toda leitura da F4 esteja aqui (e só elas) e confere, no portão real,
 * com um perfil "tudo só os seus", que cada rota `empresa` recusa e que nenhuma `dono`/`catalogo` recusa por inteiro.
 */
export type F4OwnScope = 'dono' | 'empresa' | 'catalogo';

export const F4_VIEW_OWN_SCOPE: Readonly<Record<string, F4OwnScope>> = Object.freeze({
  // Configuração e cadastros do estabelecimento (fiscal_setup: ver).
  'GET /api/establishments': 'empresa',
  'GET /api/establishments/:id': 'empresa',
  'GET /api/fiscal/profile/:establishmentId/regime': 'empresa',
  'GET /api/fiscal/profile/:establishmentId/release': 'empresa',
  'GET /api/fiscal/operation-rules': 'empresa',
  'GET /api/fiscal/v2/certificates/:establishmentId': 'empresa',
  'POST /api/fiscal/simulation': 'empresa',
  'GET /api/fiscal/v2/received/settings/:establishmentId': 'empresa',
  'GET /api/fiscal/v2/delivery-settings/:establishmentId': 'empresa',
  'GET /api/fiscal/v2/auto-issue/:establishmentId': 'empresa',
  'GET /api/fiscal/v2/tax-rules': 'empresa',
  'GET /api/fiscal/v2/tax-rules/icms-base': 'empresa',
  'GET /api/fiscal/v2/carrier-settings/:establishmentId': 'empresa',
  // Notas recebidas (chegam pela distribuição DF-e, sem dono na empresa).
  'GET /api/fiscal/v2/received': 'empresa',
  'GET /api/fiscal/v2/received/:id': 'empresa',
  'GET /api/fiscal/v2/received/suppliers': 'empresa',
  'GET /api/fiscal/v2/received/:id/manifestations': 'empresa',
  'GET /api/fiscal/v2/received/:id/downloads/:fileId': 'empresa',
  'GET /api/fiscal/v2/received/:id/payable-suggestion': 'empresa',
  'GET /api/fiscal/v2/received/:id/product-import': 'empresa',
  'GET /api/fiscal/v2/received/alerts': 'empresa',
  'GET /api/fiscal/v2/sale-note-marks': 'empresa',
  'GET /api/fiscal/v2/documents/:id/settlement-links': 'empresa',
  // Frota, numeração, NFCom e NFGás: cadastros da empresa.
  'GET /api/fiscal/v2/fleet/vehicles': 'empresa',
  'GET /api/fiscal/v2/fleet/vehicles/:id': 'empresa',
  'GET /api/fiscal/v2/fleet/drivers': 'empresa',
  'GET /api/fiscal/v2/fleet/drivers/:id': 'empresa',
  'GET /api/fiscal/v2/number-voids': 'empresa',
  'GET /api/fiscal/v2/number-voids/availability': 'empresa',
  'GET /api/fiscal/v2/number-voids/gaps': 'empresa',
  'GET /api/fiscal/v2/telecom/product-profiles': 'empresa',
  'GET /api/fiscal/v2/telecom/subscribers': 'empresa',
  'GET /api/fiscal/v2/gas/units': 'empresa',
  'GET /api/fiscal/v2/gas/units/:id': 'empresa',
  'GET /api/fiscal/v2/gas/units/:id/readings': 'empresa',
  // Notas e o que nasce delas: filtradas pelo dono da operação de origem.
  'GET /api/fiscal/v2/documents': 'dono',
  'GET /api/fiscal/v2/documents/:id': 'dono',
  'GET /api/fiscal/v2/documents/:id/calculation': 'dono',
  'GET /api/fiscal/v2/documents/:id/files': 'dono',
  'GET /api/fiscal/v2/files/:fileId/download': 'dono',
  'GET /api/fiscal/v2/documents/:id/deliveries': 'dono',
  'GET /api/fiscal/v2/documents/:id/returns': 'dono',
  'GET /api/fiscal/v2/documents/:id/mdfe': 'dono',
  'GET /api/fiscal/v2/transport-services': 'dono',
  'GET /api/fiscal/v2/transport-services/:id': 'dono',
  'GET /api/fiscal/v2/dce/declarations': 'dono',
  'GET /api/fiscal/v2/dce/declarations/:id': 'dono',
  'GET /api/fiscal/v2/manifests': 'dono',
  'GET /api/fiscal/v2/manifests/:id': 'dono',
  'GET /api/fiscal/v2/manifests/open-alerts': 'dono',
  'POST /api/fiscal/v2/exports': 'dono',
  'GET /api/fiscal/v2/exports': 'dono',
  'GET /api/fiscal/v2/exports/:id': 'dono',
  'GET /api/fiscal/v2/exports/:id/download': 'dono',
  'POST /api/fiscal/v2/documents/download-selection': 'dono',
  'GET /api/sales/:saleId/fiscal-documents': 'dono',
  'GET /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents': 'dono',
  'GET /api/pos/sales/:id/fiscal-documents': 'dono',
  'GET /api/fiscal/v2/auto-issue/pendings': 'dono',
  'GET /api/fiscal/v2/alerts/sales-without-document': 'dono',
  'GET /api/fiscal/v2/alerts/year-end-pending': 'dono',
  'GET /api/fiscal/v2/alerts/buyers-to-identify': 'dono',
  'GET /api/fiscal/v2/alerts/authority-divergences': 'dono',
  // Catálogo de referência.
  'GET /api/fiscal/v2/models': 'catalogo',
});
