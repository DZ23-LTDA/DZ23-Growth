import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  FISCAL_ARCHIVE_ERROR_CODES,
  FiscalArchiveService,
  MAX_DOWNLOAD_TTL_SECONDS,
  fiscalArchiveErrorStatus,
  postgresFiscalArchiveBackend,
} from '../fiscal/archive/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalArchiveBackend, FiscalArchiveContext, FiscalArchiveStorage } from '../fiscal/archive/index.js';
import type { FiscalScope } from '../fiscal/issuance/index.js';

/**
 * F4-G1: download dos arquivos fiscais guardados PELO DZ23 (não baixa do provedor a cada pedido).
 *
 *   GET /api/fiscal/v2/documents/:id/files       fiscal: ver   arquivos da nota (metadados: tipo, sha256, tamanho, guarda)
 *   GET /api/fiscal/v2/files/:fileId/download    fiscal: ver   URL assinada curta (?ttlSeconds 1–900; padrão 300)
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa da sessão → RBAC `workspace:data:read` → perfil (403 ACCESS_*) — tudo
 * no `preValidation` — → zod (400) → serviço ("só os seus" pelo dono da operação de origem, falha fechada) com a trilha
 * `fiscal.file.download_url` na mesma transação. O caminho antigo `/api/fiscal/documents/:id/artifacts/:kind` continua
 * só para as notas antigas (leitura, F4-L1). Inventário: fragmento `f4-arquivos-fiscais`. Junção: `app.ts` chama `registerFiscalFileRoutes(app)` depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes` (e do armazenamento `app.storage`).
 */
export type FiscalFilePluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: FiscalArchiveBackend<unknown>;
  /** Padrão: `app.storage` (S3/MinIO da F0). */
  storage?: FiscalArchiveStorage;
  clock?: { now(): Date };
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, o link é recusado (503). */
  audit?: AuditSink;
};

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const documentIdParams = z.object({ id: UUID }).strict();
const fileParams = z.object({ fileId: UUID }).strict();
const downloadQuery = z.object({ ttlSeconds: z.coerce.number().int().min(1).max(MAX_DOWNLOAD_TTL_SECONDS).optional() }).strict();
const emptyQuery = z.object({}).strict();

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

const codesWith = (status: number) => FISCAL_ARCHIVE_ERROR_CODES.filter((code) => fiscalArchiveErrorStatus(code) === status);
const read = {
  200: { description: 'Dados', type: 'object', additionalProperties: true },
  400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (id ou prazo fora do formato)'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite ver notas fiscais (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
  404: errorEnvelope(404, codesWith(404), 'Nota ou arquivo não encontrado nesta empresa'),
  503: errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'Trilha ou armazenamento fora do ar; nenhum link foi gerado'),
} as const;
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  list: {
    tags, security, summary: 'Arquivos fiscais guardados da nota',
    description: 'XML autorizado, XML dos eventos e PDF (DANFE, DANFCE, DANFSe, DACTE, DAMDFE, DACE, DANFE-COM, DANFGas) guardados pelo DZ23, com sha256, '
      + 'tamanho, emissor, ambiente e classe de guarda. Sem conteúdo. Exige notas fiscais: ver ("só os seus" pelo dono da operação).',
    params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    response: read,
  },
  download: {
    tags, security, summary: 'Link curto para baixar um arquivo fiscal guardado',
    description: `URL assinada (ttlSeconds de 1 a ${MAX_DOWNLOAD_TTL_SECONDS}; padrão 300). Exige notas fiscais: ver ("só os seus" pelo dono da operação).`,
    params: { type: 'object', properties: { fileId: { type: 'string', format: 'uuid' } } },
    response: read,
  },
} as const;

function sessionOf(request: FastifyRequest): { scope: FiscalScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes de qualquer leitura: sessão → empresa → RBAC → perfil. */
const accessFirst = async (request: FastifyRequest) => {
  sessionOf(request);
  await requireAccess(request, { resource: 'fiscal', action: 'view' });
};

/** "Só os seus" em `fiscal: ver`: true quando toda concessão é só dos seus (o dono nunca). Erro → true (falha fechada). */
async function ownOnly(request: FastifyRequest): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'fiscal', action: 'view' }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes('view'));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

export async function registerFiscalFileRoutes(app: FastifyInstance, dependencies: FiscalFilePluginDependencies = {}): Promise<void> {
  const storage = dependencies.storage ?? (app.hasDecorator('storage') ? app.storage : undefined);
  const service = new FiscalArchiveService({
    backend: dependencies.backend ?? (postgresFiscalArchiveBackend(app.database) as FiscalArchiveBackend<unknown>),
    storage: storage ?? {
      putObject: async () => { throw new Error('armazenamento não registrado'); },
      createSignedDownloadUrl: async () => { throw new Error('armazenamento não registrado'); },
    },
    clock: dependencies.clock ?? { now: () => new Date() },
    logger: { error: (payload, message) => app.log.error(payload, message), warn: (payload, message) => app.log.warn(payload, message) },
  });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest): Promise<FiscalArchiveContext> => {
    const session = sessionOf(request);
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      actorKind: 'pessoa',
      requestId: request.id,
      ownOnly: await ownOnly(request),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };

  app.get('/api/fiscal/v2/documents/:id/files', { schema: { ...schemas.list, ...documentQuery(emptyQuery), ...documentParams(documentIdParams) }, preValidation: accessFirst }, async (request) => {
    const { id } = documentIdParams.parse(request.params ?? {});
    emptyQuery.parse(request.query ?? {});
    return successResponse({ files: await service.listFiles(await contextOf(request), id) }, request.id);
  });

  app.get('/api/fiscal/v2/files/:fileId/download', { schema: { ...schemas.download, ...documentQuery(downloadQuery), ...documentParams(fileParams) }, preValidation: accessFirst }, async (request) => {
    const { fileId } = fileParams.parse(request.params ?? {});
    const query = downloadQuery.parse(request.query ?? {});
    const result = await service.downloadUrl(await contextOf(request), { fileId, ...(query.ttlSeconds === undefined ? {} : { ttlSeconds: query.ttlSeconds }) });
    return successResponse(result, request.id);
  });
}
