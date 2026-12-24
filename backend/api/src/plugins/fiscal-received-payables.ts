import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  RECEIVED_PAYABLE_ERROR_CODES,
  ReceivedPayableService,
  postgresReceivedPayableBackend,
  receivedPayableErrorStatus,
} from '../fiscal/received/index.js';
import { PostgresSettlementLinkRepository, assertContractVersion } from '../fiscal/settlement/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { registerFiscalReceivedProductImportRoutes } from './fiscal-received-product-import.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { ReceivedPayableBackend, ReceivedPayableContext, ReceivedPayableStorage, ReceivedProductImportBackend } from '../fiscal/received/index.js';
import type { SettlementLinkRepository } from '../fiscal/settlement/index.js';

/**
 * F4-F3 (REQ-F4-014) e F4-H4 (REQ-F4-060/061): conta a pagar sugerida da nota recebida e o vínculo nota × liquidação.
 *
 *   GET  /api/fiscal/v2/received/:id/payable-suggestion   notas recebidas: ver     parcelas do XML, fornecedor, DDA do mesmo valor
 *   POST /api/fiscal/v2/received/:id/payable              notas recebidas: criar E contas a pagar: criar   lança a conta (uma por nota)
 *   GET  /api/fiscal/v2/documents/:id/settlement-links    notas fiscais: ver ("só os seus" → 403)        vínculo nota × liquidação
 *   GET|POST /api/fiscal/v2/received/:id/product-import   importação de produtos da recebida (tela I4): `fiscal-received-product-import.ts`
 *
 * Ordem (padrão da F3/F4): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*) no preValidation, ANTES do corpo → zod (400)
 * → serviço (RLS da empresa) com a trilha `fiscal_received.payable.create` e a da F3 na MESMA transação. Inventário: fragmento
 * `f4-recebidas-a-pagar`. Junção: `app.ts` chama `registerFiscalReceivedPayableRoutes(app, fiscalReceivedPayables)` depois de
 * `registerFiscalReceivedRoutes` (usa `app.access`, `app.auditTrail`, `app.storage` e `app.database`).
 */
export type FiscalReceivedPayablePluginDependencies = {
  /** Padrão: Postgres (`app.database`) com o XML do `app.storage`. App de teste: `inMemoryReceivedPayableBackend(...)`. */
  backend?: ReceivedPayableBackend<unknown>;
  /** Vínculos nota × liquidação. Padrão: Postgres. */
  links?: { transaction<T>(scope: { tenantId: string; companyId: string }, work: (tx: unknown) => Promise<T>): Promise<T>; repository: SettlementLinkRepository<unknown> };
  /** Importação de produtos da recebida. Padrão: Postgres (`app.database`) com o XML do `app.storage`. App de teste: `inMemoryReceivedProductImportBackend()`. */
  productImport?: ReceivedProductImportBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, o lançamento é recusado (503). */
  audit?: AuditSink;
  now?: () => Date;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idParams = z.object({ id: UUID }).strict();
const emptyQuery = z.object({}).strict();
const payableBody = z.object({
  categoryId: UUID,
  costCenterId: UUID.optional(),
  installments: z.array(z.object({ dueDate: DATE, amountCents: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).strict()).min(1).max(120).optional(),
  idempotencyKey: z.string().min(16).max(128),
  acceptTotalMismatch: z.boolean().optional(),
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

const codesWith = (status: number) => RECEIVED_PAYABLE_ERROR_CODES.filter((code) => receivedPayableErrorStatus(code) === status);
const common = {
  200: { description: 'Dados', type: 'object', additionalProperties: true },
  400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (id ou corpo fora do formato)'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
    'O perfil de acesso não permite esta ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
  404: errorEnvelope(404, codesWith(404), 'Nota recebida não encontrada nesta empresa'),
} as const;
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  suggestion: {
    tags, security, summary: 'Conta a pagar sugerida da nota recebida',
    description: 'Parcelas das duplicatas do XML guardado (cobr/dup: number, dueDate, amountCents) ou uma parcela pelo valor da nota na data da emissão '
      + '(source xml|total), competenceDate, documentNumber, fornecedor pelo CNPJ do emitente ({ document, name, partyId, willCreate }), boletos do DDA do mesmo '
      + 'fornecedor com o valor de uma parcela ou do total (ddaMatches: só sugestão de vínculo), avisos e payableDocumentId (preenchido = já lançada; a tela esconde '
      + 'o botão). Exige notas recebidas: ver.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: common,
  },
  create: {
    tags, security, summary: 'Lança a conta a pagar da nota recebida',
    description: 'Corpo { categoryId (despesa), costCenterId?, installments? ([{ dueDate, amountCents }] somando o total da nota, ou a soma das duplicatas do XML '
      + 'com o aceite), idempotencyKey (16–128), acceptTotalMismatch? (boolean) }. '
      + 'Cria o título a pagar (origem nota_recebida) pelo razão da F3 e liga à nota; fornecedor inexistente é cadastrado com os dados do XML. Uma conta por nota: '
      + 'outra chave → 409 PAYABLE_ALREADY_CREATED (details.payableDocumentId); a mesma chave e o mesmo corpo → a mesma conta (replayed, 200). '
      + 'Nota desconhecida, cancelada, denegada ou sem valor → 409 FISCAL_RECEIVED_PAYABLE_NOT_ALLOWED. Nota recebida em homologação (ruling R-F4-18: só '
      + 'simulação e produção geram efeito financeiro) → 409 FISCAL_RECEIVED_PAYABLE_HOMOLOGATION (details.environment). Duplicatas do XML somando diferente '
      + 'do total da nota sem acceptTotalMismatch: true → 422 PAYABLE_TOTAL_MISMATCH (details.noteTotalCents e details.payableTotalCents, em centavos); com o '
      + 'aceite, lança pela soma das duplicatas e a trilha fiscal_received.payable.create guarda noteTotalCents, totalCents e totalMismatch.acceptedBy. '
      + 'Exige notas recebidas: criar E contas a pagar: criar.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: {
      ...common,
      201: { description: 'Conta a pagar lançada: { replayed, payable: { documentId, origin, originRef, totalCents, competenceDate, partyId, installments }, supplier }',
        type: 'object', additionalProperties: true },
      409: errorEnvelope(409, codesWith(409), 'A nota já virou conta a pagar ou não pode virar (desconhecida, cancelada, sem valor, homologação)'),
      422: errorEnvelope(422, [...codesWith(422), 'FINANCE_INPUT_INVALID', 'FINANCE_ALLOCATION_KIND_MISMATCH', 'FINANCE_REF_NOT_FOUND', 'IDEMPOTENCY_KEY_REUSED'],
        'Categoria, centro ou parcelas inválidos; ou duplicatas do XML divergentes do total da nota sem aceite (PAYABLE_TOTAL_MISMATCH)'),
      503: errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha de auditoria fora do ar; nada foi gravado'),
    },
  },
  links: {
    tags, security, summary: 'Vínculo da nota com a liquidação no financeiro',
    description: 'Lista { fiscalDocumentId, links: [{ financeDocumentId, grossCents, withheld (iss, irrf, pis_retido, cofins_retido, csll, inss), expectedNetCents, '
      + 'settledCents, discountCents, differenceCents (= expectedNetCents − settledCents), state (pendente|conferido|divergente), reason, withholdingPending, '
      + 'lastSettlementId, settledOn, splitStatus (pendente_norma|nao_aplicavel), segregatedIbsCents/segregatedCbsCents/splitReference (sempre null na v1), '
      + 'contractVersion }] }. Exige notas fiscais: ver; perfil "só os seus" → 403 ACCESS_OWN_ONLY.',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: { 200: common[200], 400: common[400], 401: common[401], 403: common[403],
      409: errorEnvelope(409, ['FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED'], 'Versão do contrato desconhecida no vínculo') },
  },
} as const;

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. Lançar exige as DUAS permissões. */
const accessFirst = {
  view: async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireCompanyWideAccess(request, { resource: 'fiscal_received', action: 'view' }); // F4-H6: recebida não tem dono
  },
  create: async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:write');
    await requireCompanyWideAccess(request, { resource: 'fiscal_received', action: 'create' }); // F4-H6: recebida não tem dono
    await requireAccess(request, { resource: 'finance_payables', action: 'create' });
  },
  links: async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireAccess(request, { resource: 'fiscal', action: 'view' });
    // O vínculo é do título da empresa: "só os seus" não vê (falha fechada).
    let ownOnly: boolean;
    try {
      const access = await request.server.access.forRequest(request);
      const grants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes('view'));
      ownOnly = access.isOwner !== true && (grants.length === 0 || grants.every((grant) => grant.ownOnly === true));
    } catch (error) {
      // FIX-O8 item 12: só "sem empresa na sessão" é o erro esperado (falha fechada); o resto propaga (500 com log).
      if (!(error instanceof AccessContextError)) throw error;
      ownOnly = true;
    }
    if (ownOnly) throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'fiscal', action: 'view' }));
  },
};

export async function registerFiscalReceivedPayableRoutes(app: FastifyInstance, dependencies: FiscalReceivedPayablePluginDependencies = {}): Promise<void> {
  const storage: ReceivedPayableStorage | undefined = app.hasDecorator('storage') ? { getObject: (key) => app.storage.getObject(key) } : undefined;
  const backend = dependencies.backend ?? (postgresReceivedPayableBackend(app.database, storage) as ReceivedPayableBackend<unknown>);
  const service = new ReceivedPayableService<unknown>({ backend, ...(dependencies.now ? { now: dependencies.now } : {}) });
  const links = dependencies.links ?? {
    transaction: <T>(scope: { tenantId: string; companyId: string }, work: (tx: unknown) => Promise<T>) => app.database.withTenantScope(scope, (tx) => work(tx)),
    repository: new PostgresSettlementLinkRepository() as unknown as SettlementLinkRepository<unknown>,
  };
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session): Promise<ReceivedPayableContext> => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      access: await request.server.access.forRequest(request),
      requestId: request.id,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.get('/api/fiscal/v2/received/:id/payable-suggestion', { schema: { ...schemas.suggestion, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst.view }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    return successResponse({ suggestion: await service.suggestPayable(await contextOf(request, session), id.toLowerCase()) }, request.id);
  });

  app.post('/api/fiscal/v2/received/:id/payable', { schema: schemas.create, preValidation: accessFirst.create }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = payableBody.parse(request.body ?? {});
    const result = await service.createPayable(await contextOf(request, session), id.toLowerCase(), {
      categoryId: body.categoryId.toLowerCase(), ...(body.costCenterId ? { costCenterId: body.costCenterId.toLowerCase() } : {}),
      ...(body.installments ? { installments: body.installments } : {}), idempotencyKey: body.idempotencyKey,
      ...(body.acceptTotalMismatch === undefined ? {} : { acceptTotalMismatch: body.acceptTotalMismatch }),
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.get('/api/fiscal/v2/documents/:id/settlement-links', { schema: { ...schemas.links, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst.links }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    const fiscalDocumentId = id.toLowerCase();
    const rows = await links.transaction(session.scope, (tx) => links.repository.listByFiscalDocument(tx, session.scope, fiscalDocumentId));
    for (const row of rows) assertContractVersion(row.contractVersion);
    return successResponse({ fiscalDocumentId, links: rows }, request.id);
  });

  // F4-F3 (I4): importação de produtos da recebida (registrada aqui para não mexer no app.ts).
  await registerFiscalReceivedProductImportRoutes(app, {
    ...(dependencies.productImport ? { backend: dependencies.productImport } : {}), ...(sink ? { audit: sink } : {}), storage,
  });
}
