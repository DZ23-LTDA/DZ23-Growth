import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import {
  BANK_TRANSACTION_STATUSES,
  DrizzleStatementPdfRepository,
  DrizzleStatementsRepository,
  PDF_STATEMENT_LIMITS,
  StatementError,
  StatementImportService,
  StatementPdfService,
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
  StatementPdfRepository,
  StatementScope,
  StatementsRepository,
} from '../banking/statements/index.js';

/**
 * F3-D1: extrato bancário (OFX 1.x/2.x e CSV com mapeamento), importado sem duplicar.
 *   POST /api/finance/bank-accounts/:id/statements   multipart: file, format? (ofx|csv), csvMapping? (JSON)
 *        → 201 { importId, totalLines, newLines, duplicateLines, reused: false, accountMismatch, skippedZeroLines }
 *        → 200 o mesmo com reused: true (o mesmo arquivo já foi importado nesta conta; nada novo)
 *        PDF → 415 STATEMENT_PDF_NOT_SUPPORTED (F3-PDF: o PDF tem rota própria, com conferência — abaixo).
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
// F3-PDF: texto do 415 mantido (o contrato publicado não muda nesta tarefa); a junção 6 pode atualizar para "use POST .../statements/pdf".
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

// ---------------------------------------------------------------------------------------------------------------------
// F3-PDF: extrato em PDF com conferência humana.
// ---------------------------------------------------------------------------------------------------------------------

/**
 * F3-PDF (REQ-F3-012, Plano §18.17): o PDF vira um RASCUNHO que uma pessoa confere antes de entrar no extrato.
 *   POST /api/finance/bank-accounts/:id/statements/pdf                   multipart: file (PDF de texto, até 5 MB e 30 páginas)
 *        → 201 rascunho `extraido` { batchId, layout, totais, differenceCents, lines[] (motivos de dúvida), reused: false }
 *        → 200 o lote vivo do MESMO arquivo nesta conta (aberto ou já importado), reused: true
 *   GET  /api/finance/bank-accounts/:id/statements/pdf                   lotes da conta (sem as linhas), mais novo primeiro
 *   GET  /api/finance/bank-accounts/:id/statements/pdf/:batchId          lote com as linhas (rascunho) ou só os números (fechado)
 *   POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/review   { lines?: [{ id, decision?, postedOn?, amountCents?,
 *        description? }], acceptDifference? } → importa pelo pipeline do extrato (conciliação automática junto)
 *   POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/discard  descarta o rascunho
 * Acesso como o extrato (fragmento `f3-extratos`): `reconciliation.create` para enviar, conferir e descartar (decidido
 * ANTES do corpo) e `reconciliation.view` para ler; conta fora do escopo do perfil → 404 (como inexistente). Auditoria
 * na MESMA transação (falha → 503, nada gravado).
 * Junção: `app.ts` chama `registerBankingStatementPdfRoutes(app, …)` logo depois de `registerBankingStatementsRoutes`,
 * com as MESMAS dependências (o gancho da conciliação); inventário de rotas, política e OpenAPI em
 * evidencias/F03/PDF/juncoes.md.
 */
export type BankingStatementPdfPluginDependencies = BankingStatementsPluginDependencies & {
  /** Sem ele: Postgres (`app.database`). App de teste: `InMemoryStatementPdfRepository` (com o repositório do extrato). */
  pdfRepository?: StatementPdfRepository<unknown>;
};

const pdfBatchParamsSchema = z.object({ id: z.string().max(100), batchId: z.string().max(100) }).strict();
const reviewLineSchema = z.object({
  id: z.string().max(100),
  decision: z.enum(['importar', 'excluir']).optional(),
  postedOn: z.string().regex(DATE).refine(isValidIsoDate, 'Data inválida (AAAA-MM-DD).').optional(),
  amountCents: z.number().int().refine((value) => value !== 0 && Number.isSafeInteger(value), 'Valor em centavos, inteiro e diferente de zero.').optional(),
  description: z.string().trim().min(1).max(500).optional(),
}).strict();
const reviewBodySchema = z.object({
  lines: z.array(reviewLineSchema).max(PDF_STATEMENT_LIMITS.maxLines).optional(),
  acceptDifference: z.boolean().optional(),
}).strict().refine((body) => new Set((body.lines ?? []).map((line) => line.id)).size === (body.lines ?? []).length, 'Cada linha aparece uma vez só.');
const emptyBodySchema = z.object({}).strict();

const E404_PDF = errorEnvelope(404, ['FINANCE_BANK_ACCOUNT_NOT_FOUND', 'STATEMENT_PDF_BATCH_NOT_FOUND'], 'Conta inexistente/fora do escopo, ou lote de PDF que não é desta conta');
const E409_PDF = errorEnvelope(409, ['STATEMENT_BANK_ACCOUNT_INACTIVE', 'STATEMENT_CONCURRENT_IMPORT', 'STATEMENT_PDF_BATCH_CLOSED'], 'Conta desativada, importação ao mesmo tempo ou lote já conferido/descartado');
const E413_PDF = errorEnvelope(413, ['STATEMENT_FILE_TOO_LARGE', 'STATEMENT_PDF_TOO_MANY_PAGES'], 'PDF acima de 5 MB ou de 30 páginas');
const E415_PDF = errorEnvelope(415, ['STATEMENT_PDF_REQUIRED'], 'O arquivo não é PDF');
const E422_PDF_UPLOAD = errorEnvelope(422, ['STATEMENT_FILE_REQUIRED', 'STATEMENT_PDF_NO_TEXT', 'STATEMENT_PDF_ENCRYPTED', 'STATEMENT_PDF_INVALID', 'STATEMENT_PDF_LAYOUT_UNKNOWN',
  'STATEMENT_PDF_TIMEOUT', 'STATEMENT_EMPTY', 'STATEMENT_TOO_MANY_LINES'], 'PDF escaneado (sem texto), com senha, quebrado, de leiaute desconhecido ou sem lançamentos');
const E422_PDF_REVIEW = errorEnvelope(422, ['STATEMENT_PDF_REVIEW_INVALID', 'STATEMENT_PDF_DIFFERENCE_NOT_ACCEPTED', 'STATEMENT_PDF_NOTHING_TO_IMPORT', 'STATEMENT_EMPTY'],
  'Linha duvidosa sem decisão, linha sem data/valor (details.lines), soma que não bate sem acceptDifference (details.differenceCents) ou nada a importar');
const pdfParams = { type: 'object', properties: { id: { type: 'string', description: 'UUID da conta bancária' }, batchId: { type: 'string', description: 'UUID do lote do PDF' } } } as const;

export const uploadStatementPdfRouteSchema = {
  tags, security,
  summary: 'Lê o extrato em PDF da conta num rascunho para conferência (nada entra no extrato ainda)',
  description: 'multipart/form-data: file (PDF de texto até 5 MB e 30 páginas; escaneado, com senha ou de leiaute desconhecido é recusado). '
    + 'Leiautes: valor-cd, credito-debito, agrupado-por-dia. Devolve o rascunho com as linhas, os motivos de dúvida de cada uma, a soma, os saldos do PDF e '
    + 'differenceCents = (saldo final − inicial) − soma. O mesmo PDF na mesma conta devolve o lote que já existe (200 reused: true). O PDF não é guardado (só o hash). '
    + 'Exige reconciliation.create e a conta no escopo do perfil.',
  params,
  response: { 200: ok('Mesmo PDF: o lote que já existe, reused: true'), 201: ok('Rascunho { batchId, status: extraido, layout, totais, differenceCents, lines[] }'), 400: E400, 401: E401, 403: E403,
    404: E404, 409: E409_PDF, 413: E413_PDF, 415: E415_PDF, 422: E422_PDF_UPLOAD, 503: E503 },
} as const;

export const listStatementPdfsRouteSchema = {
  tags, security,
  summary: 'Extratos em PDF da conta (rascunhos e conferidos), sem as linhas',
  description: 'Exige reconciliation.view e a conta no escopo do perfil. ?page (1…) e ?pageSize (1–200, padrão 50).',
  params,
  querystring: { type: 'object', properties: { page: { type: 'string' }, pageSize: { type: 'string' }, companyId: { type: 'string' } } },
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403, 404: E404 },
} as const;

export const getStatementPdfRouteSchema = {
  tags, security,
  summary: 'Extrato em PDF: o rascunho com as linhas (ou só os números, depois de conferido ou descartado)',
  description: 'Exige reconciliation.view e a conta no escopo do perfil. Lote de outra conta ou inexistente → 404.',
  params: pdfParams,
  response: { 200: ok('{ batchId, status, totais, differenceCents, lines[] }'), 400: E400, 401: E401, 403: E403, 404: E404_PDF },
} as const;

export const reviewStatementPdfRouteSchema = {
  tags, security,
  summary: 'Conferir o extrato em PDF: aplica correções e decisões e importa (segue para a conciliação)',
  description: 'JSON: { lines?: [{ id, decision?: importar|excluir, postedOn?, amountCents? (centavos, ≠ 0), description? }], acceptDifference?: boolean }. '
    + 'Linha duvidosa precisa de decisão explícita; linha a importar precisa de data e valor; soma que não bate só com acceptDifference: true. '
    + 'Importa pelo mesmo caminho do OFX (sem duplicar: chave por conta, data, valor, descrição lida e ordem) e chama a conciliação automática. '
    + 'Exige reconciliation.create e a conta no escopo do perfil.',
  params: pdfParams,
  body: { type: 'object', additionalProperties: true },
  response: { 200: ok('{ batchId, status: importado, importId, newLines, duplicateLines, excludedLines, differenceCents, differenceAccepted }'), 400: E400, 401: E401, 403: E403,
    404: E404_PDF, 409: E409_PDF, 422: E422_PDF_REVIEW, 503: E503 },
} as const;

export const discardStatementPdfRouteSchema = {
  tags, security,
  summary: 'Descartar o rascunho do extrato em PDF (nada é importado)',
  description: 'Só lote `extraido`. As linhas lidas são apagadas; o mesmo PDF pode ser enviado de novo. Exige reconciliation.create e a conta no escopo do perfil.',
  params: pdfParams,
  response: { 200: ok('{ batchId, status: descartado }'), 400: E400, 401: E401, 403: E403, 404: E404_PDF, 409: E409_PDF, 503: E503 },
} as const;

function bodyObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.body === 'object' && request.body !== null ? request.body as Record<string, unknown> : {};
}

export async function registerBankingStatementPdfRoutes(app: FastifyInstance, dependencies: BankingStatementPdfPluginDependencies = {}): Promise<void> {
  await app.register(async (scoped) => {
    scoped.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: MULTIPART_BODY_LIMIT }, (_request, body, done) => done(null, body));

    const repository = dependencies.repository ?? (new DrizzleStatementsRepository(scoped.database) as StatementsRepository<unknown>);
    const pdfRepository = dependencies.pdfRepository ?? (new DrizzleStatementPdfRepository(scoped.database) as StatementPdfRepository<unknown>);
    const importer = new StatementImportService<unknown>(repository, dependencies.onNewTransactions ? { onNewTransactions: dependencies.onNewTransactions } : {});
    const service = new StatementPdfService<unknown>({ statements: repository, pdfs: pdfRepository, importer });
    const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);

    const requireVisibleAccount = async (scope: StatementScope, access: EffectiveAccess, bankAccountId: string): Promise<void> => {
      if (!isStatementUuid(bankAccountId) || !accountVisible(access, bankAccountId)) throw accountNotFound();
      const account = await repository.transaction(scope, (tx) => repository.findBankAccount(tx, scope, bankAccountId));
      if (!account) throw accountNotFound();
    };
    const actorFor = (request: FastifyRequest): StatementActor<unknown> => ({
      actorId: requireAuthentication(request).id,
      audit: async (event, tx) => {
        const target = sink();
        if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await recordAuditMaybeInForeignTransaction(target, request, event, repository.databaseTransaction(tx));
      },
    });

    scoped.post('/api/finance/bank-accounts/:id/statements/pdf', {
      schema: uploadStatementPdfRouteSchema,
      bodyLimit: MULTIPART_BODY_LIMIT,
      // Ler um PDF custa CPU: no máximo 10 envios por minuto por sessão/endereço.
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      preParsing: async (request, _reply, payload) => {
        await statementsAccessFirst('create')(request);
        const length = Number(request.headers['content-length'] ?? 0);
        if (Number.isFinite(length) && length > MULTIPART_BODY_LIMIT) throw new StatementError('STATEMENT_FILE_TOO_LARGE');
        return payload;
      },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
      const scope = sessionScope(request, 'workspace:data:write');
      companyQuerySchema.parse(queryObject(request));
      const { id } = accountParamsSchema.parse(request.params);
      const access = await effectiveAccess(request);
      await requireVisibleAccount(scope, access, id);
      const { file } = parseStatementMultipart(request.body, request.headers['content-type']);
      if (!file || file.content.length === 0) throw new StatementError('STATEMENT_FILE_REQUIRED');
      if (file.content.length > PDF_STATEMENT_LIMITS.maxFileBytes) throw new StatementError('STATEMENT_FILE_TOO_LARGE');
      const result = await service.upload(actorFor(request), scope, { bankAccountId: id, content: file.content });
      return reply.status(result.reused ? 200 : 201).send(successResponse(result, request.id));
    });

    scoped.get('/api/finance/bank-accounts/:id/statements/pdf', { schema: listStatementPdfsRouteSchema, preValidation: statementsAccessFirst('view') },
      async (request: FastifyRequest) => {
        const scope = sessionScope(request, 'workspace:data:read');
        const query = importsQuerySchema.parse(queryObject(request));
        const { id } = accountParamsSchema.parse(request.params);
        await requireVisibleAccount(scope, await effectiveAccess(request), id);
        const page = await pdfRepository.transaction(scope, (tx) => service.list(tx, scope, id, { page: query.page, pageSize: query.pageSize }));
        return successResponse({ items: page.items, total: page.total, page: query.page, pageSize: query.pageSize }, request.id);
      });

    scoped.get('/api/finance/bank-accounts/:id/statements/pdf/:batchId', { schema: getStatementPdfRouteSchema, preValidation: statementsAccessFirst('view') },
      async (request: FastifyRequest) => {
        const scope = sessionScope(request, 'workspace:data:read');
        companyQuerySchema.parse(queryObject(request));
        const { id, batchId } = pdfBatchParamsSchema.parse(request.params);
        await requireVisibleAccount(scope, await effectiveAccess(request), id);
        const batch = await pdfRepository.transaction(scope, (tx) => service.get(tx, scope, id, batchId));
        return successResponse(batch, request.id);
      });

    scoped.post('/api/finance/bank-accounts/:id/statements/pdf/:batchId/review', { schema: reviewStatementPdfRouteSchema, preValidation: statementsAccessFirst('create') },
      async (request: FastifyRequest) => {
        const scope = sessionScope(request, 'workspace:data:write');
        companyQuerySchema.parse(queryObject(request));
        const { id, batchId } = pdfBatchParamsSchema.parse(request.params);
        await requireVisibleAccount(scope, await effectiveAccess(request), id);
        const body = reviewBodySchema.parse(bodyObject(request));
        const actor = actorFor(request);
        const result = await pdfRepository.transaction(scope, (tx) => service.review(tx, actor, scope, id, batchId, body));
        return successResponse(result, request.id);
      });

    scoped.post('/api/finance/bank-accounts/:id/statements/pdf/:batchId/discard', { schema: discardStatementPdfRouteSchema, preValidation: statementsAccessFirst('create') },
      async (request: FastifyRequest) => {
        const scope = sessionScope(request, 'workspace:data:write');
        companyQuerySchema.parse(queryObject(request));
        const { id, batchId } = pdfBatchParamsSchema.parse(request.params);
        await requireVisibleAccount(scope, await effectiveAccess(request), id);
        emptyBodySchema.parse(bodyObject(request));
        const actor = actorFor(request);
        const result = await pdfRepository.transaction(scope, (tx) => service.discard(tx, actor, scope, id, batchId));
        return successResponse(result, request.id);
      });
  });
}
