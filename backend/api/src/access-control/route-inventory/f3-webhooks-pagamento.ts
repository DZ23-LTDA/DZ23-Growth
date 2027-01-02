import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-E5: webhooks de pagamento e pagamentos sem título. As rotas públicas não têm sessão: a prova de
 * origem é a assinatura (Stripe: HMAC com carimbo de tempo), o token fixo do parceiro (tempo constante) ou o
 * token secreto no caminho (Pix: 32 bytes, só o hash no banco) — inválido → 400/404 sem gravar nada — e a
 * reconsulta ao provedor antes de qualquer baixa. As internas exigem o perfil antes do corpo.
 */
const PUBLIC_PAYMENTS = 'F3-E5: aviso de pagamento do provedor; Stripe assinado (HMAC + carimbo, 5 min) ou token fixo do parceiro em tempo constante; inválido → 400 sem detalhe e nada gravado; '
  + 'evento repetido → 200 sem efeito; reconsulta ao provedor antes da baixa; a empresa vem da cobrança (find_charge_owner), nunca do corpo.';
const PUBLIC_PIX = 'F3-E5: aviso do Pix (padrão do BCB, sem assinatura); token secreto de 32 bytes no caminho (só o hash no banco; desconhecido → 404) diz a empresa; '
  + 'só dá baixa se o PSP confirmar pago na reconsulta; cobrança de outra empresa é ignorada.';

export const paymentWebhooksRouteAccess: RouteAccessFragment = {
  name: 'f3-webhooks-pagamento',
  routes: {
    'POST /api/webhooks/payments/:provider': reason('public', PUBLIC_PAYMENTS),
    'POST /api/webhooks/pix/:hookToken': reason('public', PUBLIC_PIX),
    'POST /api/webhooks/pix/:hookToken/:kind': reason('public', `${PUBLIC_PIX} Sufixo /pix, /rec ou /cobr que o padrão acrescenta à URL registrada.`),
    'GET /api/finance/unapplied-payments': deny([['finance_receivables', 'approve']], 'F3-E5: pagamentos sem título da empresa (dinheiro recebido que não virou baixa); sem dono por registro: "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'POST /api/finance/unapplied-payments/:id/resolve': deny([['finance_receivables', 'approve']],
      'F3-E5: resolve uma vez; "só os seus" → 403 ACCESS_OWN_ONLY; "aplicar em outra parcela" dá a baixa com o escopo de conta e centro de custo de quem resolve (fora → 403 FINANCE_SCOPE_DENIED).'),
    'GET /api/finance/payment-notices/stopped': deny([['finance_receivables', 'approve']], 'REQ-F3-020: avisos de pagamento da empresa que não viraram baixa e estornos avisados ainda sem registro.'),
    'POST /api/finance/payment-notices/:chargeId/retry': deny([['finance_receivables', 'approve']],
      'REQ-F3-020: pergunta de novo ao provedor; a baixa é uma por cobrança; o pedido fica na trilha.'),
    'POST /api/finance/refund-notices/:noticeId/retry': deny([['finance_receivables', 'approve']],
      'REQ-F3-020: registra de novo um estorno avisado; só entra o que falta para o total do provedor; o pedido fica na trilha.'),
    'POST /api/finance/pix/webhook': deny([['finance_setup', 'edit']], 'F3-E5: registra a URL do aviso no PSP Pix da empresa (token novo; o anterior é revogado depois que o PSP aceita).'),
  },
};
