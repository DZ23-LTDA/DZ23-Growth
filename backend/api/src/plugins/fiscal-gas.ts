import { z } from 'zod';

import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  GAS_CONSUMPTION_CLASSES,
  GAS_EQUIPMENT_TYPES,
  GAS_ERROR_CODES,
  GAS_INSTALLATION_TYPES,
  GAS_METER_TYPES,
  GasReadingsService,
  GasUnitsService,
  gasErrorStatus,
  postgresGasBackend,
} from '../fiscal/gas/index.js';
import { assertOriginReach, originNotFound } from '../fiscal/origins/sale-origin.reader.js';
import { releaseNotices } from '../fiscal/issuance/issue-day.js';
import { utilityPreviewNotWired } from '../fiscal/telecom/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { fiscalCreateOwnOnly, utilityPreviewWithNotice } from './fiscal-telecom.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { GasActorContext, GasBackend } from '../fiscal/gas/index.js';
import type { UtilityPreviewPort } from '../fiscal/telecom/index.js';

/**
 * F4-M6: unidade consumidora (instalação e medidor), leituras do medidor e a prévia da NFGas do ciclo do contrato.
 *
 *   GET  /api/fiscal/v2/gas/units                          notas fiscais: ver
 *   GET  /api/fiscal/v2/gas/units/:id                      notas fiscais: ver
 *   PUT  /api/fiscal/v2/gas/contracts/:contractId/unit     configurações fiscais: editar (versão; regras 520/521/522)
 *   GET  /api/fiscal/v2/gas/units/:id/readings             notas fiscais: ver
 *   POST /api/fiscal/v2/gas/units/:id/readings             notas fiscais: criar (só-inserção; chave de envio)
 *   POST /api/fiscal/v2/gas/nfgas/preview                  notas fiscais: criar ("só os seus" pelo dono do contrato)
 *
 * Emitir a NFGas é o `POST /api/fiscal/v2/documents` da D4 com `origin: { kind: 'contrato_ciclo', id: '<contrato>:<ciclo>' }`,
 * `type: 'nfgas'` e o `previewHash` desta prévia. Ordem (padrão F2/F3): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*)
 * no `preValidation`, antes do corpo → zod (400) → serviço com a trilha na mesma transação → `successResponse`.
 */
export const GAS_READ_RESOURCE: AccessResource = 'fiscal';
export const GAS_WRITE_RESOURCE: AccessResource = 'fiscal_setup';

export type FiscalGasPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: GasBackend<unknown>;
  clock?: { now(): Date };
  audit?: AuditSink;
  /** Prévia da NFGas (o app liga sobre o leitor de origem e o compositor da emissão). Padrão: 409 com o motivo. */
  preview?: UtilityPreviewPort;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use AAAA-MM-DD.');
const DEC = z.string().regex(/^\d{1,13}(\.\d{1,4})?$/u, 'Texto decimal com até 13 inteiros e 4 casas, com ponto.');
const idParams = z.object({ id: UUID }).strict();
const unitBody = z.object({
  productId: UUID,
  unitCode: z.string().min(1).max(15),
  installationType: z.enum(GAS_INSTALLATION_TYPES),
  consumptionClass: z.enum(GAS_CONSUMPTION_CLASSES),
  classDescription: z.string().min(1).max(200).nullable(),
  serviceAddressCityIbge: z.string().regex(/^[0-9]{7}$/u, 'Município IBGE com 7 dígitos.'),
  cClass: z.string().regex(/^[0-9]{7}$/u, 'cClass com 7 dígitos (MOC NFGas 1.00g Anexo I, campo 121).'),
  meter: z.object({ equipmentType: z.enum(GAS_EQUIPMENT_TYPES), meterType: z.enum(GAS_METER_TYPES).nullable(), serial: z.string().min(2).max(20) }).strict(),
  expectedRowVersion: z.number().int().min(1).max(1_000_000).optional(),
}).strict();
const readingBody = z.object({
  previousReadOn: DATE, previousDec: DEC, readOn: DATE, currentDec: DEC, correctionFactorDec: DEC.nullable(), nextReadOn: DATE,
  idempotencyKey: z.string().trim().min(16).max(128),
}).strict();
const previewBody = z.object({ contractId: UUID, cycleId: UUID, establishmentId: UUID }).strict();
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).optional(), offset: z.coerce.number().int().min(0).max(100_000).optional() }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => GAS_ERROR_CODES.filter((code) => gasErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'TAX_CALCULATION_INPUT_INVALID', 'TAX_KNOWN_AT_INVALID'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, [...codesWith(404), 'FISCAL_ORIGIN_NOT_FOUND', 'FISCAL_ESTABLISHMENT_NOT_FOUND', 'FISCAL_OPERATION_RULE_NOT_FOUND'], 'Unidade, contrato, ciclo ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'CONTRACT_CYCLE_NOT_BILLED', 'SALE_NOT_CONFIRMED', 'FISCAL_ENGINE_NOT_READY', 'FISCAL_PROFILE_MISSING',
  'FISCAL_ORIGIN_KIND_NOT_AVAILABLE'], 'Conflito (versão velha, chave reusada, leitura na mesma data, ciclo sem cobrança)');
const E422 = errorEnvelope(422, [...codesWith(422), 'TAX_CALCULATION_GAPS', 'TAX_KNOWN_AT_IN_FUTURE'], 'Fora do leiaute da NFGas, leitura para trás ou o cálculo recusou: detalhes em details');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha fora do ar; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('Gravado'), 201: ok('Criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const idParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  unitList: { tags, security, summary: 'Unidades consumidoras de gás', description: 'Filtros: limit, offset. Exige notas fiscais: ver.', response: read },
  unitGet: { tags, security, params: idParam, summary: 'Unidade consumidora de gás', description: 'Exige notas fiscais: ver.', response: read },
  unitPut: { tags, security, summary: 'Grava a unidade consumidora (instalação e medidor) do contrato', response: write,
    params: { type: 'object', properties: { contractId: { type: 'string', format: 'uuid' } } },
    description: 'Corpo { productId, unitCode (1-15), installationType (1-3), consumptionClass (01-10, 99), classDescription (só e sempre na 99), '
      + 'serviceAddressCityIbge, cClass (7 dígitos), meter { equipmentType (1 medidor, 2 conversor), meterType (1-4 no medidor; null no conversor), serial }, '
      + 'expectedRowVersion? (obrigatória para alterar) }. Exige configurações fiscais: editar.' },
  readingList: { tags, security, params: idParam, summary: 'Leituras do medidor da unidade', description: 'Consumo em texto de 4 casas. Exige notas fiscais: ver.', response: read },
  readingPost: { tags, security, params: idParam, summary: 'Registra a leitura do medidor (só-inserção)', response: write,
    description: 'Corpo { previousReadOn, previousDec, readOn, currentDec, correctionFactorDec|null, nextReadOn, idempotencyKey }. Atual ≥ anterior '
      + '(422 GAS_READING_BACKWARDS); a anterior é a atual da última leitura (422 GAS_READING_PREVIOUS_MISMATCH). Exige notas fiscais: criar, '
      + 'da empresa inteira ("só os seus" → 403 ACCESS_OWN_ONLY).' },
  preview: { tags, security, summary: 'Prévia da NFGas do ciclo do contrato e da leitura (impostos com a fonte; nada é gravado)', response: { ...write, 200: ok('Prévia calculada (nada gravado)') },
    description: 'Corpo { contractId, cycleId, establishmentId }. Devolve previewHash, ICMS/PIS/COFINS/IBSCBS no leiaute, totais, regras com a fonte, avisos e '
      + 'as lacunas. Exige notas fiscais: criar.' },
} as const;

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const readFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:read');
  await requireCompanyWideAccess(request, { resource: GAS_READ_RESOURCE, action: 'view' }); // FIX-O9: unidade e leituras são da empresa
};
const writeFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: GAS_WRITE_RESOURCE, action: 'edit' }); // FIX-O9: configuração não tem dono
};
const createFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:write');
  // FIX-O10 (6): a leitura do medidor é dado da empresa (alimenta o faturamento de todos os contratos da unidade), sem dono
  // por registro: "só os seus" recebe 403 ACCESS_OWN_ONLY, como na leitura das unidades e das leituras.
  await requireCompanyWideAccess(request, { resource: GAS_READ_RESOURCE, action: 'create' });
};

const previewFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:read');
  await requireAccess(request, { resource: GAS_READ_RESOURCE, action: 'create' });
};

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

export async function registerFiscalGasRoutes(app: FastifyInstance, dependencies: FiscalGasPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresGasBackend(app.database) as unknown as GasBackend<unknown>);
  const units = new GasUnitsService({ backend, clock });
  const readings = new GasReadingsService({ backend, clock });
  const releaseNotice = releaseNotices(app.database, clock);
  const preview = dependencies.preview ?? utilityPreviewNotWired;
  const sink = dependencies.audit ?? auditSinkOf(app);

  const ctx = (request: FastifyRequest, session: Session): GasActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope, actorId: session.actorId,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id.toLowerCase();

  app.get('/api/fiscal/v2/gas/units', { schema: schemas.unitList, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await units.list(session.scope, withoutUndefined(listQuery.parse(request.query ?? {}))), request.id);
  });

  app.get('/api/fiscal/v2/gas/units/:id', { schema: schemas.unitGet, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ unit: await units.get(session.scope, idOf(request)) }, request.id);
  });

  app.put('/api/fiscal/v2/gas/contracts/:contractId/unit', { schema: schemas.unitPut, preValidation: writeFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { contractId } = z.object({ contractId: UUID }).strict().parse(request.params ?? {});
    const body = unitBody.parse(request.body);
    const result = await units.upsert(ctx(request, session), withoutUndefined({ ...body, contractId: contractId.toLowerCase() }));
    return successResponse({ unit: result.unit, created: result.created }, request.id);
  });

  app.get('/api/fiscal/v2/gas/units/:id/readings', { schema: schemas.readingList, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await readings.list(session.scope, idOf(request)), request.id);
  });

  app.post('/api/fiscal/v2/gas/units/:id/readings', { schema: schemas.readingPost, preValidation: createFirst }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const unitId = idOf(request);
    const body = readingBody.parse(request.body);
    const result = await readings.record(ctx(request, session), { ...body, unitId });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ reading: result.reading, replayed: result.replayed }, request.id));
  });

  app.post('/api/fiscal/v2/gas/nfgas/preview', { schema: schemas.preview, preValidation: previewFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const body = previewBody.parse(request.body);
    const ownOnly = await fiscalCreateOwnOnly(request);
    const { origin, composition } = await preview.preview(session.scope, session.actorId, body, ownOnly);
    assertOriginReach({ actorId: session.actorId, ownOnly }, origin.ownerUserId, () => originNotFound('O contrato'));
    return successResponse(await utilityPreviewWithNotice(releaseNotice, session.scope, origin, composition), request.id);
  });
}
