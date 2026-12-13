import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-G2: envio da nota ao cliente e ao contador e exportação por competência. Decide pelo perfil ANTES de qualquer leitura
 * (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - configuração do envio automático (padrão DESLIGADO): ler é fiscal_setup: ver; ligar/desligar e guardar o e-mail do contador
 *     é fiscal_setup: APROVAR;
 *   - enviar a nota (cliente ou contador): fiscal: editar, idempotente por chave, só nota autorizada; "só os seus" pelo dono da
 *     operação de origem (nota de outro → 404); o histórico de envios é fiscal: ver (e-mail mascarado);
 *   - exportação por competência: pedir, listar, ver e baixar é fiscal: ver (como a lei do plano manda); "só os seus" exporta só as
 *     notas da própria operação e nenhum XML recebido; o link do pacote é curto (300 s, até 900 s) e vale por 7 dias;
 *   - link do e-mail: público, token assinado + registro do envio no banco; qualquer falha é o mesmo 404; 30/min por IP.
 *   - F4-SRV-TELAS: ZIP da seleção da lista — pedir é fiscal: ver (como o download individual); o link público é assinado, curto
 *     e leva o "só os seus" de quem pediu; o ZIP é montado na hora (nada derivado fica guardado).
 */
const SELF = 'F4-G2: "só os seus" pelo dono da operação de origem; nota de outro → 404.';

export const fiscalDeliveryRouteAccess: RouteAccessFragment = {
  name: 'f4-envio-fiscal',
  routes: {
    'GET /api/fiscal/v2/delivery-settings/:establishmentId': deny([['fiscal_setup', 'view']], 'F4-G2: padrão desligado.'),
    'PUT /api/fiscal/v2/delivery-settings/:establishmentId': deny([['fiscal_setup', 'approve']], 'F4-G2: liga/desliga o envio automático; trilha com e-mail mascarado.'),
    'POST /api/fiscal/v2/documents/:id/deliveries': deny([['fiscal', 'edit']], `${SELF} Idempotente por chave; só nota autorizada; nota sem valor fiscal nunca vai ao contador.`),
    'GET /api/fiscal/v2/documents/:id/deliveries': deny([['fiscal', 'view']], `${SELF} E-mail mascarado.`),
    'POST /api/fiscal/v2/exports': deny([['fiscal', 'view']], 'F4-G2: pede a exportação da competência; o worker gera; "só os seus" exporta só as próprias notas.'),
    'GET /api/fiscal/v2/exports': deny([['fiscal', 'view']], 'F4-G2: "só os seus" lista só os próprios pedidos.'),
    'GET /api/fiscal/v2/exports/:id': deny([['fiscal', 'view']], 'F4-G2: exportação de outra empresa → 404.'),
    'GET /api/fiscal/v2/exports/:id/download': deny([['fiscal', 'view']], 'F4-G2: URL assinada curta (300 s padrão, até 900 s); pacote vale 7 dias.'),
    'POST /api/fiscal/v2/documents/download-selection': deny([['fiscal', 'view']],
      `F4-SRV-TELAS: link curto (300 s) do ZIP da seleção (até 50 notas, 200 arquivos, 25 MB); a mesma permissão do download individual. ${SELF}`),
    'GET /api/public/fiscal/selection': reason('public', 'F4-SRV-TELAS: ZIP da seleção (?t=token assinado (HMAC), 300 s, com o "só os seus" de quem pediu); notas e arquivos relidos no banco e sha256 conferido; qualquer falha do link é o mesmo 404; 10/min por IP.'),
    'GET /api/public/fiscal/files': reason('public', 'F4-G2: link do e-mail da nota (?t=token assinado) (HMAC) + envio registrado no banco, no prazo e nota ainda autorizada; 302 para URL de armazenamento de 60 s; qualquer falha é o mesmo 404; 30/min por IP.'),
  },
};
