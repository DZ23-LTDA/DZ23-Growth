import { z } from 'zod';
import { PAYMENT_METHODS } from '../../../shared/src/sales.js';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { FiscalAccountingRecorder } from '../accounting-events/index.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  FISCAL_ISSUANCE_ERROR_CODES,
  FiscalIssuanceError,
  FiscalIssuanceService,
  fiscalIssuanceErrorStatus,
  manualFiscalOriginReader,
  notConnectedFiscalProviders,
  notReadyFiscalComposer,
  postgresFiscalIssuanceBackend,
  providerRequestVaultFromSecret,
} from '../fiscal/issuance/index.js';
import { fiscalActorNames } from '../fiscal/actor-names.js';
import { FISCAL_ORIGIN_KINDS } from '../fiscal/issuance/fiscal-document.types.js';
import { CANONICAL_FISCAL_STATUSES, FISCAL_ENVIRONMENTS, isDocumentKind } from '../fiscal/providers/index.js';
import { PostgresCalculationRuleSources, calculationView } from '../fiscal/tax-engine/calculation-view.js';
import { PostgresTaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import { fiscalCalculationDraftSchema } from '../fiscal/tax-engine/preview.service.js';
import { shareScreenHandlers } from '../public-api/v1/screen-handlers.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { fiscalIssueQuota } from './public-fiscal-focus.js';
import { documentBody, documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FiscalEventQueue } from '../fiscal/events/event-sends.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { FiscalAccountingPort } from '../accounting-events/index.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalActorNameResolver } from '../fiscal/actor-names.js';
import type { CalculationRuleSources } from '../fiscal/tax-engine/calculation-view.js';
import type { TaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import type {
  FiscalActorContext,
  FiscalDocumentEvent,
  FiscalArchiveAfterTransitionPort,
  FiscalCalculationSink,
  FiscalCancellationEffectsPort,
  FiscalDocumentComposer,
  FiscalDocumentListQuery,
  FiscalDocumentType,
  FiscalIssuanceBackend,
  FiscalIssueQuotaPort,
  FiscalOriginReader,
  FiscalProviderResolver,
  FiscalScope,
  ManualFiscalDraft,
} from '../fiscal/issuance/index.js';

/**
 * F4-D4: API dos documentos fiscais v2 (emissão por origem, estado canônico, idempotência e reconsulta).
 *
 *   POST /api/fiscal/v2/documents              fiscal: criar   emissão manual (prévia + previewHash, idempotencyKey) ou por
 *                                                              origem guardada (`origin: { kind, id }`: prestação de
 *                                                              transporte da M1, declaração de conteúdo da M4, manifesto da M3)
 *   GET  /api/fiscal/v2/documents              fiscal: ver     filtros: período (data do fato), tipo, estado, estabelecimento,
 *                                                              cliente, busca; contadores
 *   GET  /api/fiscal/v2/documents/:id          fiscal: ver     com a linha do tempo (fiscal_document_events), o nome de quem fez
 *                                                              cada evento e o protocolo do cancelamento (F4-SRV-TELAS)
 *   GET  /api/fiscal/v2/documents/:id/calculation fiscal: ver  impostos por item e fonte de cada alíquota (snapshot do cálculo)
 *   POST /api/fiscal/v2/documents/:id/refresh  fiscal: editar  reconsulta no provedor que emitiu; nunca reenvia
 *   POST /api/fiscal/v2/documents/:id/retry    fiscal: criar   tentativa nova depois de rejeição (attempt + 1, referência nova
 *                                                              e substitui_referencia)
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa da sessão → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) —
 * tudo no `preValidation`, antes do corpo — → zod (400) → serviço com a trilha `fiscal.issue.*` na mesma transação →
 * `successResponse`. "Só os seus" (vendedor) filtra pelo dono da operação de origem e falha fechado.
 *
 * Portas que as tarefas seguintes ligam (padrões honestos até lá): compositor (C3/C4/C5: sem ele, 409
 * FISCAL_ENGINE_NOT_READY), roteador de provedores (D5: sem ele, 409 FISCAL_PROVIDER_NOT_CONNECTED), origens de venda,
 * contrato e PDV (H1; a rota manual usa a origem manual). Inventário: fragmento `f4-documentos-fiscais`.
 * Junção: `app.ts` chama `registerFiscalDocumentRoutes(app)` depois de `registerAccessControl`, de `registerAuditTrailRoutes`
 * e da cobrança (`app.billing`, cota de notas).
 */
export type FiscalDocumentPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: FiscalIssuanceBackend<unknown>;
  origins?: FiscalOriginReader;
  composer?: FiscalDocumentComposer;
  calculations?: FiscalCalculationSink;
  providers?: FiscalProviderResolver;
  /** Padrão: a cota de notas do plano (`app.billing`). */
  quota?: FiscalIssueQuotaPort;
  clock?: { now(): Date };
  /** F4-E1 + G1: guarda XML/PDF depois de `autorizada`/`cancelada`, fora da transação. Padrão: nenhum (a rotina guarda). */
  archive?: FiscalArchiveAfterTransitionPort;
  /** F4-E1 / H4: efeitos do cancelamento homologado na mesma transação. Padrão: nenhum (H4 liga). */
  cancellation?: FiscalCancellationEffectsPort;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** F4-SRV-TELAS (C1): leitura do snapshot do cálculo. Padrão: `calculations` quando lê (`get`), senão o Postgres. */
  calculationReader?: Pick<TaxCalculationRepository<unknown>, 'get'>;
  /** F4-SRV-TELAS (C1): fonte de cada regra do snapshot. Padrão: Postgres (catálogo + regras da empresa). */
  ruleSources?: CalculationRuleSources<unknown>;
  /** F4-SRV-TELAS (C2): nome de exibição de quem fez cada evento. Padrão: `app.users` (só o nome, nunca o e-mail). */
  actorNames?: FiscalActorNameResolver;
  /**
   * F4-H3: AccountingEvent da nota autorizada e cancelada na MESMA transação. Padrão: o gravador com o leitor do cálculo
   * acima. A junção (`app.ts`) passa UM gravador para todas as rotas fiscais (o log em memória do app de teste é um só).
   */
  accounting?: FiscalAccountingPort;
  /** F7-FILA-EXTERNA: a fila do que sai. Com o Postgres, o `app.ts` sempre passa. */
  queue?: FiscalEventQueue<unknown>;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: FiscalScope; actorId: string };

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do domínio voltam do serviço como 4xx.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const KEY = z.string().trim().min(16).max(128);
const PREVIEW = z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.');
const idParams = z.object({ id: UUID }).strict();
const manualItem = z.object({
  itemId: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(120),
  quantity: z.string().regex(/^\d{1,9}(\.\d{1,4})?$/u, 'Quantidade em texto decimal de até 4 casas.'),
  unitPriceCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  productId: UUID.nullable(),
}).strict();
const manualDraft = z.object({
  factDate: DATE,
  recipientPartyId: UUID.nullable(),
  referencedDocumentId: UUID.nullable().optional(),
  items: z.array(manualItem).min(1).max(990),
  notes: z.string().max(2000).nullable().optional(),
  // ONB-T18: pagamentos informados (vão ao detPag da NF-e/NFC-e; sem eles a tradução recusa, nada inventado).
  payments: z.array(z.object({ method: z.enum(PAYMENT_METHODS), amountCents: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), dueDate: DATE }).strict())
    .max(60).optional(),
  // F4-C5: dados fiscais para o cálculo (o mesmo `draft` da prévia, POST /api/fiscal/preview); o compositor recalcula e
  // confere o previewHash. Ausente: o compositor recusa (422 FISCAL_CALCULATION_DRAFT_MISSING).
  fiscal: fiscalCalculationDraftSchema.optional(),
}).strict();
const createBody = z.object({
  idempotencyKey: KEY,
  previewHash: PREVIEW,
  type: z.string().min(1).max(30),
  establishmentId: UUID,
  manualOperationId: UUID,
  manual: manualDraft,
}).strict();
/**
 * F4-M1/M4 (junção O4): emissão a partir de uma operação de origem guardada no servidor — prestação de transporte (CT-e,
 * CT-e OS, CT-e Simplificado), declaração de conteúdo (DC-e) e manifesto (M3). Os dados vêm do leitor da origem, nunca
 * do corpo. Tipo sem leitor ligado → 409 FISCAL_ORIGIN_KIND_NOT_AVAILABLE.
 */
const ORIGIN_KINDS = ['prestacao_transporte', 'declaracao_conteudo', 'manifesto'] as const;
const CYCLE_ORIGIN_ID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
  'Use <contrato>:<ciclo> (dois ids no formato UUID).');
const originBody = z.union([
  z.object({
    idempotencyKey: KEY,
    previewHash: PREVIEW,
    type: z.string().min(1).max(30),
    establishmentId: UUID,
    origin: z.object({ kind: z.enum(ORIGIN_KINDS), id: UUID }).strict(),
  }).strict(),
  // F4-M9 (achado no navegador): a NFCom e a NFGas saem do ciclo do contrato (`<contrato>:<ciclo>`), como os plugins da M5/M6
  // documentam; as notas do ciclo para NF-e e NFS-e seguem na rota do contrato (`/api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents`).
  z.object({
    idempotencyKey: KEY,
    previewHash: PREVIEW,
    type: z.enum(['nfcom', 'nfgas']),
    establishmentId: UUID,
    origin: z.object({ kind: z.literal('contrato_ciclo'), id: CYCLE_ORIGIN_ID }).strict(),
  }).strict(),
]);
const CYCLE_ORIGIN_FORMAT = '<id do contrato>:<id do ciclo>';
const CYCLE_ORIGIN_FORMAT_MESSAGE = `A origem do ciclo do contrato é ${CYCLE_ORIGIN_FORMAT} (dois UUIDs separados por dois-pontos).`;

/**
 * FIX-O15 (10): com a origem `contrato_ciclo` e o id fora de `<contrato>:<ciclo>`, o `z.union` acima devolvia só o 400 genérico
 * ("Request validation failed."). O mesmo 400 VALIDATION_ERROR agora diz o formato esperado; o resto do corpo segue no zod.
 */
function assertCycleOriginId(raw: object): void {
  const origin = (raw as { origin?: unknown }).origin;
  if (origin === null || typeof origin !== 'object' || (origin as { kind?: unknown }).kind !== 'contrato_ciclo') return;
  if (CYCLE_ORIGIN_ID.safeParse((origin as { id?: unknown }).id).success) return;
  throw Object.assign(new Error(CYCLE_ORIGIN_FORMAT_MESSAGE), {
    statusCode: 400, code: 'VALIDATION_ERROR', details: { field: 'origin.id', expected: CYCLE_ORIGIN_FORMAT },
  });
}
const retryBody = z.object({ idempotencyKey: KEY, previewHash: PREVIEW, manual: manualDraft.optional() }).strict();
/** Os corpos que as rotas de emitir conferem, para o contrato e para as fichas (function-catalog/entries/fiscal-issue.ts). */
export const createFiscalDocumentBody = z.union([createBody, originBody]);
export { retryBody as retryFiscalDocumentBody };
const refreshBody = z.object({}).strict();
const listQuery = z.object({
  from: DATE.optional(),
  to: DATE.optional(),
  type: z.string().max(30).refine((value) => isDocumentKind(value), 'Modelo de nota inválido.').optional().describe('Um modelo de nota, como nfe, nfce ou nfse.'),
  // F4-SRV-TELAS (A2): vários modelos separados por vírgula (a aba "Serviço (NFS-e)" = nfse,nfse_nacional).
  types: z.string().max(200)
    .transform((value) => [...new Set(value.split(',').map((item) => item.trim()).filter((item) => item !== ''))])
    .refine((list) => list.length > 0 && list.length <= 11 && list.every((item) => isDocumentKind(item)), 'Modelos de nota inválidos (separe por vírgula).')
    .optional().describe('Vários modelos de nota separados por vírgula, como nfse,nfse_nacional.'),
  status: z.enum(CANONICAL_FISCAL_STATUSES).optional(),
  establishmentId: UUID.optional(),
  recipientPartyId: UUID.optional(),
  search: z.string().trim().min(1).max(80).optional(),
  // FIX-CODEX-O6 (D2): só este ambiente na lista e nos contadores.
  environment: z.enum(FISCAL_ENVIRONMENTS).optional(),
  // FIX-O9 (item 11): só as notas da operação de origem; `originId` exige `originKind`.
  originKind: z.enum(FISCAL_ORIGIN_KINDS).optional(),
  originId: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
}).strict().refine((query) => query.originId === undefined || query.originKind !== undefined, { message: 'originId exige originKind.', path: ['originId'] });

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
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

const codesWith = (status: number) => FISCAL_ISSUANCE_ERROR_CODES.filter((code) => fiscalIssuanceErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Nota, origem ou estabelecimento não encontrado nesta empresa');
// Junção O4: a emissão repassa os erros dos compositores do CT-e (M1) e da DC-e (M4).
const E409 = errorEnvelope(409, [...codesWith(409), 'FISCAL_PROVIDER_NOT_CONNECTED', 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', 'FISCAL_CAPABILITY_UNAVAILABLE',
  'FISCAL_TRANSPORT_MODEL_MISMATCH', 'FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED', 'MDFE_RNTRC_NOT_CONFIGURED',
  // FIX-O16: o emissor não pôde ser perguntado agora (RNTRC do transportador; papel da DC-e) — falha fechada, mensagem própria.
  'FISCAL_TRANSPORT_EMITTER_UNAVAILABLE', 'MDFE_EMITTER_UNAVAILABLE', 'DCE_EMITTER_UNAVAILABLE'],
  'Conflito (nota viva da origem, prévia velha, chave reusada, tentativa não permitida, emissor não conectado, cálculo ou credenciamento pendente, '
  + 'emissor que não pôde confirmar agora o RNTRC ou o credenciamento)');
const E422 = errorEnvelope(422, ['FISCAL_PROVIDER_REJECTED', 'DCE_DECLARATION_INVALID'], 'O emissor recusou o pedido antes de transmitir, ou a declaração está fora da regra');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'FISCAL_PROVIDER_UNAVAILABLE'], 'Trilha ou emissor fora do ar; nada foi gravado ou a situação foi mantida');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('A mesma nota de antes (mesma chave) ou situação atualizada'), 201: ok('Nota criada'), 400: E400, 401: E401, 403: E403, 404: E404,
  409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  create: {
    ...documentBody(createFiscalDocumentBody), tags, security, summary: 'Emite nota fiscal (manual ou a partir de uma operação de origem; idempotente, com prévia)',
    description: 'Corpo manual { idempotencyKey (16–128), previewHash (da prévia), type (nfe, nfce, nfse, nfse_nacional, cte, cteos, cte_simplificado, mdfe, '
      + 'dce, nfcom, nfgas), establishmentId, manualOperationId, manual { factDate, recipientPartyId, referencedDocumentId?, items[{ itemId, description, '
      + 'quantity, unitPriceCents, productId }], notes?, payments?[{ method, amountCents, dueDate }] } } ou por origem { idempotencyKey, previewHash, type, establishmentId, origin { kind '
      + '(prestacao_transporte → cte/cteos/cte_simplificado; declaracao_conteudo → dce; manifesto → mdfe; contrato_ciclo → nfcom/nfgas, id <contrato>:<ciclo>), id } } — os dados vêm da origem guardada. '
      + 'Uma nota viva por operação; "autorizada" só com a prova do modelo vinda do emissor. Exige notas fiscais: criar.',
    response: write,
  },
  list: { tags, security, summary: 'Lista as notas fiscais v2', description: 'Filtros: from, to (data do fato), type, types (vários modelos separados por '
    + 'vírgula), status, establishmentId, recipientPartyId, search (referência, número, chave, origem ou nome do cliente — nunca de pessoa anonimizada ou '
    + 'excluída), environment (simulacao, homologacao ou producao: só as notas desse ambiente), originKind e originId (só as notas da operação de '
    + 'origem; originId exige originKind), limit, offset. Cada nota traz reformTaxes '
    + '{ ibsCents, cbsCents } do snapshot do cálculo (null = nenhum item com linha de IBS/CBS). Contadores de UM ambiente só (nunca somam ambientes): '
    + 'environment (o pedido, ou o mais real com nota nos filtros: producao > homologacao > simulacao; null = nenhuma nota), otherEnvironments '
    + '(ambientes com nota que ficaram fora), pendentes, autorizadas, canceladas, rejeitadas, amountsCents (valor por grupo e total, centavos '
    + 'inteiros, mesmos filtros menos o estado) e reformTaxesCents (IBS e CBS das notas de todos os filtros). Exige notas fiscais: ver ("só os '
    + 'seus" pelo dono da operação).', response: read },
  get: { tags, security, params, summary: 'Nota fiscal com a linha do tempo', description: 'Cada evento traz actorName (nome de exibição de quem fez; null '
    + 'para o sistema e para pessoa sem nome — nunca o e-mail). Nota cancelada traz cancellationProtocol (protocolo do evento de cancelamento). '
    + 'Exige notas fiscais: ver.', response: read },
  calculation: { tags, security, params, summary: 'Impostos por item e totais da nota (snapshot do cálculo)', description: 'Lido do snapshot gravado na '
    + 'emissão (nada é recalculado): itens (com a descrição, quando o cálculo a guarda) com as linhas de imposto (base, alíquota em ppm, valor em centavos, destaque/retido), a regra (id@versão) e a '
    + 'fonte de cada alíquota (ato, artigo, URL, SHA-256, quem validou); totais e regras. Exige notas fiscais: ver ("só os seus").', response: read },
  refresh: { tags, security, params, summary: 'Reconsulta a nota no emissor', description: 'Só consulta; nunca reenvia. Exige notas fiscais: editar.', response: write },
  retry: { ...documentBody(retryBody), tags, security, params, summary: 'Nova tentativa depois de rejeição',
    description: 'Corpo { idempotencyKey, previewHash, manual? }. Só da última tentativa rejeitada, denegada ou com erro de envio; referência nova com '
      + 'substitui_referencia. Com erro de envio, o DZ23 antes pergunta ao emissor: se ele não a recebeu, ELA MESMA é reenviada, com a mesma referência e os '
      + 'dados atuais da operação; se ele a tem, nada é enviado (409 FISCAL_DOCUMENT_ALREADY_ISSUED); se ele não responde, 409 FISCAL_LAST_ATTEMPT_UNCONFIRMED. Exige notas fiscais: criar.', response: write },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = (action: Extract<AccessAction, 'view' | 'create' | 'edit'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireAccess(request, { resource: 'fiscal', action });
};

/**
 * "Só os seus" para a ação: true quando TODA concessão da ação em `fiscal` é só dos seus (o dono nunca). Sessão sem
 * empresa: true (falha fechada); outro erro propaga.
 */
async function ownOnlyFor(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'fiscal', action }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes(action));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFiscalDocumentRoutes(app: FastifyInstance, dependencies: FiscalDocumentPluginDependencies = {}): Promise<void> {
  const issuanceBackend = dependencies.backend ?? (postgresFiscalIssuanceBackend(app.database) as FiscalIssuanceBackend<unknown>);
  const sinkWithGet = dependencies.calculations as Partial<Pick<TaxCalculationRepository<unknown>, 'get'>> | undefined;
  const calculationReader: Pick<TaxCalculationRepository<unknown>, 'get'> = dependencies.calculationReader
    ?? (typeof sinkWithGet?.get === 'function' ? (sinkWithGet as Pick<TaxCalculationRepository<unknown>, 'get'>)
      : (new PostgresTaxCalculationRepository() as unknown as Pick<TaxCalculationRepository<unknown>, 'get'>));
  const ruleSources = dependencies.ruleSources ?? (new PostgresCalculationRuleSources() as unknown as CalculationRuleSources<unknown>);
  const actorNames: FiscalActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  const service = new FiscalIssuanceService({
    backend: issuanceBackend,
    origins: dependencies.origins ?? manualFiscalOriginReader(),
    composer: dependencies.composer ?? notReadyFiscalComposer,
    calculations: dependencies.calculations ?? (new PostgresTaxCalculationRepository() as unknown as FiscalCalculationSink),
    providers: dependencies.providers ?? notConnectedFiscalProviders,
    quota: dependencies.quota ?? fiscalIssueQuota(app),
    clock: dependencies.clock ?? { now: () => new Date() },
    logger: { error: (payload, message) => app.log.error(payload, message) },
    ...(dependencies.archive ? { archive: dependencies.archive } : {}),
    ...(dependencies.cancellation ? { cancellation: dependencies.cancellation } : {}),
    // F4-E5: corpo da 1ª transmissão cifrado (só o reenvio com a mesma referência abre).
    requestVault: providerRequestVaultFromSecret(app.config.get('JWT_SECRET')),
    accounting: dependencies.accounting ?? new FiscalAccountingRecorder({ calculations: calculationReader }),
  });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<FiscalActorContext> => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      actorKind: 'pessoa',
      requestId: request.id,
      ownOnly: await ownOnlyFor(request, action),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.post('/api/fiscal/v2/documents', { schema: schemas.create, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const raw = request.body;
    if (raw !== null && typeof raw === 'object' && 'origin' in raw) {
      assertCycleOriginId(raw);
      const fromOrigin = originBody.parse(raw);
      const issued = await service.issue(await contextOf(request, session, 'create'), {
        origin: { kind: fromOrigin.origin.kind, id: fromOrigin.origin.id.toLowerCase() },
        type: fromOrigin.type as FiscalDocumentType,
        establishmentId: fromOrigin.establishmentId,
        previewHash: fromOrigin.previewHash,
        idempotencyKey: fromOrigin.idempotencyKey,
      });
      return reply.status(issued.replayed ? 200 : 201).send(successResponse({ document: issued.document }, request.id));
    }
    const body = createBody.parse(raw);
    const result = await service.issue(await contextOf(request, session, 'create'), {
      origin: { kind: 'manual', id: body.manualOperationId.toLowerCase(), manual: exactDraft(body.manual) },
      type: body.type as FiscalDocumentType,
      establishmentId: body.establishmentId,
      previewHash: body.previewHash,
      idempotencyKey: body.idempotencyKey,
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ document: result.document }, request.id));
  });

  const list = async (request: FastifyRequest) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const filters = Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined)) as FiscalDocumentListQuery;
    return successResponse(await service.list(await contextOf(request, session, 'view'), filters), request.id);
  };
  app.get('/api/fiscal/v2/documents', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, list);

  const get = async (request: FastifyRequest) => {
    const session = sessionOf(request, 'workspace:data:read');
    const document = await service.get(await contextOf(request, session, 'view'), idOf(request));
    const queue = dependencies.queue;
    // O último pedido de cancelamento, na fila: enviando, enviado ou não saiu.
    const sending = queue && await issuanceBackend.transaction(session.scope, async (tx) => (await queue.sending(tx, session.scope, [document.id])).get(document.id) ?? null);
    const nameOf = await fiscalActorNames(actorNames, document.timeline);
    return successResponse({
      document: {
        ...document,
        ...(sending === undefined ? {} : { sending }),
        timeline: document.timeline.map((event) => ({ ...event, actorName: nameOf(event) })),
        cancellationProtocol: cancellationProtocolOf(document.status, document.timeline),
      },
    }, request.id);
  };
  app.get('/api/fiscal/v2/documents/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: accessFirst('view') }, get);
  shareScreenHandlers(app, { fiscalDocuments: { list, get } });

  app.get('/api/fiscal/v2/documents/:id/calculation', { schema: { ...schemas.calculation, ...semFiltros(), ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const ctx = await contextOf(request, session, 'view');
    // A nota primeiro (escopo da empresa e "só os seus"); o snapshot é o dela, nunca um id vindo do pedido.
    const document = await service.get(ctx, idOf(request));
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const calculation = await issuanceBackend.transaction(scope, async (tx) => {
      const snapshot = await calculationReader.get(tx, scope, document.calculationId);
      if (!snapshot) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND', 'O cálculo desta nota não foi encontrado. Abra a nota de novo.');
      return calculationView(tx, scope, snapshot, ruleSources);
    });
    return successResponse({ calculation }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/refresh', { schema: schemas.refresh, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    refreshBody.parse(request.body ?? {});
    return successResponse({ document: await service.refresh(await contextOf(request, session, 'edit'), id) }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/retry', { schema: schemas.retry, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = retryBody.parse(request.body);
    const result = await service.retryAfterRejection(await contextOf(request, session, 'create'), id, {
      previewHash: body.previewHash, idempotencyKey: body.idempotencyKey, ...(body.manual ? { manual: exactDraft(body.manual) } : {}),
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ document: result.document }, request.id));
  });
}

/** F4-SRV-TELAS (C3): protocolo do evento de cancelamento homologado (só com a nota `cancelada`; a prova veio do emissor). */
function cancellationProtocolOf(status: FiscalDocumentEvent['statusAfter'], timeline: readonly FiscalDocumentEvent[]): string | null {
  if (status !== 'cancelada') return null;
  const proof = [...timeline].reverse().find((event) => event.kind === 'cancelamento' && event.statusAfter === 'cancelada' && event.protocol);
  return proof?.protocol ?? null;
}

function exactDraft(draft: z.infer<typeof manualDraft>): ManualFiscalDraft {
  return {
    factDate: draft.factDate,
    recipientPartyId: draft.recipientPartyId,
    referencedDocumentId: draft.referencedDocumentId ?? null,
    items: draft.items.map((item) => ({ ...item })),
    notes: draft.notes ?? null,
    ...(draft.fiscal ? { fiscal: draft.fiscal } : {}),
  };
}
