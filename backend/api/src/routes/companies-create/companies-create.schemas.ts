import { BUSINESS_BRANCHES, BUSINESS_SUBTYPES } from '../../../../shared/src/business-branch.js';

/**
 * F2-H1: esquema Fastify (documentação OpenAPI) de `POST /api/companies/additional`.
 *
 * A validação de verdade é o zod do caso de uso (`createAdditionalCompanySchema`, estrito). O corpo
 * aqui NÃO declara `additionalProperties: false` de propósito: com o Ajv padrão do Fastify
 * (`removeAdditional`), campo desconhecido seria apagado em silêncio em vez de virar 400.
 */
function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    // O envelope de erro repete code/message/details/meta no topo: nada pode sumir na serialização.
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

const text = (maxLength: number) => ({ type: 'string', maxLength } as const);

export const createAdditionalCompanyRouteSchema = {
  tags: ['companies'],
  summary: 'Adiciona uma empresa no inquilino da sessão (só dono ou administrador do inquilino)',
  description: 'Cria a empresa com os 8 perfis prontos, quem pediu como dono, configurações e plano operacional. '
    + 'A mesma idempotencyKey devolve a mesma empresa. Depois, troque a sessão com POST /api/auth/session/company.',
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    required: ['legalName', 'idempotencyKey'],
    properties: {
      legalName: { type: 'string', minLength: 2, maxLength: 240 },
      tradeName: text(240),
      cnpj: text(32),
      businessBranch: { type: 'string', enum: [...BUSINESS_BRANCHES] },
      businessSubtype: { type: 'string', enum: [...BUSINESS_SUBTYPES] },
      branchSource: { type: 'string', enum: ['cnae', 'manual'] },
      phone: text(40),
      address: text(500),
      postalCode: { type: 'string', pattern: '^\\d{8}$' },
      city: text(240),
      state: text(240),
      municipalityCode: { type: 'string', pattern: '^\\d{7}$' },
      cnae: text(240),
      legalNature: text(240),
      registrationStatus: text(240),
      idempotencyKey: { type: 'string', minLength: 8, maxLength: 200 },
    },
  },
  response: {
    201: {
      type: 'object',
      required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
      additionalProperties: false,
      properties: {
        success: { type: 'boolean', const: true },
        data: {
          type: 'object',
          required: ['companyId'],
          additionalProperties: false,
          properties: { companyId: { type: 'string', format: 'uuid' } },
        },
        error: { type: 'null' },
        meta: { type: 'object', additionalProperties: true },
        requestId: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
    400: errorEnvelope(400, ['VALIDATION_ERROR', 'COMPANY_CNPJ_INVALID'], 'Dados inválidos'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['COMPANY_CREATE_FORBIDDEN'], 'Só o dono ou um administrador do inquilino adiciona empresa'),
    409: errorEnvelope(409, ['COMPANY_CNPJ_DUPLICATE', 'IDEMPOTENCY_KEY_CONFLICT'], 'CNPJ já cadastrado no inquilino ou chave já usada'),
    503: errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não gravou; nada foi criado'),
  },
} as const;
