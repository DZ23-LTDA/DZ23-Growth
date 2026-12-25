import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F6-D1: construtor de relatórios, definições versionadas e visões salvas (ADR-0009 §2.6 e §2.7). Ordem: sessão (401) →
 * empresa ativa da sessão (`companyId` de outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC → perfil de relatórios no
 * `preValidation`, ANTES do corpo (403 ACCESS_*) → zod/compilador (400/422) → serviço → trilha na mesma transação.
 * Significado das ações (A1): ver = abrir o que é seu e o da empresa e salvar visão PRIVADA; criar = relatório
 * personalizado; editar/excluir = "só os seus" (o dono e o administrador mexem em qualquer um); compartilhar com a empresa =
 * editar SEM "só os seus" (R-F6-01) + prévia e previewHash. Tudo roda com o acesso de QUEM ABRE (o conjunto exige o acesso
 * da fonte: 403 REPORT_DATASET_DENIED). Privado alheio, arquivado ou de outra empresa → o mesmo 404. As tabelas `report_*`
 * não passam pelo caminho dos registros de workspace.
 */
const ORDER = 'F6-D1: sessão → empresa da sessão → RBAC → perfil de relatórios no preValidation, antes do corpo.';
const OPENER = 'Roda com o acesso de quem abre (conjunto e medidas exigem o acesso da fonte: 403 REPORT_DATASET_DENIED).';
const RECORD = 'Privado de outra pessoa, arquivado ou de outra empresa → o mesmo 404.';
const OWN = '"Só os seus" (reportOwnOnly): o item de outra pessoa → 403 ACCESS_OWN_ONLY.';
const SHARE = 'Só dono e administrador (relatórios: editar sem "só os seus", R-F6-01): financeiro e contador → 403 ACCESS_OWN_ONLY antes do corpo; previewHash velho → 409 REPORT_PREVIEW_STALE.';
const DEF = '/api/reports/definitions';
const VIEWS = '/api/reports/views';

export const reportsBuilderRouteAccess: RouteAccessFragment = {
  name: 'f6-relatorios-construtor',
  routes: {
    'GET /api/reports/datasets': deny([['reports', 'view']], `${ORDER} Só os conjuntos cujo acesso da fonte o perfil tem e com o módulo ligado; nada de SQL.`),
    [`POST ${DEF}/preview`]: deny([['reports', 'view']], `${ORDER} Executa sem salvar. ${OPENER}`),
    [`POST ${DEF}`]: deny([['reports', 'create']], `${ORDER} Nasce privado com a versão 1; idempotencyKey (mesmo corpo → replayed; outro → 409). ${OPENER}`),
    [`GET ${DEF}`]: deny([['reports', 'view']], `${ORDER} Os próprios + os compartilhados com a empresa.`),
    [`GET ${DEF}/:id`]: byRecord([['reports', 'view']], `${ORDER} ${RECORD} O compartilhado abre sem passar o dono.`),
    [`PATCH ${DEF}/:id`]: byRecord([['reports', 'edit']], `${ORDER} ${OWN} expectedVersion velho → 409 REPORT_CONCURRENT_UPDATE; grava a versão nova. ${RECORD}`),
    [`DELETE ${DEF}/:id`]: byRecord([['reports', 'delete']], `${ORDER} ${OWN} Arquiva (nada é apagado). ${RECORD}`),
    [`GET ${DEF}/:id/run`]: byRecord([['reports', 'view']], `${ORDER} ${OPENER} ${RECORD}`),
    [`POST ${DEF}/:id/share/preview`]: deny([['reports', 'edit']], `${ORDER} ${SHARE}`),
    [`POST ${DEF}/:id/share`]: deny([['reports', 'edit']], `${ORDER} ${SHARE}`),
    [`GET ${VIEWS}`]: deny([['reports', 'view']], `${ORDER} As próprias + as compartilhadas com a empresa.`),
    [`POST ${VIEWS}`]: deny([['reports', 'view']], `${ORDER} Salva visão PRIVADA (A1: relatórios: ver); alvo e filtros com o acesso de quem salva; idempotencyKey.`),
    [`PATCH ${VIEWS}/:id`]: byRecord([['reports', 'view']], `${ORDER} A própria privada com relatórios: ver; a compartilhada ou alheia exige editar. ${OWN} ${RECORD}`),
    [`DELETE ${VIEWS}/:id`]: byRecord([['reports', 'view']], `${ORDER} A própria privada com relatórios: ver; a compartilhada ou alheia exige excluir. ${OWN} ${RECORD}`),
    [`GET ${VIEWS}/:id/run`]: byRecord([['reports', 'view']], `${ORDER} Abre com o acesso de QUEM ABRE (compartilhar não empresta permissão). ${RECORD}`),
    [`POST ${VIEWS}/:id/share/preview`]: deny([['reports', 'edit']], `${ORDER} ${SHARE} A visão de personalizado exige o relatório já da empresa (409).`),
    [`POST ${VIEWS}/:id/share`]: deny([['reports', 'edit']], `${ORDER} ${SHARE}`),
  },
};
