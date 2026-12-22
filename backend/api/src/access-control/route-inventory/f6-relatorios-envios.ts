import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F6-E1: envios agendados de relatórios. Ordem (ADR-0009 §2.6 e §2.9): sessão (401) → empresa ativa da sessão (`companyId` de
 * outra → 403 WORKSPACE_RECORD_COMPANY_DENIED) → RBAC → perfil de relatórios (403), tudo no `preValidation`, ANTES do corpo.
 *   - criar: relatórios: criar + o acesso da fonte; nasce aguardando autorização;
 *   - prévia e autorização: relatórios: autorizar SEM "só os seus" (dono e administrador, R-F6-01), com `previewHash`;
 *   - ver: o próprio, aqueles de que é destinatário; quem autoriza vê todos; o resto → o mesmo 404;
 *   - editar e encerrar: "só os seus"; pausar e retomar: o dono do agendamento ou quem autoriza.
 */
const ORDER = 'F6-E1: sessão → empresa da sessão → RBAC → perfil de relatórios no preValidation, antes do corpo.';
const RECORD = 'Agendamento que a pessoa não vê (não é dela, não é destinatária e não autoriza) ou de outra empresa → o mesmo 404 REPORT_SCHEDULE_NOT_FOUND.';
const AUTHORIZE = 'Relatórios: autorizar sem "só os seus" (dono e administrador, R-F6-01); configuração diferente da prévia → 409 REPORT_PREVIEW_STALE.';
const OPERATE = 'O dono do agendamento (editar) ou quem autoriza; pausado por outra pessoa só quem autoriza retoma.';
const URL = '/api/reports/schedules';

export const reportsSchedulesRouteAccess: RouteAccessFragment = {
  name: 'f6-relatorios-envios',
  routes: {
    [`POST ${URL}`]: deny([['reports', 'create']], `${ORDER} Exige também o acesso da fonte do relatório; destinatários só membros ativos da empresa (1 a 20).`),
    [`GET ${URL}`]: deny([['reports', 'view']], `${ORDER} Lista os próprios e aqueles de que é destinatário; relatórios: autorizar (sem só os seus) → todos.`),
    [`GET ${URL}/:id`]: byRecord([['reports', 'view']], `${ORDER} ${RECORD}`),
    [`PATCH ${URL}/:id`]: byRecord([['reports', 'edit']], `${ORDER} ${RECORD} "Só os seus"; volta a aguardar autorização.`),
    [`DELETE ${URL}/:id`]: byRecord([['reports', 'delete']], `${ORDER} ${RECORD} "Só os seus"; encerra (nada é apagado).`),
    [`POST ${URL}/:id/authorization/preview`]: byRecord([['reports', 'approve']], `${ORDER} ${RECORD} ${AUTHORIZE}`),
    [`POST ${URL}/:id/authorize`]: byRecord([['reports', 'approve']], `${ORDER} ${RECORD} ${AUTHORIZE}`),
    [`POST ${URL}/:id/pause`]: byRecord([['reports', 'edit'], ['reports', 'approve']], `${ORDER} ${RECORD} ${OPERATE}`),
    [`POST ${URL}/:id/resume`]: byRecord([['reports', 'edit'], ['reports', 'approve']], `${ORDER} ${RECORD} ${OPERATE}`),
    [`GET ${URL}/:id/deliveries`]: byRecord([['reports', 'view']], `${ORDER} ${RECORD} Quem só recebe vê só as próprias entregas.`),
  },
};
