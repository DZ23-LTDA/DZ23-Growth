import { ROUTE_ACCESS_FRAGMENTS } from './index.js';

/**
 * F5-H2 (REQ-F5-101, REQ-F5-103): escopo de "só os seus" de TODA rota da F5 decidida pelo perfil (fragmentos `f5-*`), no
 * molde do `f4-own-scope.ts` da F4. O portão (`requireAccess`) deixa passar quem tem a concessão "só os seus"; o que a rota
 * faz DEPOIS decide se vaza. Cada rota declara um escopo:
 *   - `dono`: filtra pelo dono do registro (turno aberto pela pessoa no PDV — ADR-0008 H13 —, técnico ou vendedor da OS,
 *     profissional do agendamento, quem criou a compra): registro de outra pessoa → 404 igual ao inexistente; lista e
 *     contadores só do que é dela; criar só cria o que é dela;
 *   - `profissional`: agenda de UM profissional pedida pelo parâmetro (expediente, folgas, horários livres): o de outra pessoa
 *     → 403 ACCESS_OWN_ONLY; o próprio passa;
 *   - `empresa`: dado ou ação da empresa inteira, sem dono por registro (estoque, depósitos e configurações do estoque,
 *     conciliação de cartões, custo de compra e alerta de custo, regra de alçada, entrada pela nota recebida, MUDAR a regra de
 *     aceite e CRIAR modelo de checklist da OS, configurar terminal, reabrir/forçar/aceitar divergência de turno, desativar
 *     aparelho) — "só os seus" recebe 403 `ACCESS_OWN_ONLY` (`requireCompanyWideAccess`; falha fechada: não há o que filtrar);
 *   - `cadastro`: cadastro da empresa que quem só tem os seus precisa para trabalhar, sem valor nem dado de outra pessoa (o
 *     terminal do caixa, os aparelhos do terminal, o estado da maquininha, LER a regra de aceite e os modelos de checklist da
 *     OS, os técnicos da OS — só id e nome — e os depósitos para o pedido de compra) — visível sem filtro.
 * A matriz `tests/f5-matriz-de-acesso.test.ts` exige que toda rota F5 decidida pelo perfil esteja aqui (e só elas) e confere,
 * no portão real, com um perfil "tudo só os seus", que cada rota `empresa` recusa com 403 *_OWN_ONLY e que nenhuma
 * `dono`/`cadastro` recusa por inteiro.
 */
export type F5OwnScope = 'dono' | 'profissional' | 'empresa' | 'cadastro';

/**
 * Rotas em que BASTA UMA das ações dos `checks` da decisão (o portão usa `requireAnyAccess`); nas outras, todas são exigidas.
 */
export const F5_ANY_ACTION_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/pos/v2/shifts/:id/closing-preview',
  'GET /api/pos/v2/offline-sales/:id/resolve-preview',
]);

export const F5_OWN_SCOPE: Readonly<Record<string, F5OwnScope>> = Object.freeze({
  // Agenda (f5-agenda): pelo profissional do agendamento.
  'GET /api/appointments': 'dono',
  'POST /api/appointments': 'dono',
  'GET /api/appointments/availability': 'profissional',
  // Correção O8 (P-E6-a): a equipe (só id e nome) é cadastro de trabalho de quem só tem a própria agenda.
  'GET /api/appointments/professionals': 'cadastro',
  'GET /api/appointments/:id': 'dono',
  'POST /api/appointments/:id/opportunity': 'dono',
  'POST /api/appointments/:id/reschedule': 'dono',
  'POST /api/appointments/:id/status': 'dono',
  'GET /api/appointments/professionals/:memberId/working-hours': 'profissional',
  'PUT /api/appointments/professionals/:memberId/working-hours': 'profissional',
  'GET /api/appointments/professionals/:memberId/time-off': 'profissional',
  'POST /api/appointments/professionals/:memberId/time-off': 'profissional',
  'DELETE /api/appointments/time-off/:id': 'dono',
  // Compras (f5-compras, f5-recebimentos, f5-devolucao-compra, f5-entrada-xml, f5-compra-a-pagar): pedido, cotação, recebimento,
  // devolução e vínculo nota × recebimento pelo criador (`dono`); alçada, entrada pela nota recebida (XML), custo de compra e
  // alerta de custo são da empresa inteira (`empresa`); os depósitos para o pedido são cadastro de trabalho (`cadastro`).
  'GET /api/purchases/orders': 'dono',
  'POST /api/purchases/orders': 'dono',
  'GET /api/purchases/orders/:id': 'dono',
  'PATCH /api/purchases/orders/:id': 'dono',
  'POST /api/purchases/orders/:id/submit': 'dono',
  'GET /api/purchases/orders/:id/preview': 'dono',
  'POST /api/purchases/orders/:id/approve': 'dono',
  'POST /api/purchases/orders/:id/reject': 'dono',
  'POST /api/purchases/orders/:id/cancel': 'dono',
  'GET /api/purchases/orders/:id/timeline': 'dono',
  'GET /api/purchases/approval-rule': 'empresa',
  'PUT /api/purchases/approval-rule': 'empresa',
  // FIX-O7: quem compra só os seus escolhe o depósito do próprio pedido (cadastro, sem saldo nem custo).
  'GET /api/purchases/locations': 'cadastro',
  'GET /api/purchases/quotations': 'dono',
  'POST /api/purchases/quotations': 'dono',
  'GET /api/purchases/quotations/:id': 'dono',
  'POST /api/purchases/quotations/:id/proposals': 'dono',
  'GET /api/purchases/quotations/:id/comparison': 'dono',
  'POST /api/purchases/quotations/:id/choose': 'dono',
  'POST /api/purchases/quotations/:id/cancel': 'dono',
  'GET /api/purchases/receipts': 'dono',
  'POST /api/purchases/receipts': 'dono',
  'GET /api/purchases/receipts/:id': 'dono',
  'PUT /api/purchases/receipts/:id/lines': 'dono',
  'GET /api/purchases/receipts/:id/preview': 'dono',
  'POST /api/purchases/receipts/:id/confirm': 'dono',
  'POST /api/purchases/receipts/:id/cancel': 'dono',
  'GET /api/purchases/returns': 'dono',
  'GET /api/purchases/returns/:id': 'dono',
  'POST /api/purchases/returns/preview': 'dono',
  'POST /api/purchases/returns': 'dono',
  'POST /api/purchases/xml-entries/preview': 'empresa',
  'POST /api/purchases/xml-entries': 'empresa',
  'GET /api/purchases/xml-entries/:receivedDocumentId': 'empresa',
  'POST /api/purchases/receipt-note-links': 'dono',
  // FIX-O10B: "a nota é de outra compra" é decisão da empresa (aprovar compras), sem dono por registro.
  'POST /api/purchases/receipt-note-dismissals': 'empresa',
  'GET /api/purchases/products/purchase-costs': 'empresa',
  'GET /api/purchases/costs/alerts': 'empresa',
  // Estoque (f5-depositos, f5-estoque, f5-lotes, f5-reservas-transferencias, f5-inventario, f5-producao, f5-indicadores):
  // saldo, custo e depósito são da empresa — nenhum registro tem dono.
  'GET /api/inventory/v2/locations': 'empresa',
  'POST /api/inventory/v2/locations': 'empresa',
  'PATCH /api/inventory/v2/locations/:id': 'empresa',
  'GET /api/inventory/v2/settings': 'empresa',
  'PUT /api/inventory/v2/settings': 'empresa',
  'GET /api/inventory/v2/balances': 'empresa',
  'GET /api/inventory/v2/movements': 'empresa',
  'POST /api/inventory/v2/movements': 'empresa',
  'GET /api/inventory/v2/movements/:id/reverse-preview': 'empresa',
  'POST /api/inventory/v2/movements/:id/reverse': 'empresa',
  'POST /api/inventory/v2/reconciliation': 'empresa',
  'GET /api/inventory/v2/lots': 'empresa',
  'GET /api/inventory/v2/lots/expiry-alerts': 'empresa',
  'PATCH /api/inventory/v2/lots/:id': 'empresa',
  'GET /api/inventory/v2/reservations': 'empresa',
  'POST /api/inventory/v2/reservations': 'empresa',
  'POST /api/inventory/v2/reservations/:id/release': 'empresa',
  'GET /api/inventory/v2/blocks': 'empresa',
  'POST /api/inventory/v2/blocks': 'empresa',
  'POST /api/inventory/v2/blocks/:id/release': 'empresa',
  'GET /api/inventory/v2/transfers': 'empresa',
  'GET /api/inventory/v2/transfers/:id': 'empresa',
  'POST /api/inventory/v2/transfers': 'empresa',
  'GET /api/inventory/v2/transfers/:id/preview': 'empresa',
  'POST /api/inventory/v2/transfers/:id/complete': 'empresa',
  'POST /api/inventory/v2/transfers/:id/cancel': 'empresa',
  'GET /api/inventory/v2/counts': 'empresa',
  'GET /api/inventory/v2/counts/:id': 'empresa',
  'POST /api/inventory/v2/counts': 'empresa',
  'POST /api/inventory/v2/counts/:id/items': 'empresa',
  'POST /api/inventory/v2/counts/:id/close': 'empresa',
  'GET /api/inventory/v2/counts/:id/review': 'empresa',
  'POST /api/inventory/v2/counts/:id/approve': 'empresa',
  'POST /api/inventory/v2/counts/:id/cancel': 'empresa',
  'GET /api/inventory/v2/boms': 'empresa',
  'GET /api/inventory/v2/boms/:id': 'empresa',
  'POST /api/inventory/v2/boms': 'empresa',
  'GET /api/inventory/v2/production-orders': 'empresa',
  'GET /api/inventory/v2/production-orders/:id': 'empresa',
  'POST /api/inventory/v2/production-orders': 'empresa',
  'GET /api/inventory/v2/production-orders/:id/preview': 'empresa',
  'POST /api/inventory/v2/production-orders/:id/complete': 'empresa',
  'POST /api/inventory/v2/production-orders/:id/cancel': 'empresa',
  'GET /api/inventory/v2/production-orders/:id/reverse-preview': 'empresa',
  'POST /api/inventory/v2/production-orders/:id/reverse': 'empresa',
  'GET /api/inventory/v2/analytics/abc': 'empresa',
  'GET /api/inventory/v2/analytics/turnover': 'empresa',
  'GET /api/inventory/v2/analytics/replenishment': 'empresa',
  // Conciliação de cartões (f5-conciliacao-cartoes): arquivo do adquirente e casamentos da empresa.
  'GET /api/card-reconciliation/files': 'empresa',
  'POST /api/card-reconciliation/files': 'empresa',
  'GET /api/card-reconciliation/files/:id': 'empresa',
  'POST /api/card-reconciliation/files/:id/match': 'empresa',
  'GET /api/card-reconciliation/matches': 'empresa',
  'GET /api/card-reconciliation/matches/:id': 'empresa',
  'POST /api/card-reconciliation/confirm-preview': 'empresa',
  'POST /api/card-reconciliation/confirm': 'empresa',
  'POST /api/card-reconciliation/matches/:id/undo': 'empresa',
  'GET /api/card-reconciliation/pending': 'empresa',
  // PDV (f5-pdv-*): "só os seus" pelo dono do turno (quem abriu, ADR-0008 §2.2 / H13); configurar e aprovar = empresa inteira.
  'GET /api/pos/v2/terminals': 'cadastro',
  'POST /api/pos/v2/terminals': 'empresa',
  'PATCH /api/pos/v2/terminals/:id': 'empresa',
  // Correção O8 (P-D7-c): o operador lê as configurações do caixa (cadastro de trabalho); gravar é da empresa inteira.
  'GET /api/pos/v2/settings': 'cadastro',
  'PUT /api/pos/v2/settings': 'empresa',
  'POST /api/pos/v2/shifts': 'dono',
  'GET /api/pos/v2/shifts/current': 'dono',
  'GET /api/pos/v2/shifts/:id': 'dono',
  'GET /api/pos/v2/shifts/:id/history': 'dono',
  'GET /api/pos/v2/shifts/:id/closing-preview': 'dono',
  'POST /api/pos/v2/shifts/:id/cash-movements': 'dono',
  'POST /api/pos/v2/shifts/:id/start-closing': 'dono',
  'POST /api/pos/v2/shifts/:id/cancel-closing': 'dono',
  'POST /api/pos/v2/shifts/:id/close': 'dono',
  'POST /api/pos/v2/shifts/:id/accept-divergence': 'empresa',
  'POST /api/pos/v2/shifts/:id/reopen': 'empresa',
  'POST /api/pos/v2/shifts/:id/force-close': 'empresa',
  'GET /api/pos/v2/tef/connection': 'cadastro',
  'GET /api/pos/v2/tef/transactions': 'dono',
  'GET /api/pos/v2/tef/transactions/:id': 'dono',
  'GET /api/pos/v2/tef/shifts/:shiftId/summary': 'dono',
  'POST /api/pos/v2/tef/transactions': 'dono',
  'POST /api/pos/v2/tef/transactions/:id/check': 'dono',
  'POST /api/pos/v2/tef/transactions/:id/cancel': 'dono',
  'POST /api/pos/v2/sales/preview': 'dono',
  'POST /api/pos/v2/sales': 'dono',
  'GET /api/pos/v2/sales': 'dono',
  'GET /api/pos/v2/sales/:id': 'dono',
  'GET /api/pos/v2/sales/:id/receipt': 'dono',
  'POST /api/pos/v2/sales/:id/receipt/prints': 'dono',
  'GET /api/pos/v2/terminals/:id/receipt-header': 'cadastro',
  'GET /api/pos/v2/sales/:id/cancel-preview': 'dono',
  'POST /api/pos/v2/sales/:id/cancel': 'dono',
  'POST /api/pos/v2/devices': 'dono',
  'GET /api/pos/v2/devices': 'cadastro',
  'POST /api/pos/v2/devices/:id/heartbeat': 'dono',
  'POST /api/pos/v2/devices/:id/deactivate': 'empresa',
  'POST /api/pos/v2/devices/:id/sales': 'dono',
  'GET /api/pos/v2/offline-sales': 'dono',
  'GET /api/pos/v2/offline-sales/:id/resolve-preview': 'dono',
  'POST /api/pos/v2/offline-sales/:id/stock-now': 'dono',
  'POST /api/pos/v2/offline-sales/:id/reverse': 'dono',
  'POST /api/pos/v2/offline-sales/:id/approve': 'empresa',
  'POST /api/pos/v2/offline-sales/:id/contest': 'empresa',
  // F5-H3: visão do caixa do Início e do sino — "só os seus" conta só os turnos que a pessoa abriu e as vendas offline do turno dela.
  'GET /api/pos/v2/overview': 'dono',
  // F5-R1: relatório de vendas do caixa — "só os seus" soma só as vendas dos turnos que a pessoa abriu; outro vendedor = 404.
  'GET /api/pos/v2/reports/sales': 'dono',
  'GET /api/pos/v2/reports/sales.csv': 'dono',
  // Ordem de serviço (f5-ordens-servico, f5-os-execucao, f5-os-faturamento): pelo técnico OU vendedor da OS.
  'GET /api/service-orders': 'dono',
  'POST /api/service-orders': 'dono',
  // O técnico "só os seus" lê a regra de aceite (sabe se colhe o aceite); mudar é da empresa inteira.
  'GET /api/service-orders/settings': 'cadastro',
  'PUT /api/service-orders/settings': 'empresa',
  // O técnico "só os seus" responde o checklist da OS dele pelo modelo (itens e tipos, sem valor nem dado de pessoa).
  'GET /api/service-orders/checklist-templates': 'cadastro',
  'POST /api/service-orders/checklist-templates': 'empresa',
  'PATCH /api/service-orders/checklist-templates/:id': 'empresa',
  // FIX-O7 (P-b): o técnico/vendedor "só os seus" escolhe o técnico da OS dele pelo nome (só id e nome, sem e-mail).
  'GET /api/service-orders/technicians': 'cadastro',
  'GET /api/service-orders/:id': 'dono',
  'PATCH /api/service-orders/:id': 'dono',
  'GET /api/service-orders/:id/events': 'dono',
  'POST /api/service-orders/:id/transition': 'dono',
  'POST /api/service-orders/:id/cancel': 'dono',
  'PUT /api/service-orders/:id/checklist': 'dono',
  'POST /api/service-orders/:id/photos': 'dono',
  'DELETE /api/service-orders/:id/photos/:attachmentId': 'dono',
  'GET /api/service-orders/:id/attachments/:attachmentId/download': 'dono',
  'GET /api/service-orders/:id/acceptance-preview': 'dono',
  'POST /api/service-orders/:id/acceptance': 'dono',
  'POST /api/service-orders/:id/schedule': 'dono',
  'GET /api/service-orders/:id/parts': 'dono',
  'POST /api/service-orders/:id/parts/returns': 'dono',
  'GET /api/service-orders/:id/labor': 'dono',
  'POST /api/service-orders/:id/labor/start': 'dono',
  'POST /api/service-orders/:id/labor/manual': 'dono',
  'POST /api/service-orders/:id/labor/:entryId/stop': 'dono',
  'POST /api/service-orders/:id/labor/:entryId/cancel': 'dono',
  'GET /api/service-orders/:id/billing/preview': 'dono',
  'POST /api/service-orders/:id/billing': 'dono',
});

/** Só as leituras (toda exigência é `ver`), como o `F4_VIEW_OWN_SCOPE` da F4. */
export const F5_VIEW_OWN_SCOPE: Readonly<Record<string, F5OwnScope>> = Object.freeze(Object.fromEntries(
  ROUTE_ACCESS_FRAGMENTS.filter((fragment) => fragment.name.startsWith('f5-'))
    .flatMap((fragment) => Object.entries(fragment.routes))
    .filter(([route, decision]) => decision.kind === 'profile' && decision.checks.every(([, action]) => action === 'view') && route in F5_OWN_SCOPE)
    .map(([route]) => [route, F5_OWN_SCOPE[route]!]),
));
