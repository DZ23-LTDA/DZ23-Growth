import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-C8: relatório de vendas e resumo do cliente. O relatório decide por `sales.view` ANTES de ler a
 * consulta (perfil vazio: 403); "só os seus" (vendedor) soma só as vendas dele, inclusive nos totais e
 * no agrupamento por vendedor; colunas de recebíveis só para quem vê todos os títulos a receber
 * (`finance_receivables.view` sem "só os seus" e sem limite de conta/centro de custo), senão `null`
 * com `restricted: true`. O resumo do cliente exige ver a pessoa (como `GET /api/parties/:id`); cada
 * parte (vendas, recebíveis, consulta de crédito) vem `null` e listada em `restricted` sem o acesso dela.
 */
const RECEIVABLES = 'colunas de recebíveis só com finance_receivables.view livre (sem "só os seus", sem limite de conta/centro de custo); senão null + restricted.';

export const salesReportsRouteAccess: RouteAccessFragment = {
  name: 'f2-relatorios-vendas',
  routes: {
    'GET /api/sales/reports/summary': deny([['sales', 'view']], `F2-C8: "só os seus" soma só as vendas do dono (totais, grupos e groupBy=vendedor); ${RECEIVABLES}`),
    'GET /api/sales/reports/summary.csv': deny([['sales', 'view']], `F2-C8: o mesmo relatório em CSV (BOM, ";"), com o mesmo filtro "só os seus"; ${RECEIVABLES}`),
    'GET /api/parties/:id/summary': byRecord([['customers', 'view'], ['suppliers', 'view']], 'F2-C8: ver a pessoa (papéis → customers/suppliers, com o dono para "só os seus"), senão 404; vendas com sales.view ("só os seus" só as dele), recebíveis com finance_receivables.view livre, última consulta com credit_checks.view; sem o acesso, a parte vem null e listada em restricted. Pessoa anonimizada (LGPD): nada de consulta de crédito (situação e data null, anonymized: true).'),
  },
};
