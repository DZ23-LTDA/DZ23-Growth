import {
  AuditTrailService,
  AuditViewAccess,
  DrizzleAuditTrailQueryRepository,
  PostgresAnonymizedSubjects,
  SelectingAuditTrailRepository,
  noAnonymizedSubjects,
  postgresTeamChatOrigins,
  trailTeamChatOrigins,
} from '../audit-trail/index.js';
import {
  handleExportAuditTrail,
  handleListAuditTrail,
  handleRecordHistory,
  userDisplayNameResolver,
} from '../routes/audit-trail/audit-trail.handlers.js';
import { RecordHistoryAccessRegistry } from '../routes/audit-trail/record-history-access.js';
import { authorizeWorkspaceRecordHistory } from '../routes/workspace-records/workspace-records.handlers.js';
import { blindScopeOf, postgresCompanyBlindCounts } from './inventory-blind-count.js';

import type { FastifyInstance } from 'fastify';
import type {
  AnonymizedSubjectResolver,
  AuditBlindSource,
  AuditTrailQueryRepository,
  AuditTrailRepository,
  TeamChatOriginResolver,
} from '../audit-trail/index.js';
import type { AccessService } from '../access-control/access.service.js';
import type { ConfigService } from '../config/config.service.js';
import type { AuditActorNameResolver, AuditTrailRouteDependencies } from '../routes/audit-trail/audit-trail.handlers.js';

/**
 * FIX-O16A (T-O15-01), FIX-O17A (T-O16-01) e FIX-O18B (T-O17-02/03): a conferência diária de saldo também esconde os números
 * na contagem cega (descrição do OpenAPI da lista e do histórico, que trazem `changes`). O texto trata os dois níveis de valor
 * como um só e não diz qual nível vira o quê (dizer isso, ou dizer o que um deles significa, revelaria a quantidade).
 */
const AUDIT_BLIND_RECONCILIATION_NOTE = ' FIX-O16A (T-O15-01): o mesmo vale para a conferência diária de saldo (resource '
  + 'inventory_item_stock): sem found, expected e difference e sem o "diverge em N" dos registros antigos. FIX-O17A (T-O16-01) e '
  + 'FIX-O18B (T-O17-02 e T-O17-03): todo nível de valor (empresa_x_razao_valor e saldo_zero_com_valor) sai do mesmo jeito: '
  + 'resumo neutro, changes.level = valor_oculto e sem foundCents, expectedCents e differenceCents, mesmo para quem vê custo, '
  + 'com blindCount: true.';

/**
 * FIX-O17A (T-O16-07): o CSV só tem o resumo (não traz `changes`); a descrição dele não promete corte de chaves que não existem.
 */
const AUDIT_BLIND_RECONCILIATION_CSV_NOTE = ' FIX-O16A (T-O15-01) e FIX-O17A (T-O16-07): o mesmo vale para a conferência diária de '
  + 'saldo (resource inventory_item_stock): o resumo sai sem o "diverge em N" dos registros antigos e, em todo nível de valor '
  + '(empresa_x_razao_valor e saldo_zero_com_valor; T-O16-01 e T-O17-02), com o mesmo resumo neutro; o CSV não traz `changes`.';

/** FIX-O15A (R4-B-04): o que muda no item da trilha durante a contagem cega (descrição do OpenAPI). */
const AUDIT_BLIND_COUNT_NOTE = 'FIX-O15A (R4-B-04, contagem cega): no alerta de validade de lote (resource inventory_lot_expiry_alerts) '
  + 'cujo produto está em contagem cega ativa (aberta, contando ou em revisão) em qualquer depósito da empresa, quem não é dono nem tem '
  + 'inventory.approve recebe o item com o resumo sem a quantidade em estoque, changes sem onHandMilli e blindCount: true; os outros '
  + 'eventos não mudam e não trazem o campo.'
  + AUDIT_BLIND_RECONCILIATION_NOTE;

declare module 'fastify' {
  interface FastifyInstance {
    /** F1-D2: trilha de auditoria única. Quem grava evento (D3 em diante) usa `app.auditTrail.record`. */
    auditTrail: AuditTrailService;
  }
}

export type AuditTrailPluginDependencies = {
  auditTrail?: AuditTrailService;
  repository?: AuditTrailRepository;
  queryRepository?: AuditTrailQueryRepository;
  /** F1-C3: acesso efetivo (padrão: app.access, registrado por registerAccessControl). */
  accessService?: AccessService;
  now?: () => Date;
  /** F1-D3: padrão = nome de exibição do usuário (`app.users`). */
  actorNames?: AuditActorNameResolver;
  /** F1-D3: padrão = mesmas barreiras do detalhe do registro (workspace-records). */
  authorizeRecord?: AuditTrailRouteDependencies['authorizeRecord'];
  /** F2-FIX8: padrão = Postgres (`parties.anonymized_at`) quando há banco; sem banco fora de produção, nenhum. */
  anonymizedSubjects?: AnonymizedSubjectResolver;
  /** SEG-13: padrão = Postgres quando há banco; sem banco fora de produção, a própria trilha em memória. */
  teamChatOrigins?: TeamChatOriginResolver;
  /**
   * FIX-O15A (R4-B-04): contagens cegas ativas da empresa para a leitura da trilha. Padrão = Postgres quando há banco; `null`
   * (ou sem banco) = sem fonte: quem não aprova inventário não vê a quantidade dos alertas de validade (falha fechada).
   */
  blindSource?: AuditBlindSource | null;
};

/** FIX-O15A (R4-B-04): fonte padrão do recorte da contagem cega (Postgres, RLS do dz23_app, só leitura). */
export function defaultAuditBlindSource(app: FastifyInstance): AuditBlindSource | undefined {
  if (!app.hasDecorator('database') || !app.database) return undefined;
  const database = app.database;
  return async (scope) => blindScopeOf(await database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId },
    (tx) => postgresCompanyBlindCounts(tx, { tenantId: scope.tenantId, companyId: scope.companyId })));
}

/**
 * F2-FIX8: resolução padrão da pessoa anonimizada. Com banco conectado, Postgres. Sem banco: fora de
 * produção não há o que resolver (a trilha também está em memória); em produção, erro — a leitura
 * falha em vez de sair sem a redação (falha fechada).
 */
export function defaultAnonymizedSubjects(app: FastifyInstance, config: Pick<ConfigService, 'get'>): AnonymizedSubjectResolver {
  if (!app.hasDecorator('database') || !app.database) return noAnonymizedSubjects;
  const postgres = new PostgresAnonymizedSubjects(app.database);
  return whenConnected(app.database, config, (scope, events) => postgres.resolve(scope, events), noAnonymizedSubjects);
}

/** SEG-13: resolução padrão do que nasceu no chat da equipe, com a mesma falha fechada. */
export function defaultTeamChatOrigins(app: FastifyInstance, config: Pick<ConfigService, 'get'>, trail: AuditTrailRepository): TeamChatOriginResolver {
  const memory = trailTeamChatOrigins(trail);
  return !app.hasDecorator('database') || !app.database ? memory : whenConnected(app.database, config, postgresTeamChatOrigins(app.database), memory);
}

function whenConnected(database: FastifyInstance['database'], config: Pick<ConfigService, 'get'>, postgres: AnonymizedSubjectResolver, memory: AnonymizedSubjectResolver): AnonymizedSubjectResolver {
  return async (scope, events) => {
    const connected = await database.health().then((health) => health.status === 'connected').catch(() => false);
    if (connected) return postgres(scope, events);
    if (config.get('NODE_ENV') === 'production') {
      throw new Error('AUDIT_ANONYMIZATION_UNAVAILABLE: banco fora do ar; a trilha não sai sem a redação da LGPD.');
    }
    return memory(scope, events);
  };
}

/**
 * AuditTrailService com o sal do hash de IP (HMAC-SHA-256, F1-D1). Em produção, sem
 * AUDIT_IP_SALT (>= 32 caracteres) o serviço recusa subir (AUDIT_IP_SALT_REQUIRED) e o app não sobe.
 */
export function createAuditTrailService(config: Pick<ConfigService, 'env'>, repository: AuditTrailRepository): AuditTrailService {
  return new AuditTrailService({ repository, ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
}

/**
 * F1-D2: registra o AuditTrailService (`app.auditTrail`) e as rotas de consulta e exportação.
 * Junção: `app.ts` chama `registerAuditTrailRoutes(app, config)` depois do plugin de banco e da
 * política de rotas.
 */
export async function registerAuditTrailRoutes(
  app: FastifyInstance,
  config: ConfigService,
  dependencies: AuditTrailPluginDependencies = {},
): Promise<void> {
  const repository = dependencies.repository ?? new SelectingAuditTrailRepository(config, app.database);
  const auditTrail = dependencies.auditTrail ?? createAuditTrailService(config, repository);
  app.decorate('auditTrail', auditTrail);
  // F2-FIX7: pessoas e catálogo registram aqui a regra do histórico ao subir as rotas deles.
  const recordHistoryAccess = new RecordHistoryAccessRegistry();
  app.decorate('recordHistoryAccess', recordHistoryAccess);

  const routeDependencies: AuditTrailRouteDependencies = {
    auditTrail,
    queryRepository: dependencies.queryRepository ?? (repository instanceof SelectingAuditTrailRepository
      ? repository
      : new DrizzleAuditTrailQueryRepository(app.database)),
    // FIX-O15A (R4-B-04): a trilha esconde a quantidade em contagem cega de quem não aprova inventário (fonte: Postgres).
    access: new AuditViewAccess(dependencies.accessService ?? app.access, dependencies.blindSource !== undefined ? (dependencies.blindSource ?? undefined) : defaultAuditBlindSource(app)),
    now: dependencies.now ?? (() => new Date()),
    recordRepository: repository,
    authorizeRecord: dependencies.authorizeRecord
      ?? (async (request, resource, recordId) => {
        const domain = recordHistoryAccess.get(resource);
        return domain ? domain(request, recordId) : authorizeWorkspaceRecordHistory(request, app, resource, recordId);
      }),
    // Lido na hora do pedido: `app.users` pode ser registrado depois deste plugin.
    actorNames: dependencies.actorNames
      ?? (async (actorIds) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(actorIds)),
    anonymizedSubjects: dependencies.anonymizedSubjects ?? defaultAnonymizedSubjects(app, config),
    teamChatOrigins: dependencies.teamChatOrigins ?? defaultTeamChatOrigins(app, config, repository),
  };

  app.get('/api/audit', {
    schema: {
      tags: ['Audit'],
      summary: 'Consulta a trilha de auditoria da empresa (exige audit.view)',
      description: `Lista paginada de eventos (items). ${AUDIT_BLIND_COUNT_NOTE}`,
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => handleListAuditTrail(request, routeDependencies));

  app.get('/api/audit/records/:resource/:recordId', {
    schema: {
      tags: ['Audit'],
      summary: 'Histórico de um registro (exige poder ver o próprio registro)',
      description: `Eventos do registro (items). ${AUDIT_BLIND_COUNT_NOTE}`,
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        required: ['resource', 'recordId'],
        properties: {
          resource: { type: 'string', minLength: 1, maxLength: 80 },
          recordId: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (request) => handleRecordHistory(request, routeDependencies));

  app.get('/api/audit/export.csv', {
    schema: {
      tags: ['Audit'],
      summary: 'Exporta a trilha de auditoria em CSV, no máximo 366 dias por arquivo (exige audit.view)',
      description: 'FIX-O15A (R4-B-04, contagem cega): o resumo do alerta de validade de lote cujo produto está em contagem cega ativa '
        + 'sai sem a quantidade em estoque para quem não é dono nem tem inventory.approve.' + AUDIT_BLIND_RECONCILIATION_CSV_NOTE,
      security: [{ bearerAuth: [] }],
    },
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
  }, async (request, reply) => handleExportAuditTrail(request, reply, routeDependencies));
}
