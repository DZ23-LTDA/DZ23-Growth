import { byRecord, deny, filter } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-E2: agenda tipada (`/api/appointments`). Tudo decide pelo perfil ANTES do corpo (preValidation): sessão → empresa →
 * RBAC → `calendar` (A1 + R-F5-05: ver; criar marca; editar remarca, muda o estado — inclusive cancelar — e mantém
 * expediente e folgas). "Só os seus" = a agenda em que a pessoa é o PROFISSIONAL (vendedor: ver/criar/editar; técnico:
 * ver/editar); atendente vê/cria/edita a empresa inteira. Agendamento (ou folga) alheio, de outra empresa ou inexistente →
 * o MESMO 404, antes de qualquer erro de versão, estado, idempotência ou conflito. Agenda de OUTRO profissional pedida por
 * quem só tem os seus (horários livres, expediente, folgas, criar) → 403 ACCESS_OWN_ONLY.
 */
const OWN = 'F5-E2: "só os seus" pelo profissional do agendamento; alheio, de outra empresa ou inexistente → o mesmo 404 (antes de versão/estado/conflito).';
const OWN_PROFESSIONAL = 'F5-E2: "só os seus" só na própria agenda (outro profissional → 403 ACCESS_OWN_ONLY).';

export const appointmentsRouteAccess: RouteAccessFragment = {
  name: 'f5-agenda',
  routes: {
    'GET /api/appointments': filter([['calendar', 'view']], 'F5-E2: agendamentos de um período (até 62 dias), ORDER BY starts_at, professional_member_id, id; "só os seus" vê só a própria agenda.'),
    'POST /api/appointments': deny([['calendar', 'create']], `F5-E2: cria (idempotencyKey 16–128); conflito recusado pelo banco → 409 APPOINTMENT_PROFESSIONAL_CONFLICT; fora do expediente → 422 (a tela confirma). ${OWN_PROFESSIONAL}`),
    'GET /api/appointments/availability': deny([['calendar', 'view']], `F5-E2: horários livres do dia no fuso do expediente (sugestão). ${OWN_PROFESSIONAL}`),
    'GET /api/appointments/:id': byRecord([['calendar', 'view']], OWN),
    'POST /api/appointments/:id/reschedule': byRecord([['calendar', 'edit']], `${OWN} Remarca com expectedVersion; para o próprio horário não conflita consigo.`),
    'POST /api/appointments/:id/status': byRecord([['calendar', 'edit']], `${OWN} Confirmar, concluir, cancelar ou falta (finais não mudam).`),
    'GET /api/appointments/professionals/:memberId/working-hours': deny([['calendar', 'view']], `F5-E2: expediente do profissional (fuso IANA). ${OWN_PROFESSIONAL}`),
    'PUT /api/appointments/professionals/:memberId/working-hours': deny([['calendar', 'edit']], `F5-E2: troca o expediente inteiro (dia 0–6, minutos 0–1440, sem sobreposição). ${OWN_PROFESSIONAL}`),
    'GET /api/appointments/professionals/:memberId/time-off': deny([['calendar', 'view']], `F5-E2: folgas do profissional num período. ${OWN_PROFESSIONAL}`),
    'POST /api/appointments/professionals/:memberId/time-off': deny([['calendar', 'edit']], `F5-E2: inclui folga (conta como fora do expediente). ${OWN_PROFESSIONAL}`),
    'DELETE /api/appointments/time-off/:id': byRecord([['calendar', 'edit']], 'F5-E2: remove folga; alheia, de outra empresa ou inexistente → o mesmo 404.'),
  },
};
