import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { PartiesService, drizzlePartiesStore } from '../parties/index.js';
import { shareScreenHandlers } from '../public-api/v1/screen-handlers.js';
import { registerRecordHistoryAccess } from '../routes/audit-trail/record-history-access.js';
import {
  authorizePartyHistory,
  handleChangePartyRoles,
  handleCreateParty,
  handleDeleteParty,
  handleFindPartyByDocument,
  handleGetParty,
  handleListParties,
  handleUpdateParty,
  partiesAccessFirst,
} from '../routes/parties/parties.handlers.js';
import {
  changePartyRolesRouteSchema,
  createPartyRouteSchema,
  deletePartyRouteSchema,
  findPartyByDocumentRouteSchema,
  getPartyRouteSchema,
  listPartiesRouteSchema,
  updatePartyRouteSchema,
  listPartiesQuerySchema,
  companyQuerySchema,
  partyDocumentParamsSchema,
  partyIdParamsSchema,
} from '../routes/parties/parties.schemas.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { PartiesStore } from '../parties/index.js';

export type PartiesPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, Drizzle, RLS por empresa). App de teste: `inMemoryPartiesStore()`. */
  store?: PartiesStore<unknown>;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
};

/**
 * F2-B3: API de pessoas — clientes, fornecedores e transportadoras num cadastro só, com papéis.
 *   GET    /api/parties?role=customer|supplier|carrier&q=&tag=&active=&page=&pageSize=
 *   GET    /api/parties/:id
 *   GET    /api/parties/by-document/:document      → { id, name, roles } ou 404
 *   POST   /api/parties                            → 201 (idempotencyKey)
 *   PATCH  /api/parties/:id
 *   DELETE /api/parties/:id                        → 204 ou 409 PARTY_IN_USE
 *   POST   /api/parties/:id/roles                  → { add?, remove? }
 * Acesso: fragmento `f2-pessoas` do inventário de rotas; regras em `routes/parties/party-access.ts`.
 * Junção: `app.ts` chama `registerPartiesRoutes(app)` depois do banco, do controle de acesso e de
 * `registerAuditTrailRoutes` (usa `app.auditTrail`); o app de teste passa `{ store: inMemoryPartiesStore() }`.
 */
export async function registerPartiesRoutes(app: FastifyInstance, dependencies: PartiesPluginDependencies = {}): Promise<void> {
  const store = dependencies.store ?? drizzlePartiesStore(app.database);
  const routeDependencies = {
    service: new PartiesService(store),
    audit: dependencies.audit ?? auditSinkOf(app),
  };
  shareScreenHandlers(app, { contacts: routeDependencies });

  // F2-FIX7: histórico da pessoa (`GET /api/audit/records/parties/:id`) com a regra de quem a vê.
  registerRecordHistoryAccess(app, 'parties', (request, id) => authorizePartyHistory(request, routeDependencies, id));

  app.get('/api/parties', { schema: { ...listPartiesRouteSchema, ...documentQuery(listPartiesQuerySchema) }, preValidation: partiesAccessFirst('view') },
    async (request) => handleListParties(request, routeDependencies));

  app.get('/api/parties/by-document/:document', { schema: { ...findPartyByDocumentRouteSchema, ...documentQuery(companyQuerySchema), ...documentParams(partyDocumentParamsSchema) }, preValidation: partiesAccessFirst('view') },
    async (request) => handleFindPartyByDocument(request, routeDependencies));

  app.get('/api/parties/:id', { schema: { ...getPartyRouteSchema, ...documentQuery(companyQuerySchema), ...documentParams(partyIdParamsSchema) }, preValidation: partiesAccessFirst('view') },
    async (request) => handleGetParty(request, routeDependencies));

  app.post('/api/parties', { schema: createPartyRouteSchema, preValidation: partiesAccessFirst('create') },
    async (request, reply) => handleCreateParty(request, reply, routeDependencies));

  app.patch('/api/parties/:id', { schema: updatePartyRouteSchema, preValidation: partiesAccessFirst('edit') },
    async (request) => handleUpdateParty(request, routeDependencies));

  app.delete('/api/parties/:id', { schema: deletePartyRouteSchema, preValidation: partiesAccessFirst('delete') },
    async (request, reply) => handleDeleteParty(request, reply, routeDependencies));

  app.post('/api/parties/:id/roles', { schema: changePartyRolesRouteSchema, preValidation: partiesAccessFirst('edit') },
    async (request) => handleChangePartyRoles(request, routeDependencies));
}
