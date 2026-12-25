import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F6-D2: exportação de relatórios. Ordem (ADR-0009 §2.6 e §2.8): sessão (401) → empresa ativa da sessão (`companyId` de
 * outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC de leitura → relatórios: ver (403), tudo no `preValidation`, ANTES de
 * ler consulta ou corpo. Exportar exige também o acesso da FONTE (o mesmo da execução do relatório) e roda com o acesso de
 * quem pede; a rotina gera o pedido em segundo plano com o acesso de quem pediu reconferido na hora.
 *   - na hora (biblioteca): chave desconhecida, sem a ação na fonte ou de módulo desligado → o mesmo 404 REPORT_NOT_FOUND;
 *     fonte restrita → 403 ACCESS_OWN_ONLY/ACCESS_SCOPE_DENIED; acima de 5.000 linhas → 422 REPORT_EXPORT_TOO_LARGE_SYNC;
 *   - lista e detalhe: as próprias; relatórios: autorizar → todas da empresa; de outra pessoa ou empresa → o mesmo 404;
 *   - download: confere inquilino, empresa, quem pediu (ou autorizar) e o acesso ao relatório DE NOVO (perdeu → 403);
 *     vencido → 410; só então a URL assinada de 5 min. Exportar e baixar gravam trilha com hash, sem conteúdo.
 */
const ORDER = 'F6-D2: sessão → empresa da sessão → RBAC → relatórios: ver no preValidation, antes da consulta/corpo.';
const SOURCE = 'Exportar exige também o acesso da fonte do relatório e roda com o acesso de quem pede (o da rotina: o de quem pediu, reconferido).';
const RECORD = 'De outra pessoa (sem relatórios: autorizar) ou de outra empresa → o mesmo 404 REPORT_EXPORT_NOT_FOUND.';

export const reportsExportsRouteAccess: RouteAccessFragment = {
  name: 'f6-relatorios-exportacoes',
  routes: {
    'GET /api/reports/library/:key/export': byRecord([['reports', 'view']],
      `${ORDER} ${SOURCE} Chave desconhecida, sem a ação na fonte ou de módulo desligado → o mesmo 404 REPORT_NOT_FOUND; fonte restrita → 403; acima de 5.000 linhas → 422 REPORT_EXPORT_TOO_LARGE_SYNC.`),
    'GET /api/reports/definitions/:id/export': byRecord([['reports', 'view']],
      `${ORDER} ${SOURCE} Definição inexistente, de outra empresa ou sem acesso → 404 REPORT_NOT_FOUND (resolvedor da D1).`),
    'POST /api/reports/exports': deny([['reports', 'view']], `${ORDER} ${SOURCE} Pedido idempotente (mesma chave e corpo → replayed; outro corpo → 409 REPORT_IDEMPOTENCY_CONFLICT).`),
    'GET /api/reports/exports': deny([['reports', 'view']], `${ORDER} Lista as próprias; relatórios: autorizar (sem só os seus) → todas da empresa.`),
    'GET /api/reports/exports/:id': byRecord([['reports', 'view']], `${ORDER} ${RECORD}`),
    'GET /api/reports/exports/:id/download': byRecord([['reports', 'view']],
      `${ORDER} ${RECORD} Confere o acesso ao relatório de novo (perdeu → 403); vencido → 410 REPORT_EXPORT_EXPIRED; 302 para a URL assinada de 5 min com trilha reports.export.downloaded.`),
  },
};
