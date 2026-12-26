import { z } from 'zod';

import { requireAnyAccess } from '../access-control/require-access.js';
import {
  EXTRACTION_ERROR_CODES, EXTRACTION_MAX_FILE_BYTES, ExtractionError, ExtractionService, MAX_EXTRACTION_INSTALLMENTS, PostgresExtractionRepository, mediaReaderFor, readExtractionEnv,
} from '../ai/extraction/index.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { StorageFinanceAttachmentStore } from '../finance/ledger/titles.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { defaultFinanceTitlesBackend } from './finance-titles.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ExtractionContext, ExtractionRepository, MediaReaderPort, SubmitInput } from '../ai/extraction/index.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { FinanceAttachmentStore, FinanceTitlesBackend } from '../finance/ledger/titles.service.js';

/**
 * F7-C4 (REQ-F7-015, 017, 018 e 065): a pessoa manda um arquivo, confere o que foi lido e só então um título em aberto é criado.
 *   POST /api/sofia/extractions               multipart: file, documentKind?, allowExternalReading? → 201 (200 = o mesmo arquivo, já lido)
 *   GET  /api/sofia/extractions/:id
 *   POST /api/sofia/extractions/:id/confirm   { fields, previewHash? } → sem hash: a prévia (200, nada gravado); com ele: o título (201)
 *   POST /api/sofia/extractions/:id/refuse    apaga os trechos e o arquivo
 * Acesso antes do corpo. Confirmar e recusar: só a sessão de uma pessoa (nunca token de aplicativo, chave de API ou conector).
 */
export type SofiaExtractionsPluginDependencies = {
  titles?: FinanceTitlesBackend<unknown>;
  repository?: ExtractionRepository<unknown>;
  files?: FinanceAttachmentStore;
  /** `null` = desligado. Ausente = `SOFIA_MEDIA_READER`. */
  mediaReader?: MediaReaderPort | null;
  audit?: AuditSink;
  now?: () => Date;
};

type Action = 'view' | 'create';
const BODY_LIMIT = EXTRACTION_MAX_FILE_BYTES + 64 * 1024;
const MAX_PARTS = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const uuid = z.string().regex(UUID, 'Use um id no formato UUID.');
const uploadSchema = z.object({
  documentKind: z.enum(['nota_ou_recibo', 'contrato', 'pedido_ou_orcamento', 'boleto', 'comprovante', 'extrato', 'cartao', 'cheque']).optional(),
  allowExternalReading: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
}).strict();
const confirmSchema = z.object({
  fields: z.object({
    direction: z.enum(['receber', 'pagar']),
    amountCents: z.number().int(),
    installments: z.array(z.object({ dueDate: z.string().max(10), amountCents: z.number().int() }).strict()).max(MAX_EXTRACTION_INSTALLMENTS),
    description: z.string().max(300),
    categoryId: uuid,
    costCenterId: uuid.nullable().default(null),
    partyId: uuid.nullable().default(null),
    documentNumber: z.string().max(60).nullable().default(null),
    competenceDate: z.string().max(10),
    boletoLine: z.string().max(80).nullable().default(null),
  }).strict(),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u).nullable().default(null),
}).strict();
const emptySchema = z.object({}).strict().nullish();

/** Sessão, empresa da sessão e papel. */
function sessionOf(request: FastifyRequest, action: Action) {
  const actor = requireAuthentication(request);
  const { tenantId, companyId } = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write', { tenantId, companyId, scope: 'company' });
  return { scope: { tenantId, companyId }, actorId: actor.id };
}
const accessFirst = (action: Action, human = false) => async (request: FastifyRequest): Promise<void> => {
  if (human && (request.authKind === 'delegado' || request.authKind === 'chave_api')) throw new ExtractionError('SOFIA_EXTRACTION_HUMAN_REQUIRED');
  sessionOf(request, action);
  if (human && request.authKind !== 'sessao') throw new ExtractionError('SOFIA_EXTRACTION_HUMAN_REQUIRED');
  await requireAnyAccess(request, [{ resource: 'finance_receivables', action }, { resource: 'finance_payables', action }]);
};

function idOf(request: FastifyRequest): string {
  const { id } = request.params as { id: string };
  if (!UUID.test(id)) throw new ExtractionError('SOFIA_EXTRACTION_NOT_FOUND');
  return id.toLowerCase();
}

/** O corpo já chegou inteiro e com teto. Conta as partes antes de interpretar; um arquivo só, em `file`. */
async function readUpload(request: FastifyRequest): Promise<SubmitInput> {
  const contentType = request.headers['content-type'] ?? '';
  const mark = /boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/iu.exec(contentType);
  if (!Buffer.isBuffer(request.body) || !mark) throw new ExtractionError('SOFIA_FILE_REQUIRED');
  const delimiter = Buffer.from(`--${mark[1] ?? mark[2]}`);
  let parts = 0;
  for (let at = request.body.indexOf(delimiter); at >= 0; at = request.body.indexOf(delimiter, at + delimiter.length)) {
    parts += 1;
    if (parts > MAX_PARTS) throw new ExtractionError('SOFIA_FILE_REQUIRED');
  }
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(request.body), { headers: { 'content-type': contentType } }).formData();
  } catch {
    throw new ExtractionError('SOFIA_FILE_REQUIRED');
  }
  const file = form.get('file');
  const names = [...form.keys()];
  if (!(file instanceof File) || new Set(names).size !== names.length || names.some((name) => !['file', 'documentKind', 'allowExternalReading'].includes(name))) throw new ExtractionError('SOFIA_FILE_REQUIRED');
  const { documentKind, allowExternalReading } = uploadSchema.parse({ documentKind: form.get('documentKind') ?? undefined, allowExternalReading: form.get('allowExternalReading') ?? undefined });
  // `text/plain` é o que o leitor de formulário põe quando o cliente não diz o tipo.
  return { content: Buffer.from(await file.arrayBuffer()), fileName: file.name, declaredType: file.type === 'text/plain' ? null : file.type, documentKind: documentKind ?? null, allowExternalReading };
}

/* ------------------------------------------------------------------ contrato */

const envelope = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const failure = (description: string) => ({
  description, type: 'object', additionalProperties: true,
  properties: { success: { type: 'boolean', enum: [false] }, error: { type: 'object', additionalProperties: true, properties: { code: { type: 'string' }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } } } },
} as const);
const base = { tags: ['sofia'], security: [{ bearerAuth: [] }] };
const errors = {
  400: failure('Pedido fora do formato'), 401: failure('Sem sessão'),
  403: failure('O perfil não tem contas a receber nem a pagar, ou não é a sessão de uma pessoa'), 404: failure('Leitura inexistente, de outra empresa ou fora do que o perfil vê'),
};
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID da leitura' } } } as const;

export const sofiaExtractionSchemas = {
  submit: { ...base, summary: 'Lê um arquivo para conferência (nada é lançado)',
    description: 'multipart/form-data: file (XML da nota até 1 MB; PDF até 5 MB; PNG, JPEG e áudio até 10 MB), documentKind? (o que a pessoa diz que é) e allowExternalReading? (true|false, só para este envio). '
      + 'XML e PDF com texto são lidos no servidor. Boleto, comprovante, extrato, cartão e cheque nunca saem do sistema. Campo não lido volta com value null. O mesmo arquivo devolve a mesma leitura (200, reused: true). '
      + `Erros: ${EXTRACTION_ERROR_CODES.join(', ')}.`,
    response: { 200: envelope('O mesmo arquivo: a leitura que já existe'), 201: envelope('{ id, status, fields[], installments[], message, … }'), ...errors, 409: failure('Arquivo já enviado por outra pessoa'),
      413: failure('Arquivo grande demais'), 415: failure('Tipo não aceito ou diferente do declarado'), 422: failure('Arquivo que não deu para ler'), 503: failure('Leitor ocupado, armazenamento ou trilha fora do ar') } },
  get: { ...base, summary: 'Leitura de um arquivo, com a origem e a situação de cada campo', params, response: { 200: envelope('Leitura'), ...errors } },
  confirm: { ...base, summary: 'Mostra a prévia do título e, com o previewHash dela, cria um título em aberto',
    description: '{ fields, previewHash? }. Sem previewHash: { confirmed: false, preview, previewHash } e nada é gravado. Com ele: um título em aberto, com o arquivo anexado (XML da nota, PDF, PNG ou JPEG; áudio não). '
      + 'Dados diferentes dos da prévia: 409 SOFIA_EXTRACTION_PREVIEW_STALE com a prévia nova em details. Repetir a mesma confirmação devolve o mesmo título.', params,
    response: { 200: envelope('Prévia, ou o título já criado (replayed: true)'), 201: envelope('{ confirmed: true, documentId, attached, replayed: false }'), ...errors, 409: failure('Prévia vencida ou leitura já concluída'), 422: failure('Campo faltando ou fora do formato') } },
  refuse: { ...base, summary: 'Recusa a leitura: apaga os trechos e o arquivo', params, response: { 200: envelope('Leitura recusada'), ...errors, 409: failure('Leitura já concluída') } },
} as const;

/* --------------------------------------------------------------------- rotas */

export async function registerSofiaExtractionsRoutes(app: FastifyInstance, dependencies: SofiaExtractionsPluginDependencies = {}): Promise<void> {
  const service = new ExtractionService<unknown>({
    titles: dependencies.titles ?? (defaultFinanceTitlesBackend(app.database) as FinanceTitlesBackend<unknown>),
    repository: dependencies.repository ?? (new PostgresExtractionRepository() as ExtractionRepository<unknown>),
    files: dependencies.files ?? new StorageFinanceAttachmentStore(app.storage),
    mediaReader: dependencies.mediaReader === undefined ? mediaReaderFor(readExtractionEnv({ ...app.config }).SOFIA_MEDIA_READER) : dependencies.mediaReader,
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });

  const contextOf = async (request: FastifyRequest, action: Action): Promise<ExtractionContext> => {
    const session = sessionOf(request, action);
    if (!request.server.access) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
    const sink = dependencies.audit ?? auditSinkOf(app);
    const hook = auditHook(request, sink);
    return {
      ...session,
      access: await request.server.access.forRequest(request),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event as Parameters<typeof hook>[0][number]], transaction);
      },
      warn: (message, details) => request.log.warn({ ...details, requestId: request.id }, message),
    };
  };

  await app.register(async (scoped) => {
    // Corpo multipart cru (com teto) só neste contexto.
    scoped.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: BODY_LIMIT }, (_request, body, done) => done(null, body));

    scoped.post('/api/sofia/extractions', {
      schema: sofiaExtractionSchemas.submit, bodyLimit: BODY_LIMIT,
      // Ler arquivo custa CPU: no máximo 10 envios por minuto.
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      preParsing: async (request, _reply, payload) => {
        await accessFirst('create')(request);
        if (Number(request.headers['content-length'] ?? 0) > BODY_LIMIT) throw new ExtractionError('SOFIA_FILE_TOO_LARGE');
        return payload;
      },
    }, async (request, reply) => {
      const context = await contextOf(request, 'create');
      const upload = await readUpload(request);
      // Quem autoriza a leitura fora do sistema é uma pessoa, nunca um aplicativo.
      const result = await service.submit(context, { ...upload, allowExternalReading: upload.allowExternalReading && request.authKind === 'sessao' });
      return reply.status(result.reused ? 200 : 201).send(successResponse(result, request.id));
    });

    scoped.get('/api/sofia/extractions/:id', { schema: sofiaExtractionSchemas.get, preValidation: accessFirst('view') }, async (request) =>
      successResponse(await service.get(await contextOf(request, 'view'), idOf(request)), request.id));

    scoped.post('/api/sofia/extractions/:id/confirm', { schema: sofiaExtractionSchemas.confirm, preValidation: accessFirst('create', true) }, async (request, reply) => {
      const context = await contextOf(request, 'create');
      const id = idOf(request);
      const result = await service.confirm(context, id, confirmSchema.parse(request.body));
      return reply.status(result.confirmed && !result.replayed ? 201 : 200).send(successResponse(result, request.id));
    });

    scoped.post('/api/sofia/extractions/:id/refuse', { schema: sofiaExtractionSchemas.refuse, preValidation: accessFirst('create', true) }, async (request) => {
      const context = await contextOf(request, 'create');
      const id = idOf(request);
      emptySchema.parse(request.body);
      return successResponse(await service.refuse(context, id), request.id);
    });
  });
}
