import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-D6: DDA — boletos emitidos contra a empresa viram contas a pagar sugeridas. Antes do corpo, a rota exige
 * `payment_batches.view` (lista) ou `payment_batches.create` (sincronizar, lançar, vincular, ignorar — A1:
 * "create monta lote e lança DDA"); perfil vazio: 403 ACCESS_*. Depois, o escopo de centro de custo e conta
 * do perfil vale: lançar com centro fora → 403 FINANCE_SCOPE_DENIED; boleto ligado a título fora do escopo
 * some da lista e responde 404; parcela fora do escopo no vínculo → 404. Sem parceiro: 503
 * PAYMENT_PARTNER_NOT_CONFIGURED "Pronto, aguardando credencial". Nada é pago aqui (o pagamento é o lote, E8).
 */
const DECISION = 'F3-D6: depois, o escopo de centro de custo e conta do perfil (título fora → 403/404); sem parceiro: 503.';

export const ddaRouteAccess: RouteAccessFragment = {
  name: 'f3-dda',
  routes: {
    'GET /api/finance/dda': deny([['payment_batches', 'view']], 'F3-D6: boletos do DDA; ligado a título fora do escopo do perfil não aparece (partial). F3-FIX11: sem parceiro, 200 com partner.configured false e o motivo.'),
    'POST /api/finance/dda/sync': deny([['payment_batches', 'create']], 'F3-D6: busca no parceiro e guarda os boletos novos (não duplica); sem parceiro: 503.'),
    'POST /api/finance/dda/:id/launch': deny([['payment_batches', 'create']], `${DECISION} Cria título a pagar origem dda e o fornecedor pelo documento; linha inválida → 422.`),
    'POST /api/finance/dda/:id/link': deny([['payment_batches', 'create']], `${DECISION} Liga a parcela a pagar aberta do mesmo fornecedor e valor; não cria título.`),
    'POST /api/finance/dda/:id/ignore': deny([['payment_batches', 'create']], `${DECISION} Ignora com motivo.`),
  },
};
