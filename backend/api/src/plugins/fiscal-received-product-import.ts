import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  RECEIVED_PRODUCT_IMPORT_ERROR_CODES,
  ReceivedProductImportService,
  postgresReceivedProductImportBackend,
  receivedProductImportErrorStatus,
} from '../fiscal/received/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { ReceivedPayableStorage, ReceivedProductImportBackend, ReceivedProductImportContext } from '../fiscal/received/index.js';

/**
 * F4-F3 (REQ-F4-014; tela I4 "Importar produtos"): itens da nota recebida → produtos do catálogo.
 *
 *   GET  /api/fiscal/v2/received/:id/product-import   notas recebidas: ver E produtos: ver       prévia dos itens do XML com sugestão de vínculo e previewHash
 *   POST /api/fiscal/v2/received/:id/product-import   notas recebidas: criar E produtos: criar   cria/vincula os produtos (uma importação por nota)
 *
 * Recebida e catálogo são da empresa inteira: "só os seus" em qualquer dos dois → 403 ACCESS_OWN_ONLY (falha fechada).
 * Ordem (padrão da F3/F4): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*) no preValidation, ANTES do corpo → zod (400)
 * → serviço (RLS da empresa) com a trilha (`catalog.item.create` e `fiscal_received.products.import`) na MESMA transação.
 * Sem estoque (F5). Registrada por `registerFiscalReceivedPayableRoutes` (plugins/fiscal-received-payables.ts).
 */
export type FiscalReceivedProductImportPluginDependencies = {
  /** Padrão: Postgres (`app.database`) com o XML do `storage`. App de teste: `inMemoryReceivedProductImportBackend()`. */
  backend?: ReceivedProductImportBackend<unknown>;
  /** Trilha. Sem trilha, a importação é recusada (503 AUDIT_WRITE_FAILED). */
  audit?: AuditSink;
  storage?: ReceivedPayableStorage | undefined;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const emptyQuery = z.object({}).strict();
const confirmBody = z.object({
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'Use o previewHash devolvido pela prévia.'),
  idempotencyKey: z.string().min(16).max(128),
  items: z.array(z.object({
    itemNumber: z.number().int().min(1).max(990),
    action: z.enum(['vincular', 'criar']),
    productId: UUID.optional(),
  }).strict()).max(990).optional(),
}).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => RECEIVED_PRODUCT_IMPORT_ERROR_CODES.filter((code) => receivedProductImportErrorStatus(code) === status);
const common = {
  200: { description: 'Dados', type: 'object', additionalProperties: true },
  400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (id ou corpo fora do formato)'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
    'O perfil de acesso não permite esta ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
  404: errorEnvelope(404, codesWith(404), 'Nota recebida não encontrada nesta empresa'),
  409: errorEnvelope(409, codesWith(409), 'Nota que não importa produtos, sem XML, já importada, chave reutilizada ou prévia desatualizada'),
} as const;
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  preview: {
    tags, security, summary: 'Prévia da importação de produtos da nota recebida',
    description: 'Itens do XML guardado (det/prod: itemNumber, supplierCode = cProd, name, quantity, unit, unitPriceCents, ncm, cfop, gtin) com a sugestão de '
      + 'cada um: { action: vincular, productId, productName, productSku, matchedBy: gtin|codigo_fornecedor } (GTIN igual primeiro, depois código do fornecedor = '
      + 'SKU) ou { action: criar }; previewHash (sha256 dos itens e sugestões) e productImportId (preenchido = já importada). Só NF-e autorizada e não '
      + 'recusada; sem XML guardado → 409 FISCAL_RECEIVED_XML_UNAVAILABLE. Exige notas recebidas: ver E produtos: ver.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: common,
  },
  confirm: {
    tags, security, summary: 'Importa os produtos da nota recebida',
    description: 'Corpo { previewHash (da prévia), idempotencyKey (16–128), items? ([{ itemNumber, action: vincular|criar, productId? }]; item sem escolha '
      + 'segue a sugestão) }. Cria os produtos novos (preço e custo = valor unitário da nota) e vincula os existentes SEM mudar custo nem estoque (F5); '
      + 'grava o registro da chave (productImportId da recebida) e a trilha na mesma transação. Prévia mudou → 409 FISCAL_PREVIEW_STALE; a mesma chave e o '
      + 'mesmo corpo → o mesmo resultado (replayed, 200); a mesma chave com outro corpo → 409 FISCAL_IDEMPOTENCY_CONFLICT; nota já importada com outra chave '
      + '→ 409 FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED (details.productImportId). Exige notas recebidas: criar E produtos: criar.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: {
      ...common,
      201: { description: 'Produtos importados: { replayed, productImportId, receivedId, accessKey, created, linked, items: [{ itemNumber, action, productId, productName, productSku }] }',
        type: 'object', additionalProperties: true },
      422: errorEnvelope(422, codesWith(422),'Escolhas inválidas (item inexistente, produto inexistente ou inativo, código já cadastrado)'),
      503: errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha de auditoria fora do ar; nada foi gravado'),
    },
  },
} as const;

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil (recebida E produtos, empresa inteira). */
const accessFirst = {
  view: async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireCompanyWideAccess(request, { resource: 'fiscal_received', action: 'view' });
    await requireCompanyWideAccess(request, { resource: 'products', action: 'view' });
  },
  confirm: async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:write');
    await requireCompanyWideAccess(request, { resource: 'fiscal_received', action: 'create' });
    await requireCompanyWideAccess(request, { resource: 'products', action: 'create' });
  },
};

export async function registerFiscalReceivedProductImportRoutes(app: FastifyInstance, dependencies: FiscalReceivedProductImportPluginDependencies = {}): Promise<void> {
  let service: ReceivedProductImportService<unknown> | undefined;
  // Postgres só quando a rota é usada (o app de teste sem banco registra a rota com a memória).
  const serviceOf = () => service ??= new ReceivedProductImportService<unknown>({
    backend: dependencies.backend ?? (postgresReceivedProductImportBackend(app.database, dependencies.storage) as ReceivedProductImportBackend<unknown>),
  });
  const sink = dependencies.audit;

  const contextOf = (request: FastifyRequest, session: Session): ReceivedProductImportContext => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      requestId: request.id,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.get('/api/fiscal/v2/received/:id/product-import', { schema: { ...schemas.preview, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst.view }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    return successResponse({ preview: await serviceOf().previewProductImport(contextOf(request, session), id.toLowerCase()) }, request.id);
  });

  app.post('/api/fiscal/v2/received/:id/product-import', { schema: schemas.confirm, preValidation: accessFirst.confirm }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = confirmBody.parse(request.body ?? {});
    const result = await serviceOf().confirmProductImport(contextOf(request, session), id.toLowerCase(), {
      previewHash: body.previewHash, idempotencyKey: body.idempotencyKey,
      ...(body.items ? { items: body.items.map((row) => ({ itemNumber: row.itemNumber, action: row.action, ...(row.productId ? { productId: row.productId.toLowerCase() } : {}) })) } : {}),
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });
}
