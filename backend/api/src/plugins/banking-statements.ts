import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import {
  BANK_TRANSACTION_STATUSES,
  DrizzleStatementsRepository,
  StatementError,
  StatementImportService,
  STATEMENT_LIMITS,
  isPdfContent,
  isStatementUuid,
  parseStatementMultipart,
} from '../banking/statements/index.js';
import { successResponse } from '../core/responses.js';
import { isValidIsoDate } from '../../../shared/src/recurrence.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/index.js';
import type {
  BankTransactionRecord,
  StatementActor,
  StatementHooks,
  StatementMultipartFile,
  StatementScope,
  StatementsRepository,
} from '../banking/statements/index.js';

/**
 * F3-D1: extrato bancário (OFX 1.x/2.x e CSV com mapeamento), importado sem duplicar.
 *   POST /api/finance/bank-accounts/:id/statements   multipart: file, format? (ofx|csv), csvMapping? (JSON)
 *        → 201 { importId, totalLines, newLines, duplicateLines, reused: false, accountMismatch, skippedZeroLines }
 *        → 200 o mesmo com reused: true (o mesmo arquivo já foi importado nesta conta; nada novo)
 *        PDF → 415 STATEMENT_PDF_NOT_SUPPORTED (a leitura de PDF chega na F7).
 *   GET  /api/finance/bank-accounts/:id/statements   importações da conta (mais nova primeiro)
 *   GET  /api/finance/bank-transactions              ?bankAccountId&status&from&to&q&page&pageSize
 * Acesso (fragmento `f3-extratos`): `reconciliation.create` (importar) e `reconciliation.view` (ler),
 * decididos ANTES do corpo (`preParsing` no envio, `preValidation` nas leituras). Depois, ESCOPO DE
 * CONTA do perfil: conta fora do escopo responde 404 (como inexistente) e não aparece na lista de
 * lançamentos (falha fechada). A importação, as linhas e a auditoria `bank.statement_imported` vão na
 * MESMA transação; auditoria que falha → 503 e nada gravado.
 * Junção: `app.ts` chama `registerBankingStatementsRoutes(app)` depois do banco, do controle de acesso
 * e da trilha. O leitor de multipart vale só num contexto filho (não muda as outras rotas da API).
 */
export type BankingStatementsPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, Drizzle, RLS por empresa). App de teste: `InMemoryStatementsRepository`. */
  repository?: StatementsRepository<unknown>;
  /** Sem ela: a trilha da app. Sem nenhuma, importar responde 503 (falha fechada). */
  audit?: AuditSink;
  /** Gancho depois de inserir linhas novas (a D4 liga a conciliação automática). */
  onNewTransactions?: StatementHooks<unknown>['onNewTransactions'];
};

/** Arquivo de até 5 MB + folga do envelope multipart. */
const MULTIPART_BODY_LIMIT = STATEMENT_LIMITS.maxFileBytes + 64 * 1024;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

const companyQuerySchema = z.object({ companyId: z.string().trim().min(1).max(200).optional() }).strict();
const accountParamsSchema = z.object({ id: z.string().max(100) }).strict();
const pageSchema = {
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
};
const importsQuerySchema = z.object({ companyId: z.string().trim().min(1).max(200).optional(), ...pageSchema }).strict();
const transactionsQuerySchema = z.object({
  companyId: z.string().trim().min(1).max(200).optional(),
  bankAccountId: z.string().max(100).optional(),
  status: z.enum(BANK_TRANSACTION_STATUSES).optional(),
  from: z.string().regex(DATE).refine(isValidIsoDate, 'Data inválida (AAAA-MM-DD).').optional(),
  to: z.string().regex(DATE).refine(isValidIsoDate, 'Data inválida (AAAA-MM-DD).').optional(),
  q: z.string().trim().max(200).optional(),
  ...pageSchema,
}).strict();
const csvMappingSchema = z.object({
  dateColumn: z.string().trim().min(1).max(100),
  dateFormat: z.enum(['DD/MM/AAAA', 'AAAA-MM-DD']),
  descriptionColumn: z.string().trim().min(1).max(100),
  amountColumn: z.string().trim().min(1).max(100).optional(),
  debitColumn: z.string().trim().min(1).max(100).optional(),
  creditColumn: z.string().trim().min(1).max(100).optional(),
  decimal: z.enum([',', '.']),
  documentColumn: z.string().trim().min(1).max(100).optional(),
}).strict();
const uploadFieldsSchema = z.object({
  format: z.enum(['ofx', 'csv', 'pdf']).optional(),
  csvMapping: z.string().max(4096).transform((value, context) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({ code: 'custom', message: 'csvMapping precisa ser um JSON com as colunas (dateColumn, dateFormat, descriptionColumn, …).' });
      return z.NEVER;
    }
  }).pipe(csvMappingSchema).optional(),
}).strict();

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): StatementScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

/** Sessão, empresa, RBAC e `reconciliation.<ação>` antes de qualquer leitura do corpo. */
function statementsAccessFirst(action: Extract<AccessAction, 'view' | 'create'>) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<EffectiveAccess> => {
    sessionScope(request, permission);
    return requireAccess(request, { resource: 'reconciliation', action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Contas que o perfil vê: dono e escopo `all` → todas; lista → só ela; malformado → nenhuma. */
function visibleAccounts(access: EffectiveAccess): 'all' | string[] {
  if (access.isOwner === true) return 'all';
  const ids = access.scopes?.bankAccountIds;
  if (ids === 'all') return 'all';
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

function accountVisible(access: EffectiveAccess, bankAccountId: string): boolean {
  const visible = visibleAccounts(access);
  return visible === 'all' || visible.includes(bankAccountId);
}

const accountNotFound = () => new StatementError('FINANCE_BANK_ACCOUNT_NOT_FOUND');

/** Formato pelo campo, pela extensão ou pelo conteúdo; PDF (nome, tipo ou conteúdo) → 415. */
function resolveFormat(requested: 'ofx' | 'csv' | 'pdf' | undefined, file: StatementMultipartFile): 'ofx' | 'csv' {
  const name = file.fileName.toLowerCase();
  if (requested === 'pdf' || name.endsWith('.pdf') || file.contentType === 'application/pdf' || isPdfContent(file.content)) {
    throw new StatementError('STATEMENT_PDF_NOT_SUPPORTED');
  }
  if (requested) return requested;
  if (name.endsWith('.ofx') || name.endsWith('.qfx')) return 'ofx';
  if (name.endsWith('.csv')) return 'csv';
  const head = file.content.subarray(0, 4096).toString('latin1');
  if (/OFXHEADER|<OFX>/iu.test(head)) return 'ofx';
  throw new StatementError('STATEMENT_FORMAT_UNKNOWN');
}

function transactionView(record: BankTransactionRecord) {
  const { dedupeKey: _dedupeKey, ...view } = record;
  return view;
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
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'STATEMENT_MULTIPART_REQUIRED'], 'Pedido inválido (filtros, csvMapping que não é JSON) ou corpo que não é multipart');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não tem reconciliation (create para importar, view para ler)');
const E404 = errorEnvelope(404, ['FINANCE_BANK_ACCOUNT_NOT_FOUND'], 'Conta inexistente, de outra empresa ou fora do escopo de contas do perfil');
const E409 = errorEnvelope(409, ['STATEMENT_BANK_ACCOUNT_INACTIVE', 'STATEMENT_CONCURRENT_IMPORT'], 'Conta desativada, ou outra importação da conta ao mesmo tempo');
const E413 = errorEnvelope(413, ['STATEMENT_FILE_TOO_LARGE'], 'Arquivo acima de 5 MB');
const E415 = errorEnvelope(415, ['STATEMENT_PDF_NOT_SUPPORTED', 'STATEMENT_FORMAT_UNKNOWN'], 'Extrato em PDF (chega na F7) ou formato que não é OFX nem CSV');
const E422 = errorEnvelope(422, ['STATEMENT_FILE_REQUIRED', 'STATEMENT_CSV_MAPPING_REQUIRED', 'CSV_MAPPING_INVALID', 'CSV_INVALID', 'OFX_INVALID', 'STATEMENT_EMPTY', 'STATEMENT_TOO_MANY_LINES'], 'Arquivo que não deu para ler (details.line traz a linha), sem mapeamento ou sem lançamentos');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi importado');

// Sem `format: uuid`: id fora do formato responde 404 (como o inexistente), não 400 antes do perfil.
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID da conta bancária' } } } as const;
const security = [{ bearerAuth: [] }];
const tags = ['finance'];

export const importStatementRouteSchema = {
  tags, security,
  summary: 'Importa o extrato da conta (OFX 1.x/2.x ou CSV com mapeamento), sem duplicar',
  description: 'multipart/form-data: file (até 5 MB), format? (ofx|csv; sem ele, pela extensão ou pelo conteúdo), csvMapping? (JSON: dateColumn, dateFormat DD/MM/AAAA|AAAA-MM-DD, '
    + 'descriptionColumn, amountColumn OU debitColumn/creditColumn, decimal "," ou ".", documentColumn?). O mesmo arquivo na mesma conta devolve 200 reused: true (nada novo). '
    + 'Lançamento já importado (FITID+valor, ou data+valor+descrição+ordem) não entra de novo. Conta do arquivo diferente da escolhida: accountMismatch: true (aviso). '
    + 'PDF: 415 STATEMENT_PDF_NOT_SUPPORTED. Exige reconciliation.create e a conta no escopo do perfil.',
  params,
  response: { 200: ok('Mesmo arquivo já importado: { importId, reused: true, newLines: 0, ... }'), 201: ok('{ importId, totalLines, newLines, duplicateLines, reused: false, accountMismatch, skippedZeroLines }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 413: E413, 415: E415, 422: E422, 503: E503 },
} as const;

export const listStatementImportsRouteSchema = {
  tags, security,
  summary: 'Importações de extrato da conta (mais nova primeiro)',
  description: 'Exige reconciliation.view e a conta no escopo do perfil. ?page (1…) e ?pageSize (1–200, padrão 50).',
  params,
  querystring: { type: 'object', properties: { page: { type: 'string' }, pageSize: { type: 'string' }, companyId: { type: 'string' } } },
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403, 404: E404 },
} as const;

export const listBankTransactionsRouteSchema = {
  tags, security,
  summary: 'Lançamentos do extrato (só das contas do escopo do perfil)',
  description: 'Filtros: bankAccountId (conta fora do escopo → 404), status (pendente|conciliada|ignorada), from/to (AAAA-MM-DD, data do lançamento), '
    + 'q (cada palavra na descrição ou contraparte, sem acento), page, pageSize (1–200). Mais novo primeiro. Exige reconciliation.view.',
  querystring: {
    type: 'object',
    properties: {
      bankAccountId: { type: 'string' }, status: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      q: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' }, companyId: { type: 'string' },
    },
  },
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403, 404: E404 },
} as const;

export async function registerBankingStatementsRoutes(app: FastifyInstance, dependencies: BankingStatementsPluginDependencies = {}): Promise<void> {
  await app.register(async (scoped) => {
    // Corpo multipart cru (com teto) só neste contexto; o leitor é o `parseStatementMultipart` do tratador.
    scoped.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: MULTIPART_BODY_LIMIT }, (_request, body, done) => done(null, body));

    const repository = dependencies.repository ?? (new DrizzleStatementsRepository(scoped.database) as StatementsRepository<unknown>);
    const service = new StatementImportService<unknown>(repository, dependencies.onNewTransactions ? { onNewTransactions: dependencies.onNewTransactions } : {});
    const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);

    /** A conta existe na empresa e está no escopo do perfil; senão 404 (mesma resposta das duas). */
    const requireVisibleAccount = async (scope: StatementScope, access: EffectiveAccess, bankAccountId: string): Promise<void> => {
      if (!isStatementUuid(bankAccountId) || !accountVisible(access, bankAccountId)) throw accountNotFound();
      const account = await repository.transaction(scope, (tx) => repository.findBankAccount(tx, scope, bankAccountId));
      if (!account) throw accountNotFound();
    };

    scoped.post('/api/finance/bank-accounts/:id/statements', {
      schema: importStatementRouteSchema,
      bodyLimit: MULTIPART_BODY_LIMIT,
      // Ler e conferir 5 MB custa CPU: no máximo 10 envios por minuto por sessão/endereço.
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      // Perfil ANTES de ler o corpo; depois, arquivo grande demais pelo Content-Length nem é lido.
      preParsing: async (request, _reply, payload) => {
        await statementsAccessFirst('create')(request);
        const length = Number(request.headers['content-length'] ?? 0);
        if (Number.isFinite(length) && length > MULTIPART_BODY_LIMIT) throw new StatementError('STATEMENT_FILE_TOO_LARGE');
        return payload;
      },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
      const scope = sessionScope(request, 'workspace:data:write');
      const actorId = requireAuthentication(request).id;
      companyQuerySchema.parse(queryObject(request));
      const { id } = accountParamsSchema.parse(request.params);
      const access = await effectiveAccess(request);
      await requireVisibleAccount(scope, access, id);
      const { fields, file } = parseStatementMultipart(request.body, request.headers['content-type']);
      const { format, csvMapping } = uploadFieldsSchema.parse({ ...fields });
      if (!file || file.content.length === 0) throw new StatementError('STATEMENT_FILE_REQUIRED');
      if (file.content.length > STATEMENT_LIMITS.maxFileBytes) throw new StatementError('STATEMENT_FILE_TOO_LARGE');
      const resolved = resolveFormat(format, file);
      if (resolved === 'csv' && !csvMapping) throw new StatementError('STATEMENT_CSV_MAPPING_REQUIRED');
      const actor: StatementActor<unknown> = {
        actorId,
        audit: async (event, tx) => {
          const target = sink();
          if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
          await recordAuditMaybeInForeignTransaction(target, request, event, repository.databaseTransaction(tx));
        },
      };
      const result = await repository.transaction(scope, (tx) => service.importFile(tx, actor, scope, {
        bankAccountId: id,
        fileName: file.fileName,
        content: file.content,
        format: resolved,
        ...(csvMapping ? { csvMapping } : {}),
      }));
      return reply.status(result.reused ? 200 : 201).send(successResponse(result, request.id));
    });

    scoped.get('/api/finance/bank-accounts/:id/statements', { schema: listStatementImportsRouteSchema, preValidation: statementsAccessFirst('view') },
      async (request: FastifyRequest) => {
        const scope = sessionScope(request, 'workspace:data:read');
        const query = importsQuerySchema.parse(queryObject(request));
        const { id } = accountParamsSchema.parse(request.params);
        const access = await effectiveAccess(request);
        await requireVisibleAccount(scope, access, id);
        const page = await repository.transaction(scope, (tx) => repository.listImports(tx, scope, id, { page: query.page, pageSize: query.pageSize }));
        return successResponse({ items: page.items, total: page.total, page: query.page, pageSize: query.pageSize }, request.id);
      });

    scoped.get('/api/finance/bank-transactions', { schema: listBankTransactionsRouteSchema, preValidation: statementsAccessFirst('view') },
      async (request: FastifyRequest) => {
        const scope = sessionScope(request, 'workspace:data:read');
        const query = transactionsQuerySchema.parse(queryObject(request));
        const access = await effectiveAccess(request);
        let bankAccountIds: 'all' | string[] = visibleAccounts(access);
        if (query.bankAccountId !== undefined) {
          await requireVisibleAccount(scope, access, query.bankAccountId);
          bankAccountIds = [query.bankAccountId];
        }
        const page = await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, {
          bankAccountIds,
          status: query.status,
          from: query.from,
          to: query.to,
          q: query.q,
          page: query.page,
          pageSize: query.pageSize,
        }));
        return successResponse({ items: page.items.map(transactionView), total: page.total, page: query.page, pageSize: query.pageSize }, request.id);
      });
  });
}
