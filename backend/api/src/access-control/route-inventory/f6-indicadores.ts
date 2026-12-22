import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F6-I1: resumo operacional dos Relatórios calculado no servidor. Só leitura, sem corpo. Ordem (ADR-0009 §2.6): sessão
 * (401) → empresa ativa da sessão (`companyId` de outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC de leitura → perfil,
 * tudo no `preValidation`, ANTES de ler a consulta: quem não vê NENHUMA das fontes dos blocos (clientes, vendas/funil,
 * tarefas, produtos, conversas, contas a receber, caixa) → 403 ACCESS_ACTION_DENIED. Depois: consulta (400/422) → uma
 * transação READ ONLY REPEATABLE READ com tempo-limite (503 REPORT_TIMEOUT), com o acesso de quem vê: bloco sem acesso à
 * fonte sai `null` em `restricted`; bloco de módulo desligado não aparece; "só os seus"/escopo/unidade → `partial`.
 */
export const operationalSummaryRouteAccess: RouteAccessFragment = {
  name: 'f6-indicadores',
  routes: {
    'GET /api/reports/indicators/operational-summary': deny(
      [['customers', 'view'], ['sales', 'view'], ['tasks', 'view'], ['products', 'view'], ['inbox', 'view'], ['finance_receivables', 'view'], ['pos', 'view']],
      'F6-I1: sessão → empresa da sessão → RBAC → perfil no preValidation, antes da consulta; basta ver UMA fonte dos blocos (sem nenhuma → 403). '
        + 'Cada bloco com o acesso da SUA fonte e o módulo ligado: sem acesso → null + restricted; módulo desligado → bloco ausente; leitura READ ONLY REPEATABLE READ com tempo-limite.',
    ),
  },
};
