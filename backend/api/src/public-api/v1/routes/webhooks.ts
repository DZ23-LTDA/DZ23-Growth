/** F7-C2: webhooks da API v1, só leitura: destino, eventos e situação da entrega. Criar, trocar segredo e retomar continuam no portal. */
import { z } from 'zod';

import { requireAccess } from '../../../access-control/require-access.js';
import { onScreen } from './route.js';

import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Routes } from './route.js';

const text = z.string().nullable().default(null);
const webhook = z.object({
  id: z.string(), name: z.string(), url: z.string().describe('Sem usuário, senha, consulta nem fragmento.'), events: z.array(z.string()), active: z.boolean(), environment: z.enum(['sandbox', 'production']),
  delivery: z.object({ status: z.string(), consecutive_failures: z.number().int(), failing_since: text, last_success_at: text, paused_at: text, pause_code: text }).nullable(),
});

export const WEBHOOK_SPECS = {
  list: { method: 'GET', url: '/api/v1/webhooks', scope: 'webhooks:manage', action: 'view', tag: 'Webhooks', summary: 'Destinos de aviso e a situação da entrega', item: webhook, shape: 'lista' },
} as const satisfies Record<string, PublicApiRouteSpec>;

/** O endereço pode levar segredo na consulta ou no usuário: só o caminho sai. */
function publicUrl(value: unknown): string {
  if (typeof value !== 'string' || !URL.canParse(value)) return '';
  const { origin, pathname } = new URL(value);
  return `${origin}${pathname}`;
}

export const webhookRoutes: V1Routes = ({ webhooks }) => [{
  spec: WEBHOOK_SPECS.list, guard: (request) => requireAccess(request, { resource: 'settings', action: 'view' }),
  read: async ({ request }) => {
    const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : value);
    return (await onScreen(request, {}, webhooks.list)).map((item) => {
      const { url, delivery, ...rest } = item as Record<string, unknown>;
      return { ...rest, url: publicUrl(url), delivery: delivery ? Object.fromEntries(Object.entries(delivery).map(([name, value]) => [name, iso(value)])) : null };
    });
  },
}];
