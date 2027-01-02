import { z } from 'zod';

import { AccessDeniedError, accessDeniedMessage, requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { DreService, postgresDreBackend } from '../finance/dre/dre.service.js';
import { DRE_BASES, DRE_GROUPS, DRE_LINE_KEY_PATTERN, MAX_DRE_CATEGORIES_PER_LINE, MAX_DRE_FORMULA_TERMS, MAX_DRE_LAYOUT_NAME, MAX_DRE_LINE_LABEL, MAX_DRE_LINES } from '../finance/dre/dre.types.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionTarget } from '../access-control/require-access.js';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DreBackend, DreContext } from '../finance/dre/dre.service.js';
import type { DreLineDraft, DreVisibility, FinanceScope } from '../finance/dre/dre.types.js';

/**
 * F3-B7: API do DRE (competência e caixa) e dos modelos do DRE gerencial.
 *
 *   GET          /api/finance/dre?from=AAAA-MM&to=AAAA-MM&basis&layoutId&costCenterIds
 *                relatórios: ver E contas a receber: ver E contas a pagar: ver (sem "só os seus")
 *   GET          /api/finance/dre-layouts(/:id)        relatórios: ver OU configurações do financeiro: ver
 *   POST         /api/finance/dre-layouts               configurações do financeiro: editar (idempotente)
 *   PATCH|DELETE /api/finance/dre-layouts/:id           idem (o padrão não é apagado nem desmarcado → 409)
 *   POST         /api/finance/dre-layouts/:id/duplicate idem (idempotente)
 *
 * Ordem (padrão de rota da F2/F3): sessão (401) → empresa ativa da sessão → RBAC
 * `workspace:data:read|write` → perfil (403 ACCESS_*) — tudo no `preValidation`, antes de ler o corpo —
 * → zod (400) → serviço numa transação da empresa com a trilha na mesma transação → `successResponse`.
 * O DRE soma a empresa inteira: quem só vê os próprios títulos ("só os seus") recebe 403 ACCESS_OWN_ONLY;
 * perfil restrito a centros de custo (e, no caixa, a contas) soma só o visível e recebe `partial: true`;
 * filtrar por centro fora do escopo → 403 ACCESS_SCOPE_DENIED. Até 24 meses por consulta.
 *
 * Inventário de acesso: fragmento `f3-dre`. Junção: `app.ts` chama `registerFinanceDreRoutes(app, financeDre)`
 * depois de `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type FinanceDrePluginDependencies = {
  /** Repositório + transação. Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryDreBackend(...)`. */
  backend?: DreBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
};

type Session = { scope: FinanceScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

const REPORT_TARGETS: readonly ActionTarget[] = [
  { resource: 'reports', action: 'view' },
  { resource: 'finance_receivables', action: 'view' },
  { resource: 'finance_payables', action: 'view' },
];
const LAYOUT_READERS: readonly ActionTarget[] = [
  { resource: 'reports', action: 'view' },
  { resource: 'finance_setup', action: 'view' },
];

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u, 'Use o mês no formato AAAA-MM.');
const idempotencyKey = z.string().trim().min(8).max(200);

const idParams = z.object({ id: UUID }).strict();
const reportQuery = z.object({
  from: MONTH,
  to: MONTH,
  basis: z.enum(DRE_BASES).default('competencia'),
  layoutId: UUID.optional(),
  costCenterIds: z.string().max(50 * 37).transform((value) => value.split(',').map((id) => id.trim()).filter(Boolean))
    .pipe(z.array(UUID).min(1).max(50)).optional(),
}).strict();

const lineBase = {
  key: z.string().regex(DRE_LINE_KEY_PATTERN, 'Use de 1 a 40 letras minúsculas, números ou _ na chave da linha.'),
  label: z.string().trim().min(1).max(MAX_DRE_LINE_LABEL),
  showPercent: z.boolean().optional(),
};
const absent = z.null().optional();
const lineSchema = z.discriminatedUnion('kind', [
  z.object({ ...lineBase, kind: z.literal('grupos'), dreGroups: z.array(z.enum(DRE_GROUPS)).min(1).max(DRE_GROUPS.length), categoryIds: absent, formula: absent }).strict(),
  z.object({ ...lineBase, kind: z.literal('categorias'), categoryIds: z.array(UUID).min(1).max(MAX_DRE_CATEGORIES_PER_LINE), dreGroups: absent, formula: absent }).strict(),
  z.object({
    ...lineBase,
    kind: z.literal('formula'),
    formula: z.object({
      op: z.literal('soma'),
      terms: z.array(z.object({ key: z.string().regex(DRE_LINE_KEY_PATTERN), sign: z.union([z.literal(1), z.literal(-1)]) }).strict()).min(1).max(MAX_DRE_FORMULA_TERMS),
    }).strict(),
    dreGroups: absent,
    categoryIds: absent,
  }).strict(),
  z.object({ ...lineBase, kind: z.literal('titulo'), dreGroups: absent, categoryIds: absent, formula: absent }).strict(),
]);
const linesSchema = z.array(lineSchema).max(MAX_DRE_LINES);
const NAME = z.string().trim().min(1).max(MAX_DRE_LAYOUT_NAME);

const createBody = z.object({ idempotencyKey, name: NAME, lines: linesSchema }).strict();
const updateBody = z.object({ name: NAME.optional(), isDefault: z.boolean().optional(), lines: linesSchema.optional() }).strict();
const duplicateBody = z.object({ idempotencyKey, name: NAME.optional() }).strict();

type LineInput = z.infer<typeof lineSchema>;

function toDraft(line: LineInput): DreLineDraft {
  return {
    key: line.key,
    label: line.label,
    kind: line.kind,
    dreGroups: line.kind === 'grupos' ? [...line.dreGroups] : null,
    categoryIds: line.kind === 'categorias' ? line.categoryIds.map((id) => id.toLowerCase()) : null,
    formula: line.kind === 'formula' ? { op: 'soma', terms: line.formula.terms.map((term) => ({ key: term.key, sign: term.sign })) } : null,
    showPercent: line.showPercent ?? false,
  };
}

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
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'DRE_LAYOUT_PATCH_EMPTY'], 'Pedido inválido (campo fora do formato, campo desconhecido ou nada para alterar)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação');
const E404 = errorEnvelope(404, ['DRE_LAYOUT_NOT_FOUND'], 'Modelo de DRE não encontrado nesta empresa');
const E409 = errorEnvelope(409, ['DRE_LAYOUT_DEFAULT_LOCKED', 'DRE_LAYOUT_DEFAULT_REQUIRED', 'DRE_LAYOUT_NAME_DUPLICATE'], 'Conflito com o que já está gravado');
const E422 = errorEnvelope(422, ['DRE_RANGE_INVALID', 'DRE_RANGE_TOO_LARGE', 'DRE_LAYOUT_INVALID', 'DRE_LAYOUT_CATEGORY_UNKNOWN'], 'Período fora da regra ou modelo inválido (details.errors aponta as linhas)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const security = [{ bearerAuth: [] }];
const tags = ['Finance'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const write = { 200: ok('Modelo gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Modelo criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const LAYOUT_NOTE = 'Linha: { key ([a-z0-9_]{1,40}), label, kind: grupos (dreGroups) | categorias (categoryIds, ids exatos) | formula ({ op: "soma", terms: [{ key, sign: 1|-1 }] }) | titulo, showPercent? }. Valores com o sinal do razão (despesa negativa): fórmula soma termos com sinal. Fórmula circular, chave repetida, chave inexistente e categoria em duas linhas → 422 DRE_LAYOUT_INVALID (details.errors). Exige configurações do financeiro: editar.';

const schemas = {
  report: {
    tags, security, summary: 'DRE por competência ou por caixa',
    description: 'Query: from e to (AAAA-MM, até 24 meses), basis (competencia | caixa; padrão competencia), layoutId (padrão: o modelo padrão da empresa), costCenterIds (ids separados por vírgula). Lê o razão; por competência, na empresa inteira, as deduções levam também o ICMS, o PIS e a Cofins das notas de venda, menos o crédito das compras, que ainda não estão lançados (saleTaxes diz quanto, e de onde saiu: notesCents, purchaseCreditCents e postedCents; included: false quando há filtro por centro de custo). Linhas com os meses do período e o total; "Não classificado" com o que não cai em nenhuma linha; ledgerCheck.differenceCents = resultado do razão − resultado do relatório (0 quando o modelo fecha). Exige relatórios: ver e as duas direções de título, sem "só os seus"; perfil restrito soma só o visível (partial: true). Mês que já estava fechado quando o modelo mudou continua com as linhas de antes; closedLayoutMonths lista esses meses.',
    response: { 200: ok('DRE'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422 },
  },
  listLayouts: { tags, security, summary: 'Lista os modelos de DRE (com as linhas)', description: 'O padrão primeiro. Exige relatórios: ver OU configurações do financeiro: ver.', response: { 200: ok('Modelos'), 401: E401, 403: E403 } },
  getLayout: { tags, security, params, summary: 'Modelo de DRE', description: 'Exige relatórios: ver OU configurações do financeiro: ver.', response: { 200: ok('Modelo'), 400: E400, 401: E401, 403: E403, 404: E404 } },
  createLayout: { tags, security, summary: 'Cria modelo de DRE (idempotente)', description: `Corpo { idempotencyKey, name, lines }. ${LAYOUT_NOTE}`, response: write },
  updateLayout: { tags, security, params, summary: 'Altera modelo de DRE', description: `Corpo { name?, isDefault? (true marca este como padrão e desmarca o outro), lines? (a lista inteira, na ordem) }. Vale do primeiro mês aberto em diante: mês fechado do financeiro continua com o modelo de antes. Desmarcar o padrão → 409 DRE_LAYOUT_DEFAULT_REQUIRED. ${LAYOUT_NOTE}`, response: write },
  deleteLayout: { tags, security, params, summary: 'Apaga modelo de DRE', description: 'O modelo padrão não é apagado (409 DRE_LAYOUT_DEFAULT_LOCKED). Exige configurações do financeiro: editar.', response: write },
  duplicateLayout: { tags, security, params, summary: 'Duplica modelo de DRE (idempotente)', description: 'Corpo { idempotencyKey, name? (padrão "Cópia de <nome>") }. Exige configurações do financeiro: editar.', response: write },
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
const accessFirst = {
  report: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    let access: EffectiveAccess | undefined;
    for (const target of REPORT_TARGETS) access = await requireAccess(request, target);
    // O DRE soma a empresa inteira: "só os seus" num título não basta (falha fechada).
    for (const target of REPORT_TARGETS.slice(1)) {
      if (access && !access.isOwner && !access.grants.some((grant) => grant.resource === target.resource && grant.actions.includes('view') && grant.ownOnly !== true)) {
        throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', target));
      }
    }
  },
  readLayouts: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireAnyAccess(request, LAYOUT_READERS);
  },
  editLayouts: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'finance_setup', action: 'edit' });
  },
};

/** Ids de um escopo do perfil (falha fechada: escopo malformado → nenhum). */
function scopeIds(value: unknown): readonly string[] | 'all' {
  if (value === 'all') return 'all';
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()) : [];
}

function visibilityOf(access: EffectiveAccess): DreVisibility {
  if (access.isOwner) return { costCenterIds: 'all', bankAccountIds: 'all' };
  return { costCenterIds: scopeIds(access.scopes?.costCenterIds), bankAccountIds: scopeIds(access.scopes?.bankAccountIds) };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFinanceDreRoutes(app: FastifyInstance, dependencies: FinanceDrePluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresDreBackend(app.database) as DreBackend<unknown>);
  const service = new DreService(backend);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = (request: FastifyRequest, session: Session): DreContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;
  const created = (reply: FastifyReply, request: FastifyRequest, result: { record: unknown; replayed: boolean }) =>
    reply.status(result.replayed ? 200 : 201).send(successResponse({ layout: result.record }, request.id));
  const r = accessFirst;

  app.get('/api/finance/dre', { schema: schemas.report, preValidation: r.report() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = reportQuery.parse(request.query ?? {});
    const access = await effectiveAccess(request);
    const visibility: DreVisibility = { ...visibilityOf(access), businessUnitIds: access.isOwner ? 'all' : request.membershipContext?.allowedBusinessUnitIds ?? [] };
    const centers = query.costCenterIds?.map((id) => id.toLowerCase());
    if (centers && visibility.costCenterIds !== 'all') {
      const visible = new Set(visibility.costCenterIds);
      if (centers.some((id) => !visible.has(id))) {
        throw new AccessDeniedError('ACCESS_SCOPE_DENIED', accessDeniedMessage('ACCESS_SCOPE_DENIED', { resource: 'reports', action: 'view' }));
      }
    }
    const report = await service.report(session.scope, visibility, {
      from: query.from, to: query.to, basis: query.basis,
      ...(query.layoutId === undefined ? {} : { layoutId: query.layoutId }),
      ...(centers === undefined ? {} : { costCenterIds: centers }),
    });
    return successResponse({ report }, request.id);
  });

  app.get('/api/finance/dre-layouts', { schema: schemas.listLayouts, preValidation: r.readLayouts() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    z.object({}).strict().parse(request.query ?? {});
    return successResponse({ items: await service.listLayouts(session.scope) }, request.id);
  });
  app.get('/api/finance/dre-layouts/:id', { schema: schemas.getLayout, preValidation: r.readLayouts() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ layout: await service.getLayout(session.scope, idOf(request)) }, request.id);
  });
  app.post('/api/finance/dre-layouts', { schema: schemas.createLayout, preValidation: r.editLayouts() }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = createBody.parse(request.body);
    return created(reply, request, await service.createLayout(contextOf(request, session), body.idempotencyKey, { name: body.name, lines: body.lines.map(toDraft) }));
  });
  app.patch('/api/finance/dre-layouts/:id', { schema: schemas.updateLayout, preValidation: r.editLayouts() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = updateBody.parse(request.body ?? {});
    const layout = await service.updateLayout(contextOf(request, session), id, {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.isDefault === undefined ? {} : { isDefault: body.isDefault }),
      ...(body.lines === undefined ? {} : { lines: body.lines.map(toDraft) }),
    });
    return successResponse({ layout }, request.id);
  });
  app.delete('/api/finance/dre-layouts/:id', { schema: schemas.deleteLayout, preValidation: r.editLayouts() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    return successResponse(await service.deleteLayout(contextOf(request, session), idOf(request)), request.id);
  });
  app.post('/api/finance/dre-layouts/:id/duplicate', { schema: schemas.duplicateLayout, preValidation: r.editLayouts() }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = duplicateBody.parse(request.body ?? {});
    return created(reply, request, await service.duplicateLayout(contextOf(request, session), id, {
      idempotencyKey: body.idempotencyKey, ...(body.name === undefined ? {} : { name: body.name }),
    }));
  });
}
