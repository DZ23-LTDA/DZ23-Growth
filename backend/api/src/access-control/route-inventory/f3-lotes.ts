import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-E8: pagamento em lote com aprovação por alçada. Antes do corpo, a rota exige `payment_batches.<ação>`
 * (create monta/altera/manda para aprovação; approve aprova, recusa, resolve item a conferir e cancela pagamento agendado; edit envia
 * o lote aprovado; delete cancela) ou `finance_setup.<ação>` nas alçadas (perfil vazio: 403 ACCESS_*).
 * Depois, sobre o LOTE: conta de saída e centro de custo de todo item no escopo do perfil (senão 404).
 * Quem montou ou alterou a revisão atual não aprova (403 PAYMENT_APPROVER_IS_CREATOR) — regra repetida no
 * banco. Dinheiro só sai com o lote aprovado pela alçada; sem parceiro: 503 "Pronto, aguardando credencial".
 */
const BATCH = 'F3-E8: depois, a conta de saída e o centro de custo de todo item precisam estar no escopo do perfil (senão 404).';

export const paymentBatchesRouteAccess: RouteAccessFragment = {
  name: 'f3-lotes',
  routes: {
    'GET /api/finance/payment-batches': deny([['payment_batches', 'view']], 'F3-E8: depois, só lotes de contas e centros de custo no escopo do perfil.'),
    'POST /api/finance/payment-batches': deny([['payment_batches', 'create']], 'F3-E8: depois, conta de saída e parcelas (centro de custo) no escopo do perfil; só parcela a pagar em aberto, uma vez em lote vivo.'),
    'GET /api/finance/payment-batches/:id': deny([['payment_batches', 'view']], BATCH),
    'PATCH /api/finance/payment-batches/:id/items': deny([['payment_batches', 'create']], `${BATCH} Nova revisão: as aprovações anteriores deixam de valer.`),
    'POST /api/finance/payment-batches/:id/submit': deny([['payment_batches', 'create']], BATCH),
    'POST /api/finance/payment-batches/:id/approve': deny([['payment_batches', 'approve']], `${BATCH} Quem montou/alterou não aprova (403); a mesma pessoa não aprova duas vezes.`),
    'POST /api/finance/payment-batches/:id/reject': deny([['payment_batches', 'approve']], `${BATCH} Quem montou/alterou não decide.`),
    'POST /api/finance/payment-batches/:id/send': deny([['payment_batches', 'edit']], `${BATCH} Só lote aprovado pela alçada; sem parceiro: 503.`),
    'POST /api/finance/payment-batches/:id/cancel': deny([['payment_batches', 'delete']], `${BATCH} Só antes do envio.`),
    'POST /api/finance/payment-batches/:id/items/:line/resolve': deny([['payment_batches', 'approve']], `${BATCH} Só item "a conferir" (o parceiro não confirmou o cancelamento).`),
    'POST /api/finance/payment-batches/:id/items/:line/cancel-scheduled': deny([['payment_batches', 'approve']],
      `${BATCH} F3-FIX16: cancela no parceiro o pagamento agendado (ou o item não enviado de lote já enviado), com motivo; recusa do parceiro → 409 e nada muda.`),
    'GET /api/finance/approval-policies': deny([['finance_setup', 'view']], 'F3-E8: alçadas de aprovação do pagamento em lote.'),
    'GET /api/finance/payment-batches/approval-policies': deny([['payment_batches', 'create']], 'F3-FIX11: as mesmas faixas, só leitura, para quem monta lote (sem exigir finance_setup).'),
    'PUT /api/finance/approval-policies': deny([['finance_setup', 'edit']], 'F3-E8: troca as faixas de alçada (sem sobreposição; o banco confere).'),
  },
};
