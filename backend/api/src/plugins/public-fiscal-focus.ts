import { z } from 'zod';

import { normalizeCnpj } from '../../../shared/src/cnpj.js';
import { canViewAllOf, requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { requirePermission } from '../security/index.js';
import {
  DrizzleFiscalDocumentRepository,
  DrizzleFiscalProductImportRepository,
  FiscalFocusError,
  FiscalFocusService,
  FiscalProductImportService,
  FocusNfeClient,
  InMemoryFiscalDocumentRepository,
} from '../fiscal-focus/index.js';
import { createTenantContext } from '../tenant/index.js';
import { requireIntegrationScope } from './public-integration-connections.js';
import { semFiltros, documentQuery, documentParams } from './openapi-request-body.js';

import type { AccessTarget } from '../access-control/access-policy.js';
import type { ConfigService } from '../config/config.service.js';
import type { FiscalOwnershipScope } from '../fiscal-focus/index.js';
import type { FiscalIssueQuotaPort } from '../fiscal/issuance/fiscal-document.types.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ProtectedRoutePolicy } from '../security/index.js';
import type { WorkspaceModuleAccess } from '../workspace-records/index.js';

const uuidSchema = z.string().uuid();
const documentParamsSchema = z.object({ id: uuidSchema });
const artifactParamsSchema = z.object({ id: uuidSchema, kind: z.enum(['danfe', 'xml']) });
const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  // FIX-O9 (item 9): "Notas do sistema anterior" (só model_version 1) com cursor opaco; sem `legacy`, a lista de antes.
  legacy: z.enum(['true', 'false']).optional(),
  cursor: z.string().trim().min(1).max(500).optional(),
}).refine((query) => query.cursor === undefined || query.legacy === 'true', {
  // FIX-O10 (2): o cursor só pagina a lista das notas antigas; sem `legacy=true` ele seria ignorado calado → 400.
  path: ['cursor'], message: 'cursor só vale com legacy=true (lista das notas do sistema anterior).',
});
const receivedInvoiceImportSchema = z.object({
  accessKey: z.string().regex(/^\d{44}$/u),
  businessUnitId: uuidSchema.optional(),
});

/**
 * F4-L1 (REQ-F4-031, REQ-F4-120; adendo DEC-69 §5): a escrita antiga saiu. Emitir com payload cru (NF-e, NFC-e, NFS-e,
 * CT-e e MDF-e), cancelar e enviar o certificado pela rota antiga respondem 410 RESOURCE_MOVED com o caminho novo em
 * `details.next`, depois do perfil e do módulo e antes de ler o corpo: nada chega à Focus. A leitura antiga (lista,
 * detalhe e XML/DANFE) continua, só para as notas do sistema anterior (FIX-O16: `model_version = 1`; reconsulta e
 * conciliação também respondem 410).
 */
function legacyWriteMoved(next: string): FiscalFocusError {
  return new FiscalFocusError(
    'RESOURCE_MOVED',
    `A emissão pelo caminho antigo foi desligada: o servidor monta a nota a partir da operação e do cálculo fiscal. Use ${next}.`,
    410,
    { next },
  );
}

/**
 * FIX-O16 (I-2, R-F4-21): reconsultar uma nota (`/:id/refresh`) e conciliar as pendentes (`/reconcile`) pelo caminho antigo
 * chamavam a Focus e regravavam a nota; alcançavam até nota nova (500 depois da chamada ao emissor). A nota antiga só é
 * CONSULTADA ("Notas do sistema anterior": lista com `legacy=true`, detalhe e XML/DANFE); a situação das notas é acompanhada
 * pelo caminho novo. Responde 410 depois do perfil e do módulo, sem ler o corpo nem chamar serviço ou emissor.
 */
function legacyRefreshMoved(next: string): FiscalFocusError {
  return new FiscalFocusError(
    'RESOURCE_MOVED',
    `A reconsulta pelo caminho antigo foi desligada: as notas do sistema anterior ficam só para consulta. Use ${next}.`,
    410,
    { next },
  );
}

/**
 * FIX-O21 (Q2) + FIX-O22 (P3): a reconsulta antiga aponta para uma nota do sistema anterior que a pessoa pode ver? Só uma leitura do
 * repositório antigo (que já é preso a `model_version = 1` e à empresa), sem o serviço e sem a Focus. Nota de outra pessoa com "só os
 * seus", de outra empresa ou inexistente → não (recebe a mesma resposta da nota nova; não revela que existe). Se a leitura falhar →
 * não: o 410 sai com o caminho padrão, nunca 500.
 */
export async function legacyRefreshTargetsOldNote(
  repository: { findById(scope: { tenantId: string; companyId: string }, id: string): Promise<{ createdBy: string } | null | undefined> },
  scope: { tenantId: string; companyId: string }, id: string, actor: { actorId: string; ownOnly: boolean },
): Promise<boolean> {
  try {
    const found = await repository.findById(scope, id);
    return Boolean(found) && (!actor.ownOnly || found!.createdBy === actor.actorId);
  } catch {
    return false;
  }
}

/** FIX-O21 (Q2): reconsulta antiga de uma nota do sistema anterior — sem rota nova que sirva; a situação fica no portal. */
function legacyNoteRefreshGone(): FiscalFocusError {
  return new FiscalFocusError(
    'RESOURCE_MOVED',
    'A reconsulta pelo caminho antigo foi desligada e esta nota é do sistema anterior: ela fica só para consulta no DZ23. '
      + 'Confira a situação dela no portal do emissor ou da autoridade fiscal.',
    410,
    { legacy: true },
  );
}

/**
 * CNPJ da empresa no formato que a Focus NFe recebe (F1-FIX2): sem máscara, em maiúsculas e
 * com as letras do CNPJ alfanumérico preservadas. Devolve `null` se o CNPJ não é válido.
 */
export function fiscalCompanyCnpj(value: string | null | undefined): string | null {
  return typeof value === 'string' ? normalizeCnpj(value) : null;
}

/**
 * Cota de notas fiscais do plano (D18). F0-D6d (Codex D6c): sem a cobrança
 * registrada antes, a emissão não pode seguir sem contar — falha fechada na
 * montagem da API, com erro claro, em vez de pular a cota em silêncio.
 */
export function fiscalIssueQuota(app: FastifyInstance): FiscalIssueQuotaPort {
  if (!app.hasDecorator('billing')) {
    throw new Error('BILLING_REQUIRED_FOR_FISCAL_QUOTA: registre a cobrança antes das rotas fiscais.');
  }
  return {
    assertAvailable: (scope) => app.billing.limits.assertMonthlyAvailable({ ...scope, key: 'fiscalDocumentsPerMonth' }),
    consume: async (scope) => { await app.billing.limits.consume({ ...scope, key: 'fiscalDocumentsPerMonth' }); },
    refund: (scope) => app.billing.limits.refund({ ...scope, key: 'fiscalDocumentsPerMonth' }),
  };
}

export async function registerPublicFiscalFocusRoutes(
  app: FastifyInstance,
  config: ConfigService,
  moduleAccess: WorkspaceModuleAccess,
): Promise<void> {
  registerFiscalRoutePolicies(app);
  const repository = config.get('NODE_ENV') === 'test'
    ? new InMemoryFiscalDocumentRepository()
    : new DrizzleFiscalDocumentRepository(app.database);
  const service = new FiscalFocusService({
    repository,
    integrations: app.integrationConnections,
    client: new FocusNfeClient(),
  });
  const focusClient = new FocusNfeClient();
  // F2-I2: a importação grava no catálogo novo com a trilha (`catalog.item.*`) na mesma transação,
  // como quem pediu; sem trilha registrada, nada é gravado (falha fechada).
  const productImportFor = (request: FastifyRequest) => {
    const sink = auditSinkOf(app);
    const hook = auditHook(request, sink);
    return new FiscalProductImportService(
      new DrizzleFiscalProductImportRepository(app.database, async (events, tx) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook(events, tx);
      }),
      focusClient,
    );
  };
  const mutationConfig = {
    rateLimit: {
      max: Math.min(config.get('RATE_LIMIT_MAX'), 20),
      timeWindow: config.get('RATE_LIMIT_WINDOW'),
    },
  };

  app.get('/api/fiscal/readiness', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), schema: { ...protectedSchema, ...semFiltros() } }, async (request) => {
    const scope = requireIntegrationScope(request, false);
    return successResponse(await service.readiness({ ...scope, requestId: request.id }), request.id);
  });

  // F4-L1: o certificado A1 vai pela rota nova, por estabelecimento (F4-D6).
  app.post('/api/fiscal/certificate', {
    ...protectedRoute(moduleAccess, { resource: 'settings', action: 'edit' }),
    config: mutationConfig,
  }, async () => {
    throw legacyWriteMoved('/api/fiscal/v2/certificates');
  });

  app.post('/api/fiscal/imports/received-nfe', {
    ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'create' }),
    // F5-L1: o contrato da resposta, com `stockEntry` (a importação não dá entrada no estoque), documentado no OpenAPI.
    schema: receivedInvoiceImportRouteSchema,
    config: mutationConfig,
  }, async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = receivedInvoiceImportSchema.parse(request.body);
    const businessUnitId = await resolveFiscalImportBusinessUnitId(app, request, scope, body.businessUnitId);
    const settings = await app.companySettings.get(createTenantContext({
      identity: {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorId: scope.actorId,
      },
      scope: 'company',
      source: 'internal_service',
      policy: {
        requireCompany: true,
        allowInternalService: true,
        allowedCompanyIds: [scope.companyId],
      },
    }), scope);
    const cnpj = fiscalCompanyCnpj(settings.cnpj);
    if (!cnpj) {
      throw new FiscalFocusError(
        'FISCAL_COMPANY_CNPJ_REQUIRED',
        'Preencha o CNPJ da empresa antes de importar uma nota recebida.',
        409,
      );
    }
    const credential = await app.integrationConnections.resolveRuntimeCredential(scope, 'focus_nfe');
    if (!credential) {
      throw new FiscalFocusError(
        'FISCAL_RECEIVED_INVOICE_PROVIDER_REQUIRED',
        'Conecte a Focus NFe para importar os produtos pela chave de acesso de uma nota recebida.',
        409,
      );
    }
    return successResponse(await productImportFor(request).importByAccessKey(
      { ...scope, requestId: request.id },
      credential,
      { accessKey: body.accessKey, cnpj, ...(businessUnitId ? { businessUnitId } : {}) },
    ), request.id);
  });

  app.get('/api/fiscal/documents', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), schema: { ...protectedSchema, ...documentQuery(listQuerySchema) } }, async (request) => {
    const scope = requireIntegrationScope(request, false);
    const query = listQuerySchema.parse(request.query);
    // FIX-O9 (item 9): `?legacy=true` → só as notas do sistema anterior (model_version 1), por cursor (`meta.nextCursor`).
    if (query.legacy === 'true') {
      const page = await service.listLegacyPage({ ...scope, requestId: request.id }, query.limit, query.cursor ?? null, await fiscalOwnership(request));
      return successResponse(page.items, request.id, { nextCursor: page.nextCursor });
    }
    return successResponse(
      await service.list({ ...scope, requestId: request.id }, query.limit, await fiscalOwnership(request)),
      request.id,
    );
  });

  // F4-L1: payload cru de qualquer modelo (inclusive CT-e e MDF-e, adendo DEC-69 §5) → a emissão v2.
  app.post('/api/fiscal/documents', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'create' }), config: mutationConfig }, async () => {
    throw legacyWriteMoved('/api/fiscal/v2/documents');
  });

  // FIX-O16 (I-2): conciliar as pendentes pelo caminho antigo saiu (410); o caminho novo acompanha a situação das notas.
  app.post('/api/fiscal/documents/reconcile', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'edit' }), config: mutationConfig }, async () => {
    throw legacyRefreshMoved('/api/fiscal/v2/documents');
  });

  app.get('/api/fiscal/documents/:id', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), schema: { ...protectedSchema, ...documentParams(documentParamsSchema) } }, async (request) => {
    const scope = requireIntegrationScope(request, false);
    const { id } = documentParamsSchema.parse(request.params);
    return successResponse(await service.get({ ...scope, requestId: request.id }, id, await fiscalOwnership(request)), request.id);
  });

  app.get('/api/fiscal/documents/:id/artifacts/:kind', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), schema: { ...protectedSchema, ...documentParams(artifactParamsSchema) } }, async (request, reply) => {
    const scope = requireIntegrationScope(request, false);
    const { id, kind } = artifactParamsSchema.parse(request.params);
    const artifact = await service.downloadArtifact({ ...scope, requestId: request.id }, id, kind, await fiscalOwnership(request));
    reply
      .header('Cache-Control', 'private, no-store')
      .header('Content-Type', artifact.contentType)
      .header('Content-Disposition', `attachment; filename="${artifact.filename}"`)
      .send(Buffer.from(artifact.body));
  });

  app.post('/api/fiscal/documents/:id/refresh', {
    ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'edit' }),
    config: mutationConfig,
  }, async (request) => {
    // FIX-O16 (I-2): a reconsulta pelo caminho antigo saiu (410), como o cancelamento: nada chega à Focus. FIX-O21 (Q2): a nota do
    // sistema anterior (que a pessoa pode ver) não tem reconsulta pelo caminho novo (lá ela é 404): o 410 orienta conferir no portal
    // do emissor ou da autoridade; as demais seguem para a reconsulta v2 do mesmo id.
    const parsed = documentParamsSchema.safeParse(request.params);
    if (parsed.success) {
      const scope = requireIntegrationScope(request, false);
      const ownership = await fiscalOwnership(request);
      if (await legacyRefreshTargetsOldNote(repository, { tenantId: scope.tenantId, companyId: scope.companyId }, parsed.data.id,
        { actorId: scope.actorId, ownOnly: ownership.ownOnly === true })) throw legacyNoteRefreshGone();
    }
    throw legacyRefreshMoved(parsed.success ? `/api/fiscal/v2/documents/${parsed.data.id}/refresh` : '/api/fiscal/v2/documents/:id/refresh');
  });

  app.post('/api/fiscal/documents/:id/cancel', {
    ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'delete' }),
    config: mutationConfig,
  }, async (request) => {
    // F4-L1: o cancelamento da nota vai pela rota v2 (prévia, prazo por modelo e confirmação vinculada, F4-E1).
    // FIX-O9 (22): a rota saiu — responde 410 sem validar o :id (o papel já foi conferido); id válido entra no caminho novo.
    const parsed = documentParamsSchema.safeParse(request.params);
    throw legacyWriteMoved(parsed.success ? `/api/fiscal/v2/documents/${parsed.data.id}/cancel` : '/api/fiscal/v2/documents/:id/cancel');
  });
}

const protectedSchema = {
  tags: ['fiscal'],
  security: [{ bearerAuth: [] }],
};

/**
 * FIX-F5-O4c (B3): resposta da importação de produtos pela chave de uma NF-e recebida (`FiscalProductImportResult`). Os objetos
 * aceitam campos a mais (`additionalProperties`): o esquema documenta, não corta a resposta.
 */
export const receivedInvoiceImportRouteSchema = {
  ...protectedSchema,
  summary: 'Importa os produtos de uma NF-e recebida pela chave de acesso',
  description: 'Lê a nota recebida na Focus NFe pela chave de acesso e cria ou atualiza os produtos dela no catálogo. Não dá entrada '
    + 'no estoque (F5-L1): `stockEntry.next` aponta a entrada por XML em Compras. Repetir a mesma chave devolve o mesmo resultado '
    + '(`replayed`). Exige fiscal: criar.',
  response: {
    200: {
      description: 'Importação feita (ou repetida)',
      type: 'object',
      additionalProperties: true,
      properties: {
        success: { type: 'boolean' },
        data: {
          type: 'object',
          additionalProperties: true,
          properties: {
            accessKey: { type: 'string', description: 'Chave de acesso da nota (44 dígitos).' },
            businessUnitId: { type: 'string', description: 'Presente só quando a entrada foi feita numa unidade de negócio.' },
            created: { type: 'integer', description: 'Produtos criados no catálogo.' },
            updated: { type: 'integer', description: 'Produtos já existentes atualizados.' },
            products: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: { id: { type: 'string' }, sku: { type: 'string' }, name: { type: 'string' } },
              },
            },
            replayed: { type: 'boolean', description: 'true quando a mesma chave já tinha sido importada (nada gravado de novo).' },
            stockEntry: {
              type: 'object',
              additionalProperties: false,
              description: 'F5-L1: a importação não muda o estoque. `next` é a tela da entrada por XML (Compras → Notas para dar entrada).',
              properties: { entered: { type: 'boolean', enum: [false] }, message: { type: 'string' }, next: { type: 'string' } },
            },
          },
        },
        requestId: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
  },
};

/**
 * F1-FIX13: o perfil de acesso decide ANTES do módulo, do corpo e da Focus NFe (403
 * ACCESS_ACTION_DENIED). Ler notas exige `fiscal.view`; emitir/importar `fiscal.create`; reconsultar
 * e conciliar `fiscal.edit` (410); cancelar `fiscal.delete`; o certificado digital é configuração da
 * empresa (`settings.edit`). As gravações continuam exigindo também dono/administrador.
 */
/**
 * F4 onda 0 (auditoria): quem não vê todas as notas (`canViewAllOf`) só vê as que emitiu. FIX-O16 (I-2): estas rotas só
 * mostram notas do sistema anterior, e nelas o dono da origem é quem emitiu (`origin_owner_id = created_by`, migração
 * 20261210000550) — a mesma regra do "só os seus" da v2.
 */
async function fiscalOwnership(request: FastifyRequest): Promise<FiscalOwnershipScope> {
  return { ownOnly: !(await canViewAllOf(request, 'fiscal')) };
}

function protectedRoute(moduleAccess: WorkspaceModuleAccess, target: AccessTarget) {
  return {
    schema: protectedSchema,
    preHandler: async (request: FastifyRequest) => {
      const scope = requireIntegrationScope(request, false);
      await requireAccess(request, target);
      await moduleAccess.assertEnabled(scope, 'fiscal');
    },
  };
}

function registerFiscalRoutePolicies(app: FastifyInstance): void {
  const policies: ProtectedRoutePolicy[] = [
    fiscalWritePolicy('POST', '/api/fiscal/imports/received-nfe'),
    fiscalWritePolicy('POST', '/api/fiscal/documents/reconcile'),
  ];
  for (const policy of policies) app.routePolicyRegistry.register(policy);
}

function fiscalWritePolicy(method: string, path: string): ProtectedRoutePolicy {
  return {
    method,
    path,
    mode: 'permission',
    description: 'Fiscal mutation requires workspace write permission.',
    permission: {
      permission: 'workspace:data:write',
      context: (request) => {
        const membership = request.membershipContext;
        const companyId = membership?.companyId ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);
        return { tenantId: membership?.tenantId ?? '', ...(companyId ? { companyId } : {}), scope: 'company' };
      },
    },
  };
}

async function resolveFiscalImportBusinessUnitId(
  app: FastifyInstance,
  request: FastifyRequest,
  scope: { tenantId: string; companyId: string },
  requestedBusinessUnitId: string | undefined,
): Promise<string | undefined> {
  if (requestedBusinessUnitId) {
    requirePermission(request, 'workspace:data:write', {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      businessUnitId: requestedBusinessUnitId,
      scope: 'company',
    });
    return requestedBusinessUnitId;
  }

  const allowedBusinessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])];
  if (allowedBusinessUnitIds.length === 1) return allowedBusinessUnitIds[0];
  if (allowedBusinessUnitIds.length > 1) {
    throw new FiscalFocusError(
      'FISCAL_BUSINESS_UNIT_REQUIRED',
      'Escolha a unidade de negócio desta importação de nota recebida.',
      400,
    );
  }

  if (await app.inventoryStock.hasBusinessUnits(scope)) {
    throw new FiscalFocusError(
      'FISCAL_BUSINESS_UNIT_REQUIRED',
      'Escolha a unidade de negócio desta importação de nota recebida.',
      400,
    );
  }

  return undefined;
}
