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
  fiscalDocumentTypes,
} from '../fiscal-focus/index.js';
import { createTenantContext } from '../tenant/index.js';
import { requireIntegrationScope } from './public-integration-connections.js';

import type { AccessTarget } from '../access-control/access-policy.js';
import type { ConfigService } from '../config/config.service.js';
import type { FiscalIssueQuota, FiscalOwnershipScope } from '../fiscal-focus/index.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ProtectedRoutePolicy } from '../security/index.js';
import type { WorkspaceModuleAccess } from '../workspace-records/index.js';

const uuidSchema = z.string().uuid();
const referenceSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9]+$/);
const idempotencyKeySchema = z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const documentParamsSchema = z.object({ id: uuidSchema });
const artifactParamsSchema = z.object({ id: uuidSchema, kind: z.enum(['danfe', 'xml']) });
const digitsSchema = (length: number) => z.string().regex(new RegExp(`^\\d{${length}}$`));
// F1-FIX2: CNPJ já normalizado (14 posições, letras do CNPJ alfanumérico em maiúsculas e DV válido).
const cnpjSchema = z.string().refine(
  (value) => normalizeCnpj(value) === value,
  'Informe um CNPJ válido, só com números e letras (sem máscara).',
);
const nfsePayloadSchema = z.object({
  data_emissao: z.string().datetime({ offset: true }),
  natureza_operacao: z.union([z.string().trim().min(1).max(8), z.number().int().nonnegative()]),
  optante_simples_nacional: z.boolean(),
  prestador: z.object({
    cnpj: cnpjSchema,
    inscricao_municipal: z.string().trim().min(1).max(32),
    codigo_municipio: z.number().int().min(1_000_000).max(9_999_999),
  }).passthrough(),
  tomador: z.object({
    cpf: digitsSchema(11).optional(),
    cnpj: cnpjSchema.optional(),
    razao_social: z.string().trim().min(1).max(200),
    endereco: z.object({
      logradouro: z.string().trim().min(1).max(255),
      numero: z.string().trim().min(1).max(30),
      bairro: z.string().trim().min(1).max(100),
      codigo_municipio: z.number().int().min(1_000_000).max(9_999_999),
      uf: z.string().regex(/^[A-Z]{2}$/),
      cep: digitsSchema(8),
    }).passthrough(),
  }).passthrough().superRefine((value, context) => {
    if ((value.cpf ? 1 : 0) + (value.cnpj ? 1 : 0) !== 1) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Informe exatamente um CPF ou CNPJ do tomador.' });
    }
  }),
  servico: z.object({
    discriminacao: z.string().trim().min(1).max(2_000),
    valor_servicos: z.number().positive().finite(),
    aliquota: z.number().min(0).max(100).finite(),
    item_lista_servico: z.string().trim().min(1).max(32),
    codigo_tributario_municipio: z.string().trim().min(1).max(64),
    iss_retido: z.boolean(),
  }).passthrough(),
}).passthrough();
const ctePayloadSchema = z.object({
  cfop: z.union([z.string().regex(/^\d{4}$/u), z.number().int().min(1_000).max(9_999)]),
  natureza_operacao: z.string().trim().min(1).max(60),
  data_emissao: z.string().datetime({ offset: true }),
  tipo_documento: z.union([z.string().trim().min(1).max(4), z.number().int().nonnegative()]),
  codigo_municipio_envio: z.union([digitsSchema(7), z.number().int().min(1_000_000).max(9_999_999)]),
  municipio_envio: z.string().trim().min(1).max(100),
}).passthrough().superRefine((value, context) => {
  if (!hasTransportModal(value)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Informe o modal de transporte do CT-e.' });
  }
});
const mdfePayloadSchema = z.object({
  data_emissao: z.string().datetime({ offset: true }),
  cnpj_emitente: cnpjSchema,
  veiculo_tracao: z.object({}).passthrough().refine((value) => Object.keys(value).length > 0, 'Informe o veículo de tração.'),
}).passthrough().superRefine((value, context) => {
  if (!hasTransportModal(value)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Informe o modal de transporte do MDF-e.' });
  }
});
/** Corpo de `POST /api/fiscal/documents`; exportado para os testes de validação (F1-FIX2). */
export const fiscalIssueBodySchema = z.object({
  type: z.enum(fiscalDocumentTypes),
  reference: referenceSchema,
  payload: z.record(z.string(), z.unknown()),
  idempotencyKey: idempotencyKeySchema.optional(),
}).superRefine((value, context) => {
  const serialized = JSON.stringify(value.payload);
  if (Buffer.byteLength(serialized, 'utf8') > 262_144) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['payload'], message: 'Payload exceeds 256 KiB.' });
  }
  if (containsUnsafeObjectKey(value.payload)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['payload'], message: 'Payload contains an unsafe key.' });
  }
  if (value.type === 'nfse') {
    const parsed = nfsePayloadSchema.safeParse(value.payload);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['payload', ...issue.path],
          message: issue.message,
        });
      }
    }
  }
  const transportSchema = value.type === 'cte' ? ctePayloadSchema : value.type === 'mdfe' ? mdfePayloadSchema : undefined;
  if (transportSchema) {
    const parsed = transportSchema.safeParse(value.payload);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['payload', ...issue.path], message: issue.message });
      }
    }
  }
});
const cancelBodySchema = z.object({
  justification: z.string().trim().min(15).max(255),
  idempotencyKey: idempotencyKeySchema.optional(),
});
const listQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(100) });
const reconcileBodySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const certificateBodySchema = z.object({
  filename: z.string().trim().min(1).max(180).regex(/^[^/\\]+\.(?:pfx|p12)$/iu),
  certificateBase64: z.string().min(1_000).max(7_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  password: z.string().min(1).max(256),
});
const receivedInvoiceImportSchema = z.object({
  accessKey: z.string().regex(/^\d{44}$/u),
  businessUnitId: uuidSchema.optional(),
});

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
export function fiscalIssueQuota(app: FastifyInstance): FiscalIssueQuota {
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
    issueQuota: fiscalIssueQuota(app),
    logger: app.log,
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

  app.get('/api/fiscal/readiness', protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), async (request) => {
    const scope = requireIntegrationScope(request, false);
    return successResponse(await service.readiness({ ...scope, requestId: request.id }), request.id);
  });

  app.post('/api/fiscal/certificate', {
    ...protectedRoute(moduleAccess, { resource: 'settings', action: 'edit' }),
    config: mutationConfig,
    bodyLimit: 7_500_000,
  }, async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = certificateBodySchema.parse(request.body);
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
        'Complete the company CNPJ before connecting its digital certificate.',
        409,
      );
    }
    const certificate = decodeCertificate(body.certificateBase64);
    const result = await service.uploadCertificate({ ...scope, requestId: request.id }, {
      certificate,
      password: body.password,
      cnpj,
      filename: body.filename,
    });
    return successResponse({
      connected: true,
      providerStatus: result.providerStatus,
      providerHttpStatus: result.providerHttpStatus,
    }, request.id);
  });

  app.post('/api/fiscal/imports/received-nfe', {
    ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'create' }),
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
        'Complete the company CNPJ before importing a received invoice.',
        409,
      );
    }
    const credential = await app.integrationConnections.resolveRuntimeCredential(scope, 'focus_nfe');
    if (!credential) {
      throw new FiscalFocusError(
        'FISCAL_RECEIVED_INVOICE_PROVIDER_REQUIRED',
        'Connect Focus NFe to import products from a received invoice access key.',
        409,
      );
    }
    return successResponse(await productImportFor(request).importByAccessKey(
      { ...scope, requestId: request.id },
      credential,
      { accessKey: body.accessKey, cnpj, ...(businessUnitId ? { businessUnitId } : {}) },
    ), request.id);
  });

  app.get('/api/fiscal/documents', protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), async (request) => {
    const scope = requireIntegrationScope(request, false);
    const query = listQuerySchema.parse(request.query);
    return successResponse(
      await service.list({ ...scope, requestId: request.id }, query.limit, await fiscalOwnership(request)),
      request.id,
    );
  });

  app.post('/api/fiscal/documents', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'create' }), config: mutationConfig }, async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = fiscalIssueBodySchema.parse(request.body);
    const idempotencyKey = body.idempotencyKey ?? idempotencyKeyFromHeader(request);
    return successResponse(await service.issue({ ...scope, requestId: request.id }, {
      type: body.type,
      reference: body.reference,
      payload: body.payload,
      idempotencyKey,
    }), request.id);
  });

  app.post('/api/fiscal/documents/reconcile', { ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'edit' }), config: mutationConfig }, async (request) => {
    const scope = requireIntegrationScope(request, true);
    const body = reconcileBodySchema.parse(request.body ?? {});
    return successResponse(await service.reconcileInvoices({ ...scope, requestId: request.id }, body.limit), request.id);
  });

  app.get('/api/fiscal/documents/:id', protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), async (request) => {
    const scope = requireIntegrationScope(request, false);
    const { id } = documentParamsSchema.parse(request.params);
    return successResponse(await service.get({ ...scope, requestId: request.id }, id, await fiscalOwnership(request)), request.id);
  });

  app.get('/api/fiscal/documents/:id/artifacts/:kind', protectedRoute(moduleAccess, { resource: 'fiscal', action: 'view' }), async (request, reply) => {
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
    const scope = requireIntegrationScope(request, true);
    const { id } = documentParamsSchema.parse(request.params);
    return successResponse(await service.consult({ ...scope, requestId: request.id }, id), request.id);
  });

  app.post('/api/fiscal/documents/:id/cancel', {
    ...protectedRoute(moduleAccess, { resource: 'fiscal', action: 'delete' }),
    config: mutationConfig,
  }, async (request) => {
    const scope = requireIntegrationScope(request, true);
    const { id } = documentParamsSchema.parse(request.params);
    const body = cancelBodySchema.parse(request.body);
    const idempotencyKey = body.idempotencyKey ?? idempotencyKeyFromHeader(request);
    return successResponse(await service.cancel({ ...scope, requestId: request.id }, id, {
      justification: body.justification,
      idempotencyKey,
    }), request.id);
  });
}

function decodeCertificate(value: string): Uint8Array {
  const buffer = Buffer.from(value, 'base64');
  if (buffer.byteLength < 750 || buffer.byteLength > 5_242_880) {
    throw new FiscalFocusError(
      'FISCAL_CERTIFICATE_FILE_INVALID',
      'Select a valid A1 certificate file up to 5 MB.',
      400,
    );
  }
  if (buffer[0] !== 0x30) {
    throw new FiscalFocusError(
      'FISCAL_CERTIFICATE_FILE_INVALID',
      'The selected file is not a valid PFX/P12 certificate container.',
      400,
    );
  }
  return buffer;
}

function idempotencyKeyFromHeader(request: FastifyRequest): string {
  const value = request.headers['idempotency-key'];
  const parsed = idempotencyKeySchema.safeParse(value);
  if (!parsed.success) {
    throw new FiscalFocusError(
      'FISCAL_IDEMPOTENCY_KEY_REQUIRED',
      'Provide a valid Idempotency-Key header or idempotencyKey field.',
      400,
    );
  }
  return parsed.data;
}

function containsUnsafeObjectKey(value: unknown, depth = 0): boolean {
  if (depth > 20) return true;
  if (Array.isArray(value)) return value.some((item) => containsUnsafeObjectKey(item, depth + 1));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value as Record<string, unknown>).some(([key, item]) => (
    key === '__proto__' || key === 'prototype' || key === 'constructor'
      || containsUnsafeObjectKey(item, depth + 1)
  ));
}

function hasTransportModal(value: Record<string, unknown>): boolean {
  return ['modal_rodoviario', 'modal_aereo', 'modal_aquaviario', 'modal_ferroviario', 'modal_dutoviario', 'modal_multimodal']
    .some((key) => value[key] && typeof value[key] === 'object' && !Array.isArray(value[key]));
}

const protectedSchema = {
  tags: ['fiscal'],
  security: [{ bearerAuth: [] }],
};

/**
 * F1-FIX13: o perfil de acesso decide ANTES do módulo, do corpo e da Focus NFe (403
 * ACCESS_ACTION_DENIED). Ler notas exige `fiscal.view`; emitir/importar `fiscal.create`; consultar
 * e conciliar `fiscal.edit`; cancelar `fiscal.delete`; o certificado digital é configuração da
 * empresa (`settings.edit`). As gravações continuam exigindo também dono/administrador.
 */
/** F4 onda 0 (auditoria): quem não vê todas as notas (`canViewAllOf`) só vê as que emitiu. */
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
      'Select the business unit for this received invoice import.',
      400,
    );
  }

  if (await app.inventoryStock.hasBusinessUnits(scope)) {
    throw new FiscalFocusError(
      'FISCAL_BUSINESS_UNIT_REQUIRED',
      'Select the business unit for this received invoice import.',
      400,
    );
  }

  return undefined;
}
