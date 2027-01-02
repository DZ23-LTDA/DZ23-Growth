import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { auditSinkOf, AuditWriteError, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { conversationErasePorts } from '../composition/index.js';
import { successResponse } from '../core/responses.js';
import { isUnreadablePhone, readPhones } from '../../../shared/src/phone-numbers.js';
import {
  LEGAL_HOLD_REASONS,
  PrivacyEraseDoubts,
  PrivacyEraseJobs,
  PRIVACY_ERASE_SYSTEM_ACTOR,
  PrivacySubjectsService,
  SUBJECT_REQUEST_CHANNELS,
  SUBJECT_REQUEST_STATUSES,
  SUBJECT_REQUEST_TYPES,
  drizzlePrivacySubjectsStore,
  partyConversationsEraser,
  privacyErrors,
  withoutHoldDetails,
} from '../privacy/subject-requests/index.js';
import { decidePartyView, assertPartyDecision } from '../routes/parties/party-access.js';
import { workerAuditRequest } from '../scheduler/operations-worker.runtime.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { LinkedPartyAnonymizer, PrivacyContext, PrivacyParty, PrivacySubjectsStore, SubjectRequest, SubjectScope } from '../privacy/subject-requests/index.js';

/**
 * F2-H3: LGPD do titular (cliente, fornecedor ou transportadora).
 *   POST /api/privacy/subject-requests                 { requesterName, channel, type, partyId?, details?, idempotencyKey? } → 201 (200 na repetição)
 *   GET  /api/privacy/subject-requests?status=&type=&partyId=&dueWithinDays=&page=&pageSize=
 *   POST /api/privacy/subject-requests/:id/complete    { response }
 *   POST /api/privacy/subject-requests/:id/refuse      { reason }
 *   GET  /api/parties/:id/personal-data                → JSON com os dados pessoais do titular
 *   POST /api/parties/:id/anonymize                    { requestId, confirm: true } → 409 PARTY_HAS_OPEN_RECEIVABLES com título em aberto
 *   POST /api/parties/:id/anonymize                    { requestId, confirm: true } → 409 PARTY_HAS_OPEN_FINANCE com pendência no financeiro
 *   GET  /api/parties/:id/legal-holds                  → processos ligados à pessoa (R-SEG-19)
 *   POST /api/parties/:id/legal-holds                  { reason, reference?, previousPhones? } → 201; enquanto aberto, o apagamento espera
 *   POST /api/privacy/legal-holds/:id/release          → encerra o processo e retoma os pedidos que esperavam
 *   POST /api/privacy/subject-requests/:id/legal-decision { reason, holdIds } → segue com o apagamento mesmo com estes processos abertos; lista mudou → 409
 *   GET  /api/privacy/subject-requests/:id/doubts      → o que pode ser da pessoa e espera decisão
 *   POST /api/privacy/subject-requests/:id/doubts/:doubtId { decision, phone? } → apaga ou mantém; o pedido só conclui sem nenhuma
 * Acesso (fragmento `f2-lgpd-titular`): `privacy_requests.create|view|approve`, decidido ANTES do corpo
 * (anonimizar e exportar = approve); exportar, anonimizar e registrar com pessoa exigem ver a pessoa
 * (view em customers/suppliers pelos papéis, "só os seus" pelo dono), reconferido na transação.
 * Pedidos com `privacy_requests` "só os seus" listam só os que a pessoa registrou.
 * Junção: `app.ts` chama `registerPrivacySubjectsRoutes(app)` depois do banco, do controle de acesso e
 * da trilha (usa `app.auditTrail`); o app de teste passa `{ store: inMemoryPrivacySubjectsStore(...) }`.
 */
export type PrivacySubjectsPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, RLS por empresa). */
  store?: PrivacySubjectsStore<unknown>;
  /** Sem ela: a trilha da app. Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
  /** Relógio (testes). */
  now?: () => Date;
  /**
   * Junção F5 onda 1: anonimizações de outros módulos ligadas ao titular (aceite da OS), na MESMA transação do pedido.
   * O `app.ts` liga o padrão do Postgres; o app de teste liga o da memória.
   */
  linkedAnonymizers?: readonly LinkedPartyAnonymizer<unknown>[];
  /** SEG-13: o que sai antes do cadastro. Sem ela e com o Postgres: as conversas e a memória da Sofia. */
  erasersBeforeParty?: readonly LinkedPartyAnonymizer<unknown>[];
};

const companyQuerySchema = z.object({ companyId: z.string().trim().min(1).max(200).optional() }).strict();
const idParamsSchema = z.object({ id: z.string().max(100) }).strict();
const text = (max: number) => z.string().trim().min(1).max(max);

const openBodySchema = z.object({
  requesterName: text(200),
  channel: z.enum(SUBJECT_REQUEST_CHANNELS),
  type: z.enum(SUBJECT_REQUEST_TYPES),
  partyId: z.string().trim().max(100).optional(),
  details: text(5000).optional(),
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
}).strict();

const listQuerySchema = z.object({
  companyId: z.string().trim().min(1).max(200).optional(),
  id: z.string().trim().max(100).optional(),
  status: z.enum(SUBJECT_REQUEST_STATUSES).optional(),
  type: z.enum(SUBJECT_REQUEST_TYPES).optional(),
  partyId: z.string().trim().max(100).optional(),
  dueWithinDays: z.coerce.number().int().min(0).max(30).optional(),
  erasePending: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

const completeBodySchema = z.object({ response: text(10_000) }).strict();
const refuseBodySchema = z.object({ reason: text(10_000) }).strict();
/** Um número que dá para procurar: com DDD (ou o código do outro país) e sem sobra. */
function hasWholePhone(value: string): boolean {
  const keys = readPhones(value);
  return keys.length > 0 && keys.every((key) => !isUnreadablePhone(key) && key.length > 9);
}
const doubtParamsSchema = z.object({ id: z.string().max(100), doubtId: z.string().max(100) }).strict();
const doubtBodySchema = z.object({ decision: z.enum(['apagar', 'manter']), phone: z.string().trim().max(40).refine(hasWholePhone, 'Informe o telefone certo, com DDD ou, se for de outro país, com + e o código do país.').optional() }).strict();
const legalHoldBodySchema = z.object({
  reason: z.enum(LEGAL_HOLD_REASONS),
  reference: text(200).optional(),
  previousPhones: z.array(z.string().trim().max(40).refine(hasWholePhone, 'Informe o telefone antigo com DDD ou, se for de outro país, com + e o código do país.')).max(10).optional(),
}).strict();
const legalDecisionBodySchema = z.object({ reason: z.string().trim().min(10).max(1000), holdIds: z.array(z.string().uuid().toLowerCase()).min(1).max(200) }).strict();
const emptyBodySchema = z.object({}).strict().nullish();
const anonymizeBodySchema = z.object({ requestId: z.string().trim().min(1).max(100), confirm: z.boolean().optional() }).strict();

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): SubjectScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

/** `preValidation`: sessão, empresa, RBAC e `privacy_requests.<ação>` antes de qualquer leitura do corpo. */
function privacyAccessFirst(action: Extract<AccessAction, 'view' | 'create' | 'approve'>, permission: 'workspace:data:read' | 'workspace:data:write') {
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource: 'privacy_requests', action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Quem pede vê a pessoa (pelos papéis e pelo dono); senão, o 404 da pessoa inexistente. */
function enforcePartyView(actorId: string, access: EffectiveAccess, party: PrivacyParty): void {
  const subject = { roles: party.roles, ownerId: party.ownerId };
  assertPartyDecision(actorId, access, subject, decidePartyView(actorId, access, subject), privacyErrors.partyNotFound);
}

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    additionalProperties: true,
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'PRIVACY_CONFIRMATION_REQUIRED'], 'Pedido inválido, ou anonimização sem confirm: true');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não tem privacy_requests (create, view ou approve) ou não vê a pessoa');
const E404 = errorEnvelope(404, ['PARTY_NOT_FOUND', 'PRIVACY_REQUEST_NOT_FOUND', 'PRIVACY_LEGAL_HOLD_NOT_FOUND', 'PRIVACY_DOUBT_NOT_FOUND'], 'Pessoa, pedido, processo ou item em dúvida não encontrado (ou de outra empresa)');
const E409 = errorEnvelope(409, ['PRIVACY_REQUEST_CLOSED', 'PRIVACY_ERASE_PENDING', 'PRIVACY_DOUBTS_PENDING', 'PRIVACY_DOUBT_DECIDED', 'PRIVACY_LEGAL_HOLD', 'PRIVACY_LEGAL_HOLD_RELEASED', 'PRIVACY_LEGAL_HOLDS_CHANGED', 'PRIVACY_REQUEST_NOT_SUSPENDED', 'PRIVACY_REQUEST_IDEMPOTENCY_KEY_REUSED', 'PARTY_HAS_OPEN_RECEIVABLES', 'PARTY_HAS_OPEN_FINANCE', 'PARTY_HAS_ACTIVE_CONTRACTS', 'PARTY_ALREADY_ANONYMIZED', 'PRIVACY_PROTOCOL_EXHAUSTED'], 'Pedido já fechado, ainda incompleto (falta apagar uma parte das conversas, a memória da Sofia ou um arquivo), com dúvida por decidir ou aguardando um processo, processo já encerrado, lista de processos diferente da enviada (a de agora vai em details.holds), chave reusada, pendência no financeiro (título aberto a receber ou a pagar, cobrança ativa, Pix Automático vivo, pagamento sem título), contrato ativo ou cadastro já anonimizado');
const E422 = errorEnvelope(422, ['PRIVACY_REQUEST_TYPE_MISMATCH', 'PRIVACY_REQUEST_PARTY_MISMATCH', 'PRIVACY_DOUBT_PHONE_REQUIRED'], 'O pedido não é de anonimização/eliminação, é de outra pessoa ou falta o telefone certo da dúvida');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi gravado');

const security = [{ bearerAuth: [] }];
// Sem `format: uuid`: id fora do formato responde 404 (como o inexistente), não 400 antes do perfil.
const params = (what: string) => ({ type: 'object', properties: { id: { type: 'string', description: `UUID ${what}` } } } as const);

export const openSubjectRequestRouteSchema = {
  tags: ['privacy'], security,
  summary: 'Registra um pedido do titular (LGPD art. 18) — protocolo LGPD-AAAA-000123 e prazo de 15 dias',
  description: 'Corpo: { requesterName, channel, type, partyId?, details?, idempotencyKey? }. A mesma idempotencyKey devolve o mesmo pedido (200). Exige privacy_requests.create; com partyId, ver a pessoa.',
  body: {
    type: 'object',
    properties: {
      requesterName: { type: 'string', description: 'Quem pediu (1 a 200).' },
      channel: { type: 'string', enum: [...SUBJECT_REQUEST_CHANNELS] },
      type: { type: 'string', enum: [...SUBJECT_REQUEST_TYPES] },
      partyId: { type: 'string', description: 'UUID da pessoa (opcional: pode ser ligado na anonimização).' },
      details: { type: 'string', description: 'Detalhes do pedido (até 5000).' },
      idempotencyKey: { type: 'string', description: '8 a 200 caracteres.' },
    },
  },
  response: { 200: ok('Pedido já registrado com esta chave'), 201: ok('Pedido registrado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const listSubjectRequestsRouteSchema = {
  tags: ['privacy'], security,
  summary: 'Fila de pedidos do titular, com dias até o prazo e destaque dos que vencem em até 3 dias',
  description: 'Filtros: id (um pedido, em qualquer situação), status, type, partyId, dueWithinDays (0 a 30; só em aberto com prazo até agora + N dias, inclui vencidos), erasePending (true: só os com apagamento incompleto ou dúvida por decidir; false: só os sem), page, pageSize. No pedido que espera, legalHold traz reasons e holds só para quem tem privacy_requests.approve. Exige privacy_requests.view.',
  response: { 200: ok('{ items, total, page, pageSize } — cada item com daysToDue e dueSoon'), 400: E400, 401: E401, 403: E403 },
} as const;

export const completeSubjectRequestRouteSchema = {
  tags: ['privacy'], security,
  summary: 'Conclui o pedido do titular com a resposta',
  params: params('do pedido'),
  body: { type: 'object', properties: { response: { type: 'string', description: 'Resposta dada ao titular (1 a 10000).' } } },
  response: { 200: ok('Pedido concluído'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const refuseSubjectRequestRouteSchema = {
  tags: ['privacy'], security,
  summary: 'Recusa o pedido do titular com o motivo',
  params: params('do pedido'),
  body: { type: 'object', properties: { reason: { type: 'string', description: 'Motivo da recusa (1 a 10000).' } } },
  response: { 200: ok('Pedido recusado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const partyPersonalDataRouteSchema = {
  tags: ['privacy', 'parties'], security,
  summary: 'Exporta os dados pessoais do titular (JSON, LGPD art. 18, II e V)',
  description: 'Cadastro, endereços, contatos, resumo de vendas e títulos, contratos, oportunidades, consultas de crédito (resumo), linhas de importação, pedidos, a contagem da trilha e o financeiro (títulos, baixas, cobranças, mensagens da régua, Pix Automático e extrato). Exige privacy_requests.approve e ver a pessoa.',
  params: params('da pessoa'),
  response: { 200: ok('Dados pessoais do titular'), 401: E401, 403: E403, 404: E404, 503: E503 },
} as const;

export const anonymizePartyRouteSchema = {
  tags: ['privacy', 'parties'], security,
  summary: 'Anonimiza o titular pelo pedido (irreversível), guardando o mínimo que a lei exige',
  description: 'Corpo: { requestId, confirm: true }. Pedido de anonimização ou eliminação, em aberto, da mesma pessoa (ou sem pessoa). Com título em aberto: 409 PARTY_HAS_OPEN_RECEIVABLES; com pendência no financeiro: 409 PARTY_HAS_OPEN_FINANCE. '
    + 'Apaga contatos, endereços, e-mail, telefones, nascimento, observações e tags; troca o nome por "Titular anonimizado <protocolo>"; guarda nome e documento por venda/título com retentionUntil (LGPD art. 16, I). Mantém títulos, baixas, razão, cobranças, extrato e Pix Automático com retention_until (5 anos) e troca o nome pelo rótulo. As conversas saem por etapas: se faltar uma parte, a memória da Sofia ou um arquivo, responde 200 com request.status em_andamento e request.erasePending true: o sistema termina sozinho, e repetir a chamada tenta na hora. Conversa que pode ser da pessoa, mas sem certeza, não é apagada: request.pendingDoubts diz quantas esperam decisão (GET /api/privacy/subject-requests/:id/doubts) e o pedido só é concluído sem nenhuma. Com processo aberto ligado à pessoa, nada é apagado: responde 200 com party.anonymizedAt nulo e request.legalHold (desde quando, os processos e o texto para responder ao titular). Exige privacy_requests.approve e ver a pessoa.',
  params: params('da pessoa'),
  body: { type: 'object', properties: { requestId: { type: 'string' }, confirm: { type: 'boolean', description: 'Precisa ser true: não dá para desfazer.' } } },
  response: { 200: ok('{ party, request, erased, retained, retention, cleared }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const listLegalHoldsRouteSchema = {
  tags: ['privacy', 'parties'], security,
  summary: 'Processos ligados à pessoa, os abertos primeiro',
  description: 'Enquanto houver processo aberto, o apagamento dos dados da pessoa espera. Exige privacy_requests.approve e ver a pessoa.',
  params: params('da pessoa'),
  response: { 200: ok('{ items, unreadablePhones } — unreadablePhones: telefones do cadastro que não dá para ler; corrija-os para o processo alcançar as conversas deles'), 401: E401, 403: E403, 404: E404 },
} as const;

export const listEraseDoubtsRouteSchema = {
  tags: ['privacy'], security,
  summary: 'O que pode ser do titular e espera a decisão de quem trata o pedido',
  description: 'Cada item: id, kind (conversa, telefone ou registro), reason (outro_cadastro, numero_parecido, numero_digitado, numero_informado, guarda, telefone_ilegivel, sem_empresa), phone, name, channel, lastMessageAt, count e waiting (há processo aberto agora: só dá para apagar depois do encerramento). Exige privacy_requests.approve e ver a pessoa.',
  params: params('do pedido'),
  response: { 200: ok('{ items }'), 401: E401, 403: E403, 404: E404 },
} as const;

export const decideEraseDoubtRouteSchema = {
  tags: ['privacy'], security,
  summary: 'Decide uma dúvida do pedido: apagar (é desta pessoa) ou manter (não é)',
  description: 'Corpo: { decision, phone? }. No telefone que não dá para ler, apagar pede phone com o número certo: as conversas dele entram na lista para decidir; manter diz que não há o que procurar. Com processo aberto ligado à conversa: 409 PRIVACY_LEGAL_HOLD e o item continua na lista. Repetir a mesma decisão não muda nada. Sem mais dúvidas, o pedido é concluído. Exige privacy_requests.approve e ver a pessoa.',
  params: { type: 'object', properties: { id: { type: 'string', description: 'UUID do pedido' }, doubtId: { type: 'string', description: 'UUID do item' } } },
  body: { type: 'object', properties: { decision: { type: 'string', enum: ['apagar', 'manter'] }, phone: { type: 'string', description: 'O telefone certo, com DDD (só no telefone ilegível).' } } },
  response: { 200: ok('{ request, items } — o pedido e o que ainda falta decidir'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const openLegalHoldRouteSchema = {
  tags: ['privacy', 'parties'], security,
  summary: 'Registra um processo ligado à pessoa: o apagamento dos dados dela espera até o encerramento',
  params: params('da pessoa'),
  body: { type: 'object', properties: { reason: { type: 'string', enum: [...LEGAL_HOLD_REASONS] }, reference: { type: 'string', description: 'Número do processo ou outra referência (até 200).' }, previousPhones: { type: 'array', items: { type: 'string' }, description: 'Telefones que a pessoa usou antes e já não estão no cadastro, com DDD (até 10): as conversas desses números também ficam guardadas.' } } },
  response: { 201: ok('Processo registrado'), 400: E400, 401: E401, 403: E403, 404: E404, 503: E503 },
} as const;

export const releaseLegalHoldRouteSchema = {
  tags: ['privacy'], security,
  summary: 'Encerra o processo e retoma os apagamentos que ele segurava',
  params: params('do processo'),
  response: { 200: ok('{ hold, resumed } — cada pedido retomado, com blockedBy se ainda houver o que resolver'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const legalDecisionRouteSchema = {
  tags: ['privacy'], security,
  summary: 'Decide seguir com o apagamento mesmo com processo aberto, com o motivo na trilha',
  description: 'Corpo: { reason, holdIds }. Vale só para os processos enviados, que precisam ser os que seguram o pedido agora (request.legalHold.holds); se a lista mudou, 409 PRIVACY_LEGAL_HOLDS_CHANGED com a lista nova e nada é decidido. Exige privacy_requests.approve e ver a pessoa.',
  params: params('do pedido'),
  body: { type: 'object', properties: { reason: { type: 'string', description: 'Motivo da decisão (10 a 1000).' }, holdIds: { type: 'array', items: { type: 'string' }, description: 'Ids dos processos conferidos na tela (1 a 200).' } } },
  response: { 200: ok('{ request, blockedBy? }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

/** O que sai fora do banco (memória da Sofia e arquivos), com a trilha da app; o erro técnico fica só no registro do servidor. */
function eraseJobs(app: FastifyInstance, sink: () => AuditSink | undefined): PrivacyEraseJobs {
  return new PrivacyEraseJobs(app.database, conversationErasePorts(app), {
    audit: async (event, transaction) => {
      const target = sink();
      if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(target, workerAuditRequest('privacidade:apagamento'), { ...event, actorKind: 'system', actorId: PRIVACY_ERASE_SYSTEM_ACTOR }, transaction);
    },
    onError: (failure) => app.log.error({ ...failure }, 'privacy_erase_unavailable'),
  });
}

export async function registerPrivacySubjectsRoutes(app: FastifyInstance, dependencies: PrivacySubjectsPluginDependencies = {}): Promise<void> {
  const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);
  const jobs = dependencies.store ? undefined : eraseJobs(app, sink);
  const doubts = jobs ? new PrivacyEraseDoubts(app.database, jobs) : undefined;
  const erasersBeforeParty = dependencies.erasersBeforeParty ?? (jobs ? [partyConversationsEraser(jobs)] : []);
  const service = new PrivacySubjectsService<unknown>(
    dependencies.store ?? drizzlePrivacySubjectsStore(app.database) as PrivacySubjectsStore<unknown>, dependencies.now, dependencies.linkedAnonymizers ?? [], erasersBeforeParty, jobs,
  );

  async function contextFor(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Promise<PrivacyContext> {
    const scope = sessionScope(request, permission);
    const actorId = requireAuthentication(request).id;
    const access = await effectiveAccess(request);
    return {
      scope,
      actorId,
      authorizeParty: (party) => enforcePartyView(actorId, access, party),
      audit: async (event, transaction) => {
        const target = sink();
        if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await recordAuditMaybeInForeignTransaction(target, request, event, transaction);
      },
    };
  }

  /** "Só os seus": decidir vale para o pedido que a própria pessoa registrou; o de outra responde como inexistente. */
  async function requireReachableRequest(request: FastifyRequest, context: PrivacyContext, id: string): Promise<void> {
    const target = { resource: 'privacy_requests', action: 'approve' } as const;
    const access = await effectiveAccess(request);
    if (decideAccess(context.actorId, access, { ...target, record: { ownerId: `${context.actorId}:outra-pessoa` } }).allowed) return;
    const found = await service.get(context.scope, id);
    if (!found || !decideAccess(context.actorId, access, { ...target, record: { ownerId: found.createdBy } }).allowed) throw privacyErrors.requestNotFound();
  }

  /** Por qual processo o pedido espera: só para quem decide os pedidos. */
  async function viewFor(request: FastifyRequest): Promise<<T extends Pick<SubjectRequest, 'legalHold'>>(item: T) => T> {
    return decideAccess(requireAuthentication(request).id, await effectiveAccess(request), { resource: 'privacy_requests', action: 'approve' }).allowed ? (item) => item : withoutHoldDetails;
  }

  app.post('/api/privacy/subject-requests', { schema: openSubjectRequestRouteSchema, preValidation: privacyAccessFirst('create', 'workspace:data:write') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:write');
      const command = openBodySchema.parse(request.body);
      const result = await service.open(context, {
        requesterName: command.requesterName,
        channel: command.channel,
        type: command.type,
        ...(command.partyId ? { partyId: command.partyId } : {}),
        ...(command.details ? { details: command.details } : {}),
        ...(command.idempotencyKey ? { idempotencyKey: command.idempotencyKey } : {}),
      });
      return reply.status(result.replayed ? 200 : 201).send(successResponse((await viewFor(request))(result.request), request.id));
    });

  app.get('/api/privacy/subject-requests', { schema: listSubjectRequestsRouteSchema, preValidation: privacyAccessFirst('view', 'workspace:data:read') },
    async (request: FastifyRequest) => {
      const scope = sessionScope(request, 'workspace:data:read');
      const actorId = requireAuthentication(request).id;
      const { companyId: _companyId, ...query } = listQuerySchema.parse(queryObject(request));
      const access = await effectiveAccess(request);
      // "Só os seus": a concessão não vale para pedido de outra pessoa → lista só os que ela registrou.
      const ownOnly = !decideAccess(actorId, access, { resource: 'privacy_requests', action: 'view', record: { ownerId: `${actorId}:outra-pessoa` } }).allowed;
      const result = await service.list(scope, {
        ...(ownOnly ? { createdBy: actorId } : {}),
        page: query.page,
        pageSize: query.pageSize,
        ...(query.id ? { id: query.id } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.type ? { type: query.type } : {}),
        ...(query.partyId ? { partyId: query.partyId } : {}),
        ...(query.dueWithinDays !== undefined ? { dueWithinDays: query.dueWithinDays } : {}),
        ...(query.erasePending !== undefined ? { erasePending: query.erasePending } : {}),
      });
      return successResponse({ ...result, items: result.items.map(await viewFor(request)) }, request.id);
    });

  for (const [suffix, status, schema, bodySchema] of [
    ['complete', 'concluido', completeSubjectRequestRouteSchema, completeBodySchema],
    ['refuse', 'recusado', refuseSubjectRequestRouteSchema, refuseBodySchema],
  ] as const) {
    app.post(`/api/privacy/subject-requests/:id/${suffix}`, { schema, preValidation: privacyAccessFirst('approve', 'workspace:data:write') },
      async (request: FastifyRequest) => {
        companyQuerySchema.parse(queryObject(request));
        const context = await contextFor(request, 'workspace:data:write');
        const { id } = idParamsSchema.parse(request.params);
        const body = bodySchema.parse(request.body) as { response?: string; reason?: string };
        await requireReachableRequest(request, context, id);
        const closed = await service.close(context, id, status, (body.response ?? body.reason)!);
        return successResponse(closed, request.id);
      });
  }

  app.get('/api/parties/:id/personal-data', { schema: partyPersonalDataRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:read') },
    async (request: FastifyRequest) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:read');
      const { id } = idParamsSchema.parse(request.params);
      return successResponse(await service.exportPersonalData(context, id), request.id);
    });

  app.post('/api/parties/:id/anonymize', { schema: anonymizePartyRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:write') },
    async (request: FastifyRequest) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:write');
      const { id } = idParamsSchema.parse(request.params);
      const body = anonymizeBodySchema.parse(request.body);
      await requireReachableRequest(request, context, body.requestId);
      const result = await service.anonymize(context, id, { requestId: body.requestId, ...(body.confirm !== undefined ? { confirm: body.confirm } : {}) });
      return successResponse(result, request.id);
    });

  app.get('/api/parties/:id/legal-holds', { schema: listLegalHoldsRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:read') },
    async (request: FastifyRequest) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:read');
      const { id } = idParamsSchema.parse(request.params);
      const items = await service.listLegalHolds(context, id);
      return successResponse({ items, unreadablePhones: await doubts?.unreadablePhones(context, id) ?? [] }, request.id);
    });

  app.get('/api/privacy/subject-requests/:id/doubts', { schema: listEraseDoubtsRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:read') },
    async (request: FastifyRequest) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:read');
      const { id } = idParamsSchema.parse(request.params);
      await requireReachableRequest(request, context, id);
      return successResponse({ items: await doubts?.list(context, id) ?? [] }, request.id);
    });

  app.post('/api/privacy/subject-requests/:id/doubts/:doubtId', { schema: decideEraseDoubtRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:write') },
    async (request: FastifyRequest) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:write');
      const { id, doubtId } = doubtParamsSchema.parse(request.params);
      const { decision, phone } = doubtBodySchema.parse(request.body);
      await requireReachableRequest(request, context, id);
      if (!doubts) throw privacyErrors.doubtNotFound();
      return successResponse(await doubts.decide(context, id, doubtId, { decision, ...(phone ? { phone } : {}) }), request.id);
    });

  app.post('/api/parties/:id/legal-holds', { schema: openLegalHoldRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:write') },
    async (request: FastifyRequest, reply: FastifyReply) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:write');
      const { id } = idParamsSchema.parse(request.params);
      const { reason, reference, previousPhones } = legalHoldBodySchema.parse(request.body);
      return reply.status(201).send(successResponse(await service.openLegalHold(context, id, { reason, ...(reference ? { reference } : {}), ...(previousPhones?.length ? { previousPhones } : {}) }), request.id));
    });

  app.post('/api/privacy/legal-holds/:id/release', { schema: releaseLegalHoldRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:write') },
    async (request: FastifyRequest) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:write');
      emptyBodySchema.parse(request.body);
      return successResponse(await service.releaseLegalHold(context, idParamsSchema.parse(request.params).id), request.id);
    });

  app.post('/api/privacy/subject-requests/:id/legal-decision', { schema: legalDecisionRouteSchema, preValidation: privacyAccessFirst('approve', 'workspace:data:write') },
    async (request: FastifyRequest) => {
      companyQuerySchema.parse(queryObject(request));
      const context = await contextFor(request, 'workspace:data:write');
      const { id } = idParamsSchema.parse(request.params);
      await requireReachableRequest(request, context, id);
      return successResponse(await service.decideSuspended(context, id, legalDecisionBodySchema.parse(request.body)), request.id);
    });
}
