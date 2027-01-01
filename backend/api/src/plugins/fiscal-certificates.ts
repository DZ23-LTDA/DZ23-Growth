import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  CERTIFICATE_ERROR_CODES,
  CertificateError,
  FiscalCertificateService,
  certificateErrorStatus,
  postgresCertificateStore,
} from '../fiscal/certificates/index.js';
import { fiscalActorNames } from '../fiscal/actor-names.js';
import { FISCAL_PROVIDER_ERROR_CODES } from '../fiscal/providers/index.js';
import { IntegrationCredentialCrypto } from '../integration-connections/index.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { requireIdentityConfirmation } from '../routes/auth/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalActorNameResolver } from '../fiscal/actor-names.js';
import type { CertificateActorContext, CertificateProviderResolver, CertificateScope, CertificateStore } from '../fiscal/certificates/index.js';

/**
 * F4-D6 (REQ-F4-034): certificado A1 e CSC da NFC-e SÓ NO BACKEND. Rotas novas; a antiga POST /api/fiscal/certificate
 * (settings.edit, `public-fiscal-focus.ts`) responde 410 RESOURCE_MOVED para esta desde a F4-L1.
 *
 *   POST /api/fiscal/v2/certificates                    fiscal_setup: editar   { establishmentId, idempotencyKey, filename?,
 *                                                                              certificateBase64, password } até 7 MB;
 *                                                                              201 criado / 200 mesma chave
 *   GET  /api/fiscal/v2/certificates/:establishmentId   fiscal_setup: ver      só metadados, dias até vencer, alertas e
 *                                                                              "CSC configurado"
 *   POST /api/fiscal/v2/nfce-csc                        fiscal_setup: editar   { establishmentId, cscId, csc }; a resposta
 *                                                                              nunca traz o CSC
 *   DELETE /api/fiscal/v2/certificates/:establishmentId fiscal_setup: aprovar  F4-H2 (I5): remove o A1 atual (o emissor apaga
 *                                                                              o arquivo; trilha; recusa com nota pendente ou
 *                                                                              emissão automática ligada)
 *
 * Ordem (padrão F3): sessão (401) → empresa da sessão → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*), tudo
 * ANTES de ler o corpo (`preParsing` no envio do arquivo, `preValidation` nas demais) → CHAVE-1, em enviar, trocar e
 * remover: a pessoa confirmou quem é há menos de 5 minutos (403 AUTH_STEP_UP_REQUIRED), também antes do corpo → validação (400 sem eco do que
 * veio) → serviço com a trilha na mesma transação → `successResponse`. Limite de taxa no envio (10/min) e no CSC (20/min).
 * A senha e o arquivo decodificado vivem só nesta requisição (o buffer é zerado no fim); nada disso vai para log
 * (o corpo não é registrado; `password`/`certificateBase64` estão na lista de redação do logger), trilha ou resposta.
 *
 * Inventário de acesso: fragmento `f4-certificados`. Junção: `app.ts` chama `registerFiscalCertificateRoutes(app)`
 * depois de `registerAccessControl`, `registerAuditTrailRoutes` e `registerPublicIntegrationConnectionRoutes`.
 */
export type FiscalCertificatePluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryCertificateStore()`. */
  store?: CertificateStore<unknown>;
  /**
   * Emissor fiscal que recebe o arquivo (DEC-69: open_notas_br; Focus só reserva). Padrão: nenhum até a porta v2 ganhar
   * `uploadCertificate` (junção anotada no relatório da D6) → 409 FISCAL_PROVIDER_NOT_CONNECTED, nada guardado.
   */
  providers?: CertificateProviderResolver;
  /** Cripto do cofre (a mesma de integration_connections). Padrão: JWT_SECRET + chave `integration-v1`. */
  crypto?: IntegrationCredentialCrypto;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
  /** Certificado autoassinado aceito? Padrão: só fora de produção (teste e simulação). */
  allowSelfSigned?: boolean;
  /** FIX-O9 (item 7): nome de exibição de quem pediu a remoção. Padrão: o resolvedor da trilha (app.users). */
  actorNames?: FiscalActorNameResolver;
};

/** Corpo JSON do envio: 5 MB de arquivo em base64 (~6,7 MB) + campos (o mesmo teto da rota antiga). */
export const FISCAL_CERTIFICATE_BODY_LIMIT = 7_500_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const uploadBody = z.object({
  establishmentId: z.string().regex(UUID),
  idempotencyKey: z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9._:-]+$/u),
  filename: z.string().trim().min(1).max(180).regex(/^[^/\\]+\.(?:pfx|p12)$/iu).optional(),
  certificateBase64: z.string().min(100).max(7_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  password: z.string().min(1).max(256),
}).strict();
const cscBody = z.object({
  establishmentId: z.string().regex(UUID),
  cscId: z.string().max(20),
  csc: z.string().max(100),
}).strict();
const statusParams = z.object({ establishmentId: z.string().regex(UUID) }).strict();
const removeBody = z.object({ reason: z.string().trim().min(3).max(500).optional() }).strict();
const DEFAULT_REMOVAL_REASON = 'Removido pela pessoa responsável nas Configurações fiscais.';

/** Validação sem eco: em caso de erro, só os nomes dos campos (nunca o valor recebido). */
function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.') || '(corpo)'))];
    throw new CertificateError('CERTIFICATE_BODY_INVALID', { fields });
  }
  return result.data;
}

function decodePfx(base64: string): Buffer {
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.toString('base64').replace(/=+$/u, '') !== base64.replace(/=+$/u, '')) throw new CertificateError('CERTIFICATE_BODY_INVALID', { fields: ['certificateBase64'] });
  return buffer;
}

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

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

const codesWith = (status: number) => CERTIFICATE_ERROR_CODES.filter((code) => certificateErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido fora do formato (o valor recebido nunca é devolvido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED; ACCESS_OWN_ONLY para "só os seus": a configuração é da empresa inteira)');
const E403_CONFIRM = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'AUTH_STEP_UP_REQUIRED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED; ACCESS_OWN_ONLY para "só os seus": a configuração é da empresa inteira), ou falta confirmar a identidade para mexer no certificado (AUTH_STEP_UP_REQUIRED, com details.methods e details.reauthentication)');
const E404 = errorEnvelope(404, codesWith(404), 'Estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE'], 'Estabelecimento desativado, chave reusada ou emissor fiscal não conectado');
const E413 = errorEnvelope(413, ['FST_ERR_CTP_BODY_TOO_LARGE'], 'Arquivo maior que o limite');
const E422 = errorEnvelope(422, [...codesWith(422), 'FISCAL_PROVIDER_REJECTED'], 'Senha, CNPJ (outra raiz), validade ou cadeia do certificado; recusa do emissor');
const E502 = errorEnvelope(502, [...codesWith(502), ...FISCAL_PROVIDER_ERROR_CODES.filter((code) => code.endsWith('_LOST') || code.endsWith('_LARGE') || code.endsWith('_REJECTED'))], 'Emissor fiscal');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'FISCAL_PROVIDER_UNREACHABLE'], 'Trilha ou emissor indisponível; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  upload: {
    tags, security, summary: 'Envia o certificado A1 do estabelecimento (guarda só metadados)',
    description: 'Corpo { establishmentId, idempotencyKey (16–128), filename? (.pfx/.p12), certificateBase64 (até 5 MB), password }. O arquivo é lido '
      + 'só em memória e enviado ao emissor fiscal; o DZ23 guarda CNPJ, titular, validade, impressão digital SHA-256 e cadeia. Exige configurações '
      + 'fiscais: editar.',
    response: { 200: ok('Mesmo envio de antes (mesma chave)'), 201: ok('Certificado registrado'), 400: E400, 401: E401, 403: E403_CONFIRM, 404: E404, 409: E409, 413: E413, 422: E422, 502: E502, 503: E503 },
  },
  status: {
    tags, security, summary: 'Certificado A1 atual do estabelecimento (só metadados) e situação do CSC',
    description: 'Exige configurações fiscais: ver. Nunca devolve senha, arquivo ou CSC. FIX-O9: removal = { status: pendente, requestedAt, requestedByName } '
      + 'enquanto a remoção pedida não terminou no emissor (a emissão do estabelecimento fica bloqueada; remova de novo para concluir); senão null.',
    params: { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } },
    response: { 200: ok('Metadados, dias até vencer, alertas e "CSC configurado"'), 400: E400, 401: E401, 403: E403, 404: E404 },
  },
  csc: {
    tags, security, summary: 'Grava o CSC da NFC-e do estabelecimento (cifrado; nunca devolvido)',
    description: 'Corpo { establishmentId, cscId (até 6 dígitos), csc (16–36 letras e números) }. Exige configurações fiscais: editar.',
    response: { 200: ok('{ configured: true, cscId, sentToProvider }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 502: E502, 503: E503 },
  },
  remove: {
    tags, security, summary: 'Remove o certificado A1 atual do estabelecimento (apaga no emissor; trilha de auditoria)',
    description: 'Corpo opcional { reason? (3–500) }. Recusa com 409 se houver nota em envio ou com situação incerta (CERTIFICATE_REMOVAL_PENDING_DOCUMENTS), '
      + 'com a emissão automática ligada (CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED) ou se o emissor não permitir apagar (CERTIFICATE_REMOVAL_UNAVAILABLE). '
      + 'O emissor apaga o arquivo e a senha do cofre dele (o DZ23 só guarda metadados); depois, a emissão do estabelecimento recusa com o erro de '
      + 'certificado ausente até outro ser enviado. Exige configurações fiscais: aprovar.',
    params: { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } },
    response: { 200: ok('{ establishmentId, certificateId, removedAt }'), 400: E400, 401: E401, 403: E403_CONFIRM, 404: E404, 409: E409, 502: E502, 503: E503 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

type Session = { scope: CertificateScope; actorId: string };

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = (action: Extract<AccessAction, 'view' | 'edit' | 'approve'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: 'fiscal_setup', action }); // FIX-O9: configuração não tem dono
};

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFiscalCertificateRoutes(app: FastifyInstance, dependencies: FiscalCertificatePluginDependencies = {}): Promise<void> {
  const production = app.hasDecorator('config') && app.config.get('NODE_ENV') === 'production';
  const crypto = dependencies.crypto ?? new IntegrationCredentialCrypto({ secret: app.config.get('JWT_SECRET'), keyId: 'integration-v1' });
  const store = dependencies.store ?? (postgresCertificateStore(app.database) as CertificateStore<unknown>);
  const service = new FiscalCertificateService({
    store,
    providers: dependencies.providers ?? (async () => null),
    crypto,
    ...(dependencies.now ? { now: dependencies.now } : {}),
    allowSelfSigned: dependencies.allowSelfSigned ?? !production,
  });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const actorNames: FiscalActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));

  const contextOf = (request: FastifyRequest, session: Session): CertificateActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      requestId: request.id,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.post('/api/fiscal/v2/certificates', {
    schema: schemas.upload,
    bodyLimit: FISCAL_CERTIFICATE_BODY_LIMIT,
    // Abrir e conferir um PFX custa CPU: no máximo 10 envios por minuto.
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    // Perfil ANTES de ler o corpo (até 7 MB).
    preParsing: async (request, _reply, payload) => {
      await accessFirst('edit')(request);
      await requireIdentityConfirmation(app, request);
      return payload;
    },
  }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = parsed(uploadBody, request.body);
    const pfx = decodePfx(body.certificateBase64);
    try {
      const result = await service.upload(contextOf(request, session), {
        establishmentId: body.establishmentId.toLowerCase(), pfx, password: body.password, idempotencyKey: body.idempotencyKey,
      });
      return reply.status(result.replayed ? 200 : 201).send(successResponse({ certificate: result.certificate }, request.id));
    } finally {
      pfx.fill(0);
    }
  });

  app.get('/api/fiscal/v2/certificates/:establishmentId', { schema: schemas.status, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { establishmentId } = parsed(statusParams, request.params);
    const { removal, ...status } = await service.status(session.scope, establishmentId.toLowerCase());
    // FIX-O9 (item 7): a remoção em andamento vai com o NOME de quem pediu (nunca o id nem o e-mail).
    const nameOf = removal ? await fiscalActorNames(actorNames, [{ actorId: removal.requestedBy }]) : null;
    return successResponse({
      ...status,
      removal: removal && nameOf ? { status: removal.status, requestedAt: removal.requestedAt, requestedByName: nameOf({ actorId: removal.requestedBy }) } : null,
    }, request.id);
  });

  app.post('/api/fiscal/v2/nfce-csc', {
    schema: schemas.csc,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    preValidation: accessFirst('edit'),
  }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = parsed(cscBody, request.body);
    return successResponse(await service.setNfceCsc(contextOf(request, session), {
      establishmentId: body.establishmentId.toLowerCase(), cscId: body.cscId, csc: body.csc,
    }), request.id);
  });

  // F4-H2 (I5): remover o certificado A1 — ato do dono (aprovar), antes de ler o corpo.
  app.delete('/api/fiscal/v2/certificates/:establishmentId', {
    schema: schemas.remove,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    preValidation: async (request) => {
      await accessFirst('approve')(request);
      await requireIdentityConfirmation(app, request);
    },
  }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { establishmentId } = parsed(statusParams, request.params);
    const body = parsed(removeBody, request.body ?? {});
    const result = await service.remove(contextOf(request, session), { establishmentId: establishmentId.toLowerCase(), reason: body.reason ?? DEFAULT_REMOVAL_REASON });
    return successResponse({ establishmentId: result.establishmentId, certificateId: result.certificateId, removedAt: result.removedAt }, request.id);
  });
}
