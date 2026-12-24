/** F7-C2: notas fiscais da API v1, só leitura. Emitir, cancelar e corrigir continuam na tela. */
import { z } from 'zod';

import { requireAccess } from '../../../access-control/require-access.js';
import { CANONICAL_FISCAL_STATUSES, FISCAL_ENVIRONMENTS } from '../../../fiscal/providers/index.js';
import { screenInput } from '../serializers.js';
import { cents, date, pageQuery, uuid } from '../spec.js';
import { asMissing, idOf, onScreen } from './route.js';

import type { FastifyRequest } from 'fastify';
import type { FiscalDocumentV2 } from '../../../fiscal/issuance/fiscal-document.types.js';
import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Routes } from './route.js';

const text = z.string().nullable().default(null);
const fiscalDocument = z.object({
  id: z.string(), type: z.string(), purpose: z.string(), status: z.string(), environment: z.enum(FISCAL_ENVIRONMENTS), legally_valid: z.boolean().describe('Falso em simulação e homologação: não vale como nota.'),
  number: text, series: text, access_key: text, verification_code: text, protocol: text, fact_date: z.string(), authorized_at: text, cancelled_at: text,
  establishment_id: z.string(), recipient_contact_id: text, origin: z.object({ kind: z.string(), id: z.string() }), referenced_document_id: text,
  total_cents: cents, withheld_cents: cents, expected_net_cents: cents, rejection: z.object({ code: z.string(), message: z.string() }).nullable(), created_at: z.string(), updated_at: z.string(),
});

const tag = 'Notas fiscais';
export const FISCAL_SPECS = {
  list: {
    method: 'GET', url: '/api/v1/fiscal-documents', scope: 'fiscal:read', action: 'view', tag, summary: 'Lista as notas fiscais emitidas',
    query: pageQuery({
      from: date.optional(), to: date.optional(), type: z.string().max(30).optional(), status: z.enum(CANONICAL_FISCAL_STATUSES).optional(), environment: z.enum(FISCAL_ENVIRONMENTS).optional(),
      establishment_id: uuid.optional(), contact_id: uuid.optional(), q: z.string().trim().min(1).max(80).optional(),
    }), item: fiscalDocument, shape: 'pagina',
  },
  get: { method: 'GET', url: '/api/v1/fiscal-documents/:id', scope: 'fiscal:read', action: 'view', tag, summary: 'Uma nota fiscal', item: fiscalDocument, shape: 'registro' },
} as const satisfies Record<string, PublicApiRouteSpec>;

const publicDocument = (doc: FiscalDocumentV2) => ({
  ...doc, recipientContactId: doc.recipientPartyId, totalCents: doc.totals.documentCents, withheldCents: doc.totals.withheldCents, expectedNetCents: doc.totals.expectedNetCents,
});

export const fiscalRoutes: V1Routes = ({ fiscalDocuments }) => {
  const guard = (request: FastifyRequest) => requireAccess(request, { resource: 'fiscal', action: 'view' });
  return [
    {
      spec: FISCAL_SPECS.list, guard,
      read: async ({ request, query: { contact_id, q, ...query }, page }) => {
        const found = await onScreen(request, {
          query: { ...screenInput(query), ...(contact_id === undefined ? {} : { recipientPartyId: contact_id }), ...(q === undefined ? {} : { search: q }), limit: String(page.limit), offset: String((page.page - 1) * page.limit) },
        }, fiscalDocuments.list);
        return { items: found.items.map(publicDocument), total: found.total };
      },
    },
    { spec: FISCAL_SPECS.get, guard, read: async ({ request }) => publicDocument((await asMissing(() => onScreen(request, { params: { id: idOf(request) } }, fiscalDocuments.get))).document) },
  ];
};
