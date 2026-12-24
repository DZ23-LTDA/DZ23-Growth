/** F7-C2: contas a receber da API v1, só leitura. Lançar, cobrar, receber e estornar continuam na tela. */
import { z } from 'zod';

import { INSTALLMENT_STATUSES } from '../../../../../shared/src/finance.js';
import { requireAccess } from '../../../access-control/require-access.js';
import { PublicApiError } from '../errors.js';
import { screenInput } from '../serializers.js';
import { cents, date, pageQuery, uuid } from '../spec.js';
import { asMissing, idOf, onScreen, paged } from './route.js';

import type { FastifyRequest } from 'fastify';
import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Routes } from './route.js';

const text = z.string().nullable().default(null);
const installment = z.object({
  id: z.string(), receivable_id: z.string().describe('Conta a que a parcela pertence: use em /api/v1/receivables/:id.'), number: z.number().int(), installments_count: z.number().int(),
  contact_id: text, contact_name: text, description: z.string(), document_number: text, competence_date: z.string(), due_date: z.string(),
  amount_cents: cents, paid_cents: cents, open_cents: cents, status: z.string(), overdue: z.boolean(), origin: z.string(), payment_method: text, paid_on: text, created_at: z.string(),
});
const receivable = z.object({
  id: z.string(), contact_id: text, description: z.string(), document_number: text, competence_date: z.string(), origin: z.string(), total_cents: cents, status: z.string(), created_at: z.string(), updated_at: z.string(),
  installments: z.array(z.object({
    id: z.string(), number: z.number().int(), due_date: z.string(), amount_cents: cents, discount_cents: cents, discount_until: text, paid_cents: cents, open_cents: cents, status: z.string(), payment_method: text,
  })),
  settlements: z.array(z.object({
    id: z.string(), installment_id: z.string(), kind: z.string(), reversal_of: text, paid_on: z.string(), principal_cents: cents, fine_cents: cents, interest_cents: cents, discount_cents: cents, total_cents: cents, method: z.string(),
  })),
});

const tag = 'Contas a receber';
export const RECEIVABLE_SPECS = {
  list: {
    method: 'GET', url: '/api/v1/receivables', scope: 'receivables:read', action: 'view', tag, summary: 'Lista as parcelas a receber', description: 'Uma linha por parcela.',
    query: pageQuery({ status: z.enum([...INSTALLMENT_STATUSES, 'vencida']).optional(), contact_id: uuid.optional(), due_from: date.optional(), due_to: date.optional(), competence: z.string().regex(/^\d{4}-\d{2}$/u, 'Use o mês no formato AAAA-MM.').optional(), q: z.string().trim().min(1).max(200).optional() }),
    item: installment, shape: 'pagina',
  },
  get: { method: 'GET', url: '/api/v1/receivables/:id', scope: 'receivables:read', action: 'view', tag, summary: 'Uma conta a receber, com parcelas e recebimentos', item: receivable, shape: 'registro' },
} as const satisfies Record<string, PublicApiRouteSpec>;

export const receivableRoutes: V1Routes = ({ receivables }) => {
  const guard = (request: FastifyRequest) => requireAccess(request, { resource: 'finance_receivables', action: 'view' });
  return [
    {
      spec: RECEIVABLE_SPECS.list, guard,
      read: async ({ request, query: { contact_id, ...query }, page }) => {
        const found = await onScreen(request, { query: { ...screenInput(query), ...(contact_id === undefined ? {} : { partyId: contact_id }), direction: 'receber', ...paged(page) } }, receivables.list);
        return { items: found.items.map((row) => ({ ...row, id: row.installmentId, receivableId: row.documentId, contactId: row.partyId, contactName: row.partyName, installmentsCount: row.installments })), total: found.total };
      },
    },
    {
      spec: RECEIVABLE_SPECS.get, guard,
      read: async ({ request }) => {
        const { document: { document, installments, settlements } } = await asMissing(() => onScreen(request, { params: { id: idOf(request) } }, receivables.get));
        if (document.direction !== 'receber') throw new PublicApiError('PUBLIC_API_NOT_FOUND');
        return { ...document, contactId: document.partyId, installments, settlements };
      },
    },
  ];
};
