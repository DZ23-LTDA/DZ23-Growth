import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-R1: relatório de vendas do caixa calculado no servidor (`GET /api/pos/v2/reports/sales` e o CSV venda a venda). Decide pelo perfil
 * ANTES de ler a consulta e qualquer dado (preValidation): perfil sem "caixa: ver" recebe 403 ACCESS_*; módulo PDV desligado, 403.
 * "Só os seus": só as vendas dos turnos que a pessoa abriu; pedir outro vendedor (ou o turno de outro operador) = 404 igual ao
 * inexistente. Unidade de negócio por lista (vazia = só registros sem unidade). Só leitura, centavos e milésimos inteiros do servidor.
 */
export const posSalesReportRouteAccess: RouteAccessFragment = {
  name: 'f5-pdv-relatorio',
  routes: {
    'GET /api/pos/v2/reports/sales': deny([['pos', 'view']], 'F5-R1: totais, cancelamentos, por forma de pagamento, vendedor e produto; "só os seus" = vendas dos turnos que a pessoa abriu; outro vendedor = 404.'),
    'GET /api/pos/v2/reports/sales.csv': deny([['pos', 'view']], 'F5-R1: CSV venda a venda do mesmo recorte do relatório; mesmas regras de acesso.'),
  },
};
