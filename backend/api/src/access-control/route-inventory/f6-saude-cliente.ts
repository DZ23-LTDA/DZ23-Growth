import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F6-I2: saúde do cliente calculada no servidor. Só leitura, sem corpo. Ordem (ADR-0009 §2.6), tudo no `preValidation`,
 * antes de ler a consulta: sessão (401) → empresa ativa da sessão (403) → RBAC de leitura → perfil com clientes: ver E
 * relatórios: ver (sem um deles → 403 ACCESS_ACTION_DENIED). Depois: consulta (400) → uma transação READ ONLY.
 */
export const customerHealthRouteAccess: RouteAccessFragment = {
  name: 'f6-saude-cliente',
  routes: {
    'GET /api/reports/indicators/customer-health': deny(
      [['customers', 'view'], ['reports', 'view']],
      'F6-I2: exige os DOIS (clientes: ver e relatórios: ver) no preValidation, antes da consulta. "Só os seus" em clientes, vendas, conversas e tarefas filtra; '
        + 'financeiro só entra com contas a receber: ver livre, senão o fator sai neutro e a fonte vai em restricted; leitura READ ONLY REPEATABLE READ com tempo-limite.',
    ),
  },
};
