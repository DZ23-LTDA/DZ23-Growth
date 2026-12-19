import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-H3: visão agregada do caixa para o Início e o sino (`GET /api/pos/v2/overview`). Decide pelo perfil ANTES de ler qualquer coisa
 * (preValidation): perfil sem "caixa: ver" recebe 403 ACCESS_*; módulo PDV desligado, 403. "Só os seus": só os turnos que a pessoa
 * abriu e as vendas offline do turno dela; unidade de negócio por lista (vazia = só registros sem unidade). Só leitura, em centavos
 * e contagens inteiras do servidor.
 */
export const posOverviewRouteAccess: RouteAccessFragment = {
  name: 'f5-pdv-visao',
  routes: {
    'GET /api/pos/v2/overview': deny([['pos', 'view']], 'F5-H3: turnos abertos, abertos há mais de 14 h e vendas offline com pendência; "só os seus" = os turnos que a pessoa abriu; unidade por lista.'),
  },
};
