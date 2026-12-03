import { z } from 'zod';

import { IMPORT_DUPLICATE_MODES, IMPORT_LIMITS, IMPORT_ROW_STATUSES, IMPORT_SOURCES, IMPORT_TARGETS } from '../../imports/import.types.js';

/**
 * F2-E1: validação (zod, estrita) e documentação OpenAPI da importação. O zod roda no tratador
 * DEPOIS da decisão de acesso (403 antes de qualquer 400); os esquemas do Fastify só documentam
 * (sem `required`, sem `body` no envio multipart — o corpo cru é lido pelo tratador).
 */
const companyId = z.string().max(200).optional();

export const companyQuerySchema = z.object({ companyId }).strict();

export const uploadFieldsSchema = z.object({
  target: z.enum(IMPORT_TARGETS),
  source: z.enum(IMPORT_SOURCES).optional(),
}).strict();

export const rowsQuerySchema = z.object({
  companyId,
  status: z.enum(IMPORT_ROW_STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(IMPORT_LIMITS.rowsPageSizeMax).default(50),
}).strict();

export const mappingBodySchema = z.object({
  columnMap: z.array(z.object({
    column: z.number().int().min(0).max(IMPORT_LIMITS.maxColumns - 1),
    field: z.string().min(1).max(60).nullable(),
  }).strict()).min(1).max(IMPORT_LIMITS.maxColumns),
}).strict();

export const commitBodySchema = z.object({
  duplicateMode: z.enum(IMPORT_DUPLICATE_MODES),
  idempotencyKey: z.string().trim().min(8).max(200),
}).strict();

export const batchParamsSchema = z.object({ id: z.string().max(100) }).strict();
export const templateParamsSchema = z.object({ file: z.string().max(40) }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação)
 * ---------------------------------------------------------------------------------------------- */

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
const csv = (description: string) => ({ description, type: 'string' } as const);

const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'IMPORT_FILE_REQUIRED', 'IMPORT_MULTIPART_REQUIRED'], 'Pedido inválido: destino desconhecido, sem arquivo, corpo que não é multipart ou chave curta');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil não permite importar (data_imports) ou não permite a ação no destino (customers, suppliers ou products)');
const E404 = errorEnvelope(404, ['IMPORT_BATCH_NOT_FOUND', 'IMPORT_TEMPLATE_NOT_FOUND'], 'Importação (ou modelo) não encontrada nesta empresa');
const E409 = errorEnvelope(409, ['IMPORT_IN_PROGRESS', 'IMPORT_ALREADY_COMMITTED', 'IMPORT_UNDONE', 'IMPORT_MAPPING_LOCKED'], 'Gravação em andamento, já gravada, desfeita ou mapeamento travado');
const E413 = errorEnvelope(413, ['IMPORT_FILE_TOO_LARGE'], 'Arquivo acima de 10 MB (ou acima de 50 MB descompactado)');
const E415 = errorEnvelope(415, ['IMPORT_FILE_TYPE_UNSUPPORTED'], 'Tipo de arquivo não aceito (só .xlsx e .csv)');
const E422 = errorEnvelope(422, ['IMPORT_FILE_EMPTY', 'IMPORT_FILE_INVALID', 'IMPORT_FILE_ACTIVE_CONTENT', 'IMPORT_TOO_MANY_ROWS', 'IMPORT_TOO_MANY_COLUMNS',
  'IMPORT_CELL_TOO_LONG', 'IMPORT_MAPPING_INVALID', 'IMPORT_NOTHING_TO_COMMIT'], 'Planilha vazia, ilegível, com macro, grande demais em linhas/colunas, mapeamento inválido ou nada válido a gravar');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi alterado');

const security = [{ bearerAuth: [] }];
const tags = ['imports'];
const idParams = { type: 'object', properties: { id: { type: 'string', description: 'UUID da importação' } } } as const;

export const uploadImportRouteSchema = {
  tags, security,
  summary: 'Envia uma planilha (CSV ou XLSX) e devolve a prévia, sem gravar nada no destino',
  description: 'multipart/form-data: file (até 10 MB; .xlsx só a 1ª aba, até 50 MB descompactado; .csv com ; ou , em UTF-8 ou Windows-1252), '
    + 'target (clientes | fornecedores | produtos | servicos | finance-titles | bank-opening-balances), source (opcional). Até 20.000 linhas. Fórmula não é calculada (a linha é recusada), macro é recusada. '
    + 'Exige data_imports.create e create no destino (customers, suppliers, products, finance_receivables ou finance_payables; saldos iniciais: bank_accounts.edit). '
    + 'Títulos (F3-C7): a direção, a baixa e o escopo de conta e centro de custo do perfil são conferidos por linha na prévia. Resposta: { batchId, status, detectedSource, columnMap, counts, sampleErrors }.',
  consumes: ['multipart/form-data'],
  response: { 201: ok('{ batchId, status, detectedSource, columnMap, counts, sampleErrors }'), 400: E400, 401: E401, 403: E403, 413: E413, 415: E415, 422: E422, 503: E503 },
} as const;

export const getImportRouteSchema = {
  tags, security,
  summary: 'Situação de uma importação (contagens, mapeamento, resultado da gravação e do desfazer)',
  description: 'Exige data_imports.view e view no destino.',
  params: idParams,
  response: { 200: ok('{ id, target, source, status, fileName, fileSha256, counts, createdCount, updatedCount, columnMap, duplicateMode, commitResult, undoResult, createdBy, createdAt, updatedAt }'), 401: E401, 403: E403, 404: E404 },
} as const;

export const listImportRowsRouteSchema = {
  tags, security,
  summary: 'Linhas da importação, com erros por coluna',
  description: 'Query: status (valida | invalida | duplicada | criada | atualizada | pulada), page, pageSize (até 200).',
  params: idParams,
  response: { 200: ok('{ items: [{ rowNumber, status, errors, raw, normalized, recordId }], total, page, pageSize }'), 400: E400, 401: E401, 403: E403, 404: E404 },
} as const;

export const importErrorsCsvRouteSchema = {
  tags, security,
  summary: 'CSV com as linhas que têm problema e os valores originais (para corrigir e reenviar)',
  description: 'Separador ;, UTF-8 com BOM. Valor que começa com = + - @ sai com apóstrofo (não vira fórmula ao abrir no Excel).',
  params: idParams,
  response: { 200: csv('Linha;Situação;Erros;<colunas da planilha>'), 401: E401, 403: E403, 404: E404 },
} as const;

export const updateImportMappingRouteSchema = {
  tags, security,
  summary: 'Troca o mapeamento das colunas da prévia e revalida as linhas',
  description: 'Só enquanto a importação está em prévia. Corpo: { columnMap: [{ column (0..199), field | null }] }. Exige data_imports.create e create no destino.',
  params: idParams,
  body: { type: 'object', properties: { columnMap: { type: 'array', items: { type: 'object', properties: { column: { type: 'integer' }, field: { type: 'string', nullable: true } } } } } },
  response: { 200: ok('{ batchId, status, detectedSource, columnMap, counts, sampleErrors }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const commitImportRouteSchema = {
  tags, security,
  summary: 'Grava a importação no destino (blocos de 500, cada um numa transação)',
  description: 'Corpo: { duplicateMode: pular | atualizar, idempotencyKey }. A mesma chave devolve o mesmo resultado. "atualizar" exige também edit no destino; '
    + 'registro de outro dono com "só os seus" é pulado. Exige data_imports.create e create no destino.',
  params: idParams,
  body: { type: 'object', properties: { duplicateMode: { type: 'string', enum: [...IMPORT_DUPLICATE_MODES] }, idempotencyKey: { type: 'string', description: '8 a 200 caracteres.' } } },
  response: { 200: ok('{ batchId, status, created, updated, skipped, failed, duplicateMode, failure?, replayed }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const undoImportRouteSchema = {
  tags, security,
  summary: 'Desfaz a importação: remove o que ela criou e ainda não foi usado',
  description: 'Mantém (com o motivo) o que já tem venda, contrato, kit ou tabela de preço e o que quem pede não pode excluir. Atualização não se desfaz. '
    + 'Repetir devolve o mesmo resultado. Exige data_imports.delete e delete no destino.',
  params: idParams,
  response: { 200: ok('{ removed, kept, keptReasons: [{ rowNumber, recordId, reason, message }], updatedNotReverted }'), 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const importTemplateRouteSchema = {
  tags, security,
  summary: 'Modelo DZ23 da planilha (CSV com o cabeçalho) de cada destino',
  description: 'Arquivo: clientes.csv, fornecedores.csv, produtos.csv ou servicos.csv. Exige data_imports.view.',
  params: { type: 'object', properties: { file: { type: 'string', description: '<destino>.csv' } } },
  response: { 200: csv('Cabeçalho do modelo DZ23'), 401: E401, 403: E403, 404: E404 },
} as const;
