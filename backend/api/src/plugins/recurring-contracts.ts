import { auditSinkOf } from '../audit-trail/audit-writer.js';
import {
  contractsAccessFirst,
  handleCreateContract,
  handleEndContract,
  handleGetContract,
  handleListContracts,
  handlePreviewContract,
  handleUpdateContract,
  transitionHandler,
} from '../routes/recurring-contracts/contracts.handlers.js';
import {
  activateContractRouteSchema,
  createContractRouteSchema,
  endContractRouteSchema,
  getContractRouteSchema,
  listContractsRouteSchema,
  previewContractRouteSchema,
  resumeContractRouteSchema,
  suspendContractRouteSchema,
  updateContractRouteSchema,
} from '../routes/recurring-contracts/contracts.schemas.js';
import { appBuyerNature } from '../fiscal/origins/buyer-nature.js';
import { liveSaleEmitter } from '../fiscal/origins/sale-emitter.js';
import { postgresContractSales, salesServiceChargePort } from '../recurring-contracts/contract-charges.js';
import {
  ContractsService,
  postgresContractLookups,
  postgresContractsStore,
  postgresIndexProjection,
} from '../recurring-contracts/contracts.service.js';
import { postgresSalesStore } from '../sales/sales.service.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { ContractChargePort } from '../recurring-contracts/contract-charges.js';
import type { ContractIndexProjection, ContractLookups, ContractsStore } from '../recurring-contracts/contracts.service.js';

export type RecurringContractsPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, Drizzle, RLS por empresa, numeração A3 "contrato"). App de teste: `inMemoryContractsStore()`. */
  store?: ContractsStore<unknown>;
  /** Pessoa, item do catálogo e vendedor. Sem elas: Postgres. */
  lookups?: ContractLookups;
  /** Prévia do reajuste por índice. Sem ela: leitura do cache `index_rates` (D2) como dz23_app. */
  indexProjection?: ContractIndexProjection;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
  /** R27: o que o cliente paga por cobrança. Sem ela: a conta do Postgres; com `store` informado (app de teste), nenhuma. */
  charges?: ContractChargePort;
  /** Dia fixo (AAAA-MM-DD), para teste. Sem ele: o dia de agora no fuso da empresa. */
  today?: () => string;
  /** Instante dos carimbos de ativação e suspensão. */
  now?: () => Date;
};

/**
 * F2-D3: API de contratos recorrentes (cobrança recorrente).
 *
 *   GET    /api/sales/contracts?status=&partyId=&q=          contracts: ver
 *   GET    /api/sales/contracts/:id     (cobranças + próxima) contracts: ver
 *   GET    /api/sales/contracts/:id/preview?count=12         contracts: ver
 *   POST   /api/sales/contracts         → 201 (rascunho; idempotencyKey)  contracts: criar
 *   PATCH  /api/sales/contracts/:id                          contracts: editar
 *   POST   /api/sales/contracts/:id/activate                 contracts: editar
 *   POST   /api/sales/contracts/:id/suspend                  contracts: editar
 *   POST   /api/sales/contracts/:id/resume                   contracts: editar
 *   POST   /api/sales/contracts/:id/end   { date }           contracts: editar
 *
 * A geração das cobranças e a aplicação do reajuste são da D4 (agendador); aqui só o cadastro, a
 * situação e a prévia. Acesso: fragmento `f2-contratos` do inventário de rotas.
 * Junção: `app.ts` chama `registerRecurringContractsRoutes(app)` depois do banco, do controle de
 * acesso e de `registerAuditTrailRoutes` (usa `app.database`, `app.access` e `app.auditTrail`).
 */
export async function registerRecurringContractsRoutes(app: FastifyInstance, dependencies: RecurringContractsPluginDependencies = {}): Promise<void> {
  const charges = dependencies.charges
    ?? (dependencies.store ? undefined : salesServiceChargePort(postgresContractSales(app.database, auditSinkOf(app), liveSaleEmitter(() => app.fiscalProviders.router), appBuyerNature(app, { now: () => new Date() })), postgresSalesStore(app.database).repository));
  const service = new ContractsService<unknown>({
    store: dependencies.store ?? (postgresContractsStore(app.database) as ContractsStore<unknown>),
    lookups: dependencies.lookups ?? postgresContractLookups(app.database),
    indexProjection: dependencies.indexProjection ?? postgresIndexProjection(app.database),
    ...(charges ? { charges } : {}),
    ...(dependencies.today ? { today: dependencies.today } : {}),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const routeDependencies = { service, audit: dependencies.audit ?? auditSinkOf(app) };
  const activate = transitionHandler('activate');
  const suspend = transitionHandler('suspend');
  const resume = transitionHandler('resume');

  app.get('/api/sales/contracts', { schema: listContractsRouteSchema, preValidation: contractsAccessFirst('view') },
    async (request) => handleListContracts(request, routeDependencies));
  app.get('/api/sales/contracts/:id', { schema: getContractRouteSchema, preValidation: contractsAccessFirst('view') },
    async (request) => handleGetContract(request, routeDependencies));
  app.get('/api/sales/contracts/:id/preview', { schema: previewContractRouteSchema, preValidation: contractsAccessFirst('view') },
    async (request) => handlePreviewContract(request, routeDependencies));
  app.post('/api/sales/contracts', { schema: createContractRouteSchema, preValidation: contractsAccessFirst('create') },
    async (request, reply) => handleCreateContract(request, reply, routeDependencies));
  app.patch('/api/sales/contracts/:id', { schema: updateContractRouteSchema, preValidation: contractsAccessFirst('edit') },
    async (request) => handleUpdateContract(request, routeDependencies));
  app.post('/api/sales/contracts/:id/activate', { schema: activateContractRouteSchema, preValidation: contractsAccessFirst('edit') },
    async (request) => activate(request, routeDependencies));
  app.post('/api/sales/contracts/:id/suspend', { schema: suspendContractRouteSchema, preValidation: contractsAccessFirst('edit') },
    async (request) => suspend(request, routeDependencies));
  app.post('/api/sales/contracts/:id/resume', { schema: resumeContractRouteSchema, preValidation: contractsAccessFirst('edit') },
    async (request) => resume(request, routeDependencies));
  app.post('/api/sales/contracts/:id/end', { schema: endContractRouteSchema, preValidation: contractsAccessFirst('edit') },
    async (request) => handleEndContract(request, routeDependencies));
}
