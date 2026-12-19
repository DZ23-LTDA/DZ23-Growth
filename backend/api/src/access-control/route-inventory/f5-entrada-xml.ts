import { byRecord } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-C3: entrada de compra pelo XML da nota recebida. Antes do corpo (preValidation): sessão → empresa da sessão → RBAC
 * `workspace:data:*` → perfil no recurso `purchases` (significado da A1: create cria "… recebimento e entrada por XML";
 * view consulta; approve ACEITA divergência com o pedido — conferido no serviço quando a confirmação traz aceite). Perfil
 * sem a ação recebe 403 ACCESS_* antes de qualquer leitura que revele existência. Depois, com o registro: nota de outra
 * empresa → 404 igual à inexistente; pedido de unidade fora do alcance ou de outro dono com "só os seus" → 404 do pedido;
 * depósito de unidade fora do alcance → 422 igual ao inexistente; nota já entrada → 409 (o recebimento só aparece para quem
 * o vê). F5-H2: a nota recebida não tem dono na empresa — "só os seus" recebe 403 ACCESS_OWN_ONLY nas três rotas.
 */
export const purchaseXmlEntryRouteAccess: RouteAccessFragment = {
  name: 'f5-entrada-xml',
  routes: {
    'POST /api/purchases/xml-entries/preview': byRecord([['purchases', 'create']],
      'F5-C3: prévia da entrada por XML (itens, sugestão de vínculo, custo do XML rateado, divergências com o pedido e previewHash; custo médio estimado fora do hash e só para quem vê custo). Não grava nada.'),
    'POST /api/purchases/xml-entries': byRecord([['purchases', 'create']],
      'F5-C3: confirma a entrada (uma por nota: nota travada → recebimento de origem xml → razão → pedido → entrada da nota); idempotente pela idempotencyKey; aceitar divergência exige também purchases.approve (403).'),
    'GET /api/purchases/xml-entries/:receivedDocumentId': byRecord([['purchases', 'view']],
      'F5-C3: situação da nota para a entrada (já entrou? por onde? pode entrar?); nota de outra empresa → 404.'),
  },
};
