import { byRecord, deny, filter } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F6-B2: biblioteca de relatórios e catálogo de métricas. Só leitura, sem corpo. Ordem (ADR-0009 §2.6): sessão (401) →
 * empresa ativa da sessão (`companyId` de outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC de leitura → perfil, tudo no
 * `preValidation`, ANTES de ler a consulta → zod → uma transação READ ONLY REPEATABLE READ com tempo-limite (503
 * REPORT_TIMEOUT). Cada relatório exige o acesso da SUA fonte (`report.access`) e roda com o acesso de quem vê.
 *   - lista: só os relatórios que a pessoa pode abrir e cujo módulo está ligado (perfil sem nenhum → lista vazia);
 *   - executar: perfil que não abre nenhum relatório → 403 ACCESS_ACTION_DENIED (antes da consulta); chave desconhecida,
 *     sem a ação na fonte ou de módulo desligado → o MESMO 404 REPORT_NOT_FOUND (não revela que existe); ação na fonte mas
 *     restrita ("só os seus"/escopo numa fonte da empresa inteira, ex.: DRE) → 403 ACCESS_OWN_ONLY / ACCESS_SCOPE_DENIED;
 *   - catálogo: relatórios: ver OU o acesso de alguma fonte que revela a métrica; métrica que a pessoa não pode ver → 404.
 */
const ORDER = 'F6-B2: sessão → empresa da sessão → RBAC → perfil no preValidation, antes da consulta; leitura READ ONLY REPEATABLE READ com tempo-limite (503 REPORT_TIMEOUT).';
const SOURCE = 'Acesso de cada relatório = o da fonte (report.access); roda com o acesso de quem vê (unidades: só o dono vê todas; centro de custo e conta pelo titleVisibilityFor).';

export const reportsLibraryRouteAccess: RouteAccessFragment = {
  name: 'f6-relatorios-biblioteca',
  routes: {
    'GET /api/reports/library': filter([['reports', 'view']], `${ORDER} ${SOURCE} Lista só o que a pessoa pode abrir e com o módulo ligado; perfil sem nenhum relatório → lista vazia.`),
    'GET /api/reports/library/:key': byRecord([['reports', 'view']],
      `${ORDER} ${SOURCE} Perfil que não abre nenhum relatório → 403 ACCESS_ACTION_DENIED antes da consulta; chave desconhecida, sem a ação na fonte ou de módulo desligado → o mesmo 404 REPORT_NOT_FOUND; fonte restrita (só os seus/escopo) → 403 ACCESS_OWN_ONLY/ACCESS_SCOPE_DENIED.`),
    'GET /api/reports/metrics': deny([['reports', 'view']], `${ORDER} Relatórios: ver OU o acesso de alguma fonte que revela a métrica (revealedBy); sem relatórios: ver, só as métricas reveladas pelo perfil.`),
    'GET /api/reports/metrics/:key': byRecord([['reports', 'view']], `${ORDER} Relatórios: ver OU fonte que revela a métrica; métrica desconhecida ou não revelada ao perfil → o mesmo 404 REPORT_METRIC_NOT_FOUND.`),
  },
};
