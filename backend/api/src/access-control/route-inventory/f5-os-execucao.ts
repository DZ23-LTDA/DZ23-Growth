import { byRecord } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-E3: execução da ordem de serviço (agenda, peças no estoque, mão de obra). Tudo decide pelo perfil ANTES do corpo
 * (preValidation): sessão → empresa → RBAC → `service_orders` (ver; editar executa). Agendar exige também `calendar: criar`.
 * "Só os seus" = OS em que a pessoa é o técnico OU o vendedor; o técnico "só os seus" agenda e aponta só para si. OS alheia,
 * de outra empresa, de unidade fora do alcance ou inexistente → o MESMO 404. Cancelar apontamento já lançado exige
 * `service_orders: aprovar` (decidido no serviço, depois do 404). O valor das peças só vem para quem vê custo (R-F5-08).
 */
const OWN = 'F5-E3: "só os seus" pelo técnico OU vendedor da OS; alheia, de outra empresa, de unidade fora do alcance ou inexistente → o mesmo 404.';

export const serviceOrderExecutionRouteAccess: RouteAccessFragment = {
  name: 'f5-os-execucao',
  routes: {
    'POST /api/service-orders/:id/schedule': byRecord([['service_orders', 'edit'], ['calendar', 'create']], `${OWN} Cria/remarca o agendamento na agenda (conflito → 409 da agenda) e passa a OS para agendada.`),
    'GET /api/service-orders/:id/parts': byRecord([['service_orders', 'view']], `${OWN} Valor dos movimentos só para quem vê custo.`),
    'POST /api/service-orders/:id/parts/returns': byRecord([['service_orders', 'edit']], `${OWN} Devolução parcial de peça (OS concluída, não faturada), pelo valor proporcional da saída.`),
    'GET /api/service-orders/:id/labor': byRecord([['service_orders', 'view']], OWN),
    'POST /api/service-orders/:id/labor/start': byRecord([['service_orders', 'edit']], `${OWN} Cronômetro com o relógio do servidor; sem sobreposição do mesmo técnico.`),
    'POST /api/service-orders/:id/labor/manual': byRecord([['service_orders', 'edit']], `${OWN} Lançamento manual (início/fim).`),
    'POST /api/service-orders/:id/labor/:entryId/stop': byRecord([['service_orders', 'edit']], `${OWN} Lança o item de mão de obra.`),
    'POST /api/service-orders/:id/labor/:entryId/cancel': byRecord([['service_orders', 'edit']], `${OWN} Apontamento já lançado: exige service_orders.approve.`),
  },
};
