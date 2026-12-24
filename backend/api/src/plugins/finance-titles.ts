import { z } from 'zod';

import { requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import {
  FinanceTitlesError,
  FinanceTitlesService,
  InMemoryFinanceAttachmentStore,
  StorageFinanceAttachmentStore,
  inMemoryFinanceTitlesBackend,
  postgresFinanceTitlesBackend,
} from '../finance/ledger/titles.service.js';
import { shareScreenHandlers } from '../public-api/v1/screen-handlers.js';
import { titleHandlers } from '../routes/finance/titles.handlers.js';
import { idParams, titleSchemas, listQuery, partyTitlesQuery, amountDueQuery, attachmentParams, suggestionQuery } from '../routes/finance/titles.schemas.js';
import { registerRecordHistoryAccess } from '../routes/audit-trail/record-history-access.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { chargesServiceFor } from './payments-charges.js';
import { MAX_ATTACHMENT_BYTES } from '../finance/ledger/ledger.types.js';
import { DrizzleReconciliationRepository, RuleCategorySuggester } from '../banking/reconciliation/index.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { AccessAction } from '../access-control/access.types.js';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FinanceAttachmentStore, FinanceTitlesBackend, InstallmentChargeCanceller, TitlesContext } from '../finance/ledger/titles.service.js';
import type { AuditActorNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';

export { InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend, postgresFinanceTitlesBackend };
export type { FinanceAttachmentStore, FinanceTitlesBackend, InstallmentChargeCanceller };

/**
 * F3-B5: API de títulos (contas a receber e a pagar).
 *
 *   GET    /api/finance/titles                                      ver (receber OU pagar); com direction, ver a direção
 *   POST   /api/finance/documents                                   criar (+ editar com settleNow)
 *   GET    /api/finance/documents/:id                               ver
 *   PATCH  /api/finance/documents/:id                               editar
 *   POST   /api/finance/documents/:id/clone                         criar (só rascunho)
 *   GET    /api/finance/installments/:id/amount-due?payDate         ver
 *   POST   /api/finance/installments/:id/settle                     editar
 *   POST   /api/finance/installments/:id/reschedule                 editar (cancela a cobrança viva)
 *   POST   /api/finance/installments/cancel                         excluir (cancela a cobrança viva)
 *   POST   /api/finance/settlements/:id/reverse                     aprovar
 *   POST   /api/finance/renegotiations                              aprovar (cancela as cobranças vivas)
 *   POST   /api/finance/transfers                                   contas bancárias: criar
 *   POST   /api/finance/transfers/:id/reverse                       contas bancárias: aprovar
 *   GET    /api/finance/transfers?bankAccountId&from&to&status&page&pageSize   contas bancárias: ver (F3-FIX11)
 *   POST   /api/finance/documents/:id/attachments                   editar (multipart, PDF/PNG/JPEG, até 10 MB)
 *   GET    /api/finance/documents/:id/attachments/:attachmentId     ver
 *   DELETE /api/finance/documents/:id/attachments/:attachmentId     editar (só antes de qualquer baixa)
 *   GET    /api/finance/suggestions/category                        ver a direção pedida
 *   GET    /api/finance/parties/:id/titles                          ver
 *
 * Ordem (padrão F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil (a ação em contas a
 * receber OU a pagar; 403 ACCESS_*) — no preValidation, antes do corpo — → zod (400) → serviço numa
 * transação da empresa, com o `FinanceLedgerService` montado POR REQUISIÇÃO e a trilha presa a ela, na
 * mesma transação. Com o título carregado: a ação na direção dele (403) e a visibilidade
 * (title-visibility.ts; fora → 404). Histórico: `GET /api/audit/records/fin_documents/:id` com a mesma regra.
 *
 * Inventário de acesso: fragmento `f3-titulos`. Junção: `app.ts` chama
 * `registerFinanceTitlesRoutes(app, financeTitles)` DEPOIS de `registerPaymentsChargesRoutes` (usa
 * `app.access`, `app.auditTrail`, `app.storage` e o serviço de cobranças do app).
 */
export type FinanceTitlesPluginDependencies = {
  /** Razão + cadastros + pessoas + transação. Padrão: Postgres (`app.database`). App de teste: `inMemoryFinanceTitlesBackend(...)`. */
  backend?: FinanceTitlesBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Cobranças (E1) para cancelar a cobrança viva da parcela. Padrão: o serviço do app (`chargesServiceFor`). `null` = sem cobrança. */
  charges?: InstallmentChargeCanceller | null;
  /** Arquivos dos anexos. Padrão: `app.storage`. */
  attachments?: FinanceAttachmentStore;
  now?: () => Date;
  /** F3-FIX11: nome de exibição de quem fez/desfez a transferência. Padrão: `app.users`; sem ele, null. */
  actorNames?: AuditActorNameResolver;
};

/* F3-FIX11: filtros da lista de transferências (validados depois do acesso). */
const TRANSFER_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const transfersQuery = z.object({
  bankAccountId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id de conta no formato UUID.').optional(),
  from: TRANSFER_DATE.optional(),
  to: TRANSFER_DATE.optional(),
  status: z.enum(['ativa', 'desfeita']).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

const transfersSchema = {
  tags: ['finance'], security: [{ bearerAuth: [] }],
  summary: 'Transferências entre contas (para desfazer), mais nova primeiro',
  description: 'Filtros: bankAccountId (sai de OU entra nesta conta), from/to (AAAA-MM-DD, data da transferência), status (ativa|desfeita), page, pageSize (1–200). '
    + 'Item { id, fromAccountId, toAccountId, amountCents, on, description, status, createdAt, createdBy, byName, reversal: { id, on, reason, at, by, byName } | null }. '
    + 'Só aparece transferência com as DUAS contas no escopo do perfil (partial: true quando o perfil tem escopo); conta pedida fora → 404. Exige contas bancárias: ver.',
  querystring: { type: 'object', properties: { bankAccountId: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, status: { type: 'string' },
    page: { type: 'string' }, pageSize: { type: 'string' } } },
  response: { 200: { description: '{ items, total, page, pageSize, partial }', type: 'object', additionalProperties: true } },
} as const;

type Permission = 'workspace:data:read' | 'workspace:data:write';

/** Anexo de até 10 MB + folga do envelope multipart. */
const ATTACHMENT_BODY_LIMIT = MAX_ATTACHMENT_BYTES + 64 * 1024;

const both = (action: AccessAction): AccessTarget[] => [
  { resource: 'finance_receivables', action },
  { resource: 'finance_payables', action },
];

function sessionOf(request: FastifyRequest, permission: Permission) {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = {
  titles: (action: AccessAction) => async (request: FastifyRequest) => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireAnyAccess(request, both(action));
  },
  /** Lista: com `direction` válida, exige ver aquela direção; sem, qualquer uma das duas. */
  list: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    const direction = (request.query as { direction?: unknown } | undefined)?.direction;
    if (direction === 'receber') await requireAccess(request, { resource: 'finance_receivables', action: 'view' });
    else if (direction === 'pagar') await requireAccess(request, { resource: 'finance_payables', action: 'view' });
    else await requireAnyAccess(request, both('view'));
  },
  bankAccounts: (action: AccessAction) => async (request: FastifyRequest) => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireAccess(request, { resource: 'bank_accounts', action });
  },
};

/** Cobranças do app: o serviço único criado pelas rotas de cobrança (ou nenhum, se o app não tem). */
function defaultCharges(app: FastifyInstance): InstallmentChargeCanceller | null {
  if (!app.hasDecorator('config')) return null;
  return {
    cancelForInstallment: (context, scope, input) => chargesServiceFor(app).cancelForInstallment(context, scope, input),
  };
}

/** Padrão no Postgres. F3-D4: a sugestão de categoria também usa as regras de conciliação (`regra_conciliacao`). */
export function defaultFinanceTitlesBackend(database: DatabaseService): FinanceTitlesBackend<DatabaseTransaction> {
  return postgresFinanceTitlesBackend(database, { rules: new RuleCategorySuggester(new DrizzleReconciliationRepository()) });
}

export async function registerFinanceTitlesRoutes(app: FastifyInstance, dependencies: FinanceTitlesPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (defaultFinanceTitlesBackend(app.database) as FinanceTitlesBackend<unknown>);
  const attachments = dependencies.attachments ?? new StorageFinanceAttachmentStore(app.storage);
  const charges = dependencies.charges === undefined ? defaultCharges(app) : dependencies.charges;
  const service = new FinanceTitlesService<unknown>({ backend, attachments, charges, ...(dependencies.now ? { now: dependencies.now } : {}) });
  const sink = dependencies.audit ?? auditSinkOf(app);

  /** Contexto da requisição: o gravador da trilha fica PRESO a ela (quem, IP, id da requisição). */
  const contextOf = async (request: FastifyRequest, permission: Permission): Promise<TitlesContext> => {
    const session = sessionOf(request, permission);
    const access = await effectiveAccess(request);
    const hook = auditHook(request, sink);
    return {
      scope: session.scope,
      actorId: session.actorId,
      access,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event as Parameters<typeof hook>[0][number]], transaction);
      },
      warn: (message, details) => request.log.warn({ ...details, requestId: request.id }, message),
    };
  };

  const h = titleHandlers({ service, contextOf });
  shareScreenHandlers(app, { receivables: { list: h.list, get: h.getDocument } });
  const s = titleSchemas;
  const r = accessFirst;

  // Histórico do título (`GET /api/audit/records/fin_documents/:id`): o mesmo critério do detalhe.
  registerRecordHistoryAccess(app, 'fin_documents', async (request, recordId) => {
    sessionOf(request, 'workspace:data:read');
    await requireAnyAccess(request, both('view'));
    const id = idParams.parse({ id: recordId }).id;
    const context = await contextOf(request, 'workspace:data:read');
    const documentId = await service.assertDocumentVisible(context, id);
    return { tenantId: context.scope.tenantId, companyId: context.scope.companyId, resource: 'fin_documents', id: documentId };
  });

  app.get('/api/finance/titles', { schema: { ...s.list, ...documentQuery(listQuery) }, preValidation: r.list() }, h.list);
  app.get('/api/finance/parties/:id/titles', { schema: { ...s.partyTitles, ...documentQuery(partyTitlesQuery), ...documentParams(idParams) }, preValidation: r.titles('view') }, h.partyTitles);

  app.post('/api/finance/documents', { schema: s.createDocument, preValidation: r.titles('create') }, h.createDocument);
  app.get('/api/finance/documents/:id', { schema: { ...s.getDocument, ...documentParams(idParams) }, preValidation: r.titles('view') }, h.getDocument);
  app.patch('/api/finance/documents/:id', { schema: s.updateDocument, preValidation: r.titles('edit') }, h.updateDocument);
  app.post('/api/finance/documents/:id/clone', { schema: s.cloneDocument, preValidation: r.titles('create') }, h.cloneDocument);

  app.get('/api/finance/installments/:id/amount-due', { schema: { ...s.amountDue, ...documentQuery(amountDueQuery), ...documentParams(idParams) }, preValidation: r.titles('view') }, h.amountDue);
  app.post('/api/finance/installments/:id/settle', { schema: s.settle, preValidation: r.titles('edit') }, h.settle);
  app.post('/api/finance/installments/:id/reschedule', { schema: s.reschedule, preValidation: r.titles('edit') }, h.reschedule);
  app.post('/api/finance/installments/cancel', { schema: s.cancelInstallments, preValidation: r.titles('delete') }, h.cancelInstallments);
  app.post('/api/finance/settlements/:id/reverse', { schema: s.reverseSettlement, preValidation: r.titles('approve') }, h.reverseSettlement);
  app.post('/api/finance/renegotiations', { schema: s.renegotiate, preValidation: r.titles('approve') }, h.renegotiate);

  app.post('/api/finance/transfers', { schema: s.transfer, preValidation: r.bankAccounts('create') }, h.transfer);
  app.post('/api/finance/transfers/:id/reverse', { schema: s.reverseTransfer, preValidation: r.bankAccounts('approve') }, h.reverseTransfer);

  // F3-FIX11: lista para "Desfazer transferência" (tela de Bancos). Nomes: só o de exibição.
  const actorNames: AuditActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  app.get('/api/finance/transfers', { schema: { ...transfersSchema, ...documentQuery(transfersQuery) }, preValidation: r.bankAccounts('view') }, async (request) => {
    const context = await contextOf(request, 'workspace:data:read');
    const query = transfersQuery.parse(request.query ?? {});
    const { page, pageSize, ...rest } = query;
    const filter = { page, pageSize, ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) };
    const list = await service.listTransfers(context, filter);
    const ids = list.items.flatMap((item) => [item.createdBy, ...(item.reversal ? [item.reversal.createdBy] : [])]);
    const names = ids.length > 0 ? await actorNames(ids) : new Map<string, string | null>();
    const nameOf = (id: string) => {
      const name = names.get(id) ?? null;
      return name && !name.includes('@') ? name : null;
    };
    return successResponse({
      items: list.items.map((item) => ({
        id: item.id, fromAccountId: item.fromAccountId, toAccountId: item.toAccountId, amountCents: item.amountCents, on: item.transferDate, description: item.description,
        status: item.reversal ? 'desfeita' : 'ativa', createdAt: item.createdAt, createdBy: item.createdBy, byName: nameOf(item.createdBy),
        reversal: item.reversal ? { id: item.reversal.id, on: item.reversal.transferDate, reason: item.reversal.reason, at: item.reversal.createdAt,
          by: item.reversal.createdBy, byName: nameOf(item.reversal.createdBy) } : null,
      })),
      total: list.total, page: list.page, pageSize: list.pageSize, partial: list.partial,
    }, request.id);
  });

  app.get('/api/finance/documents/:id/attachments/:attachmentId', { schema: { ...s.getAttachment, ...documentParams(attachmentParams) }, preValidation: r.titles('view') }, h.getAttachment);
  app.delete('/api/finance/documents/:id/attachments/:attachmentId', { schema: s.deleteAttachment, preValidation: r.titles('edit') }, h.deleteAttachment);
  app.get('/api/finance/suggestions/category', { schema: { ...s.suggestCategory, ...documentQuery(suggestionQuery) }, preValidation: r.titles('view') }, h.suggestCategory);

  // Envio do anexo: corpo multipart cru (com teto) só neste contexto filho (não muda as outras rotas).
  await app.register(async (scoped) => {
    scoped.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: ATTACHMENT_BODY_LIMIT }, (_request, body, done) => done(null, body));
    scoped.post('/api/finance/documents/:id/attachments', {
      schema: s.addAttachment,
      bodyLimit: ATTACHMENT_BODY_LIMIT,
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      // Perfil ANTES de ler o corpo (até 10 MB); arquivo grande demais pelo Content-Length nem é lido.
      preParsing: async (request, _reply, payload) => {
        await r.titles('edit')(request);
        const length = Number(request.headers['content-length'] ?? 0);
        if (Number.isFinite(length) && length > ATTACHMENT_BODY_LIMIT) throw new FinanceTitlesError('FINANCE_ATTACHMENT_TOO_LARGE');
        return payload;
      },
    }, h.addAttachment);
  });
}

async function effectiveAccess(request: FastifyRequest) {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}
