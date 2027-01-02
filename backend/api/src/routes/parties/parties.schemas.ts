import { z } from 'zod';

import { FOREIGN_TAX_ID_ABSENCE_REASONS } from '../../../../shared/src/pais-bacen.js';
import { BUYER_TYPES } from '../../../../shared/src/public-buyer.js';
import type { PartyAddressInput, PartyContactInput } from '../../parties/index.js';
import {
  PARTY_ADDRESS_KINDS,
  PARTY_KINDS,
  PARTY_PAGE_SIZE_MAX,
  PARTY_ROLES,
  TAXPAYER_INDICATORS,
} from '../../parties/index.js';

/**
 * F2-B3: validação (zod, estrita) e documentação OpenAPI (esquema Fastify) da API de pessoas.
 *
 * A validação de verdade é o zod, no tratador, DEPOIS da decisão de acesso: quem não tem a ação
 * recebe 403 antes de qualquer 400. Por isso os corpos do esquema Fastify são só documentação, sem
 * `required` nem limites (senão o Ajv responderia 400 antes do perfil) e sem
 * `additionalProperties: false` (o Ajv padrão apagaria campo desconhecido em silêncio em vez de 400).
 */

/** Tira as chaves `undefined` (o domínio usa opcional exato: campo ausente, nunca `undefined`). */
function withoutUndefined<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

const UUID = z.string().uuid();
const text = (max: number) => z.string().max(max);
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Data no formato AAAA-MM-DD.');
const ROLE = z.enum(PARTY_ROLES);

const addressSchema = z.object({
  id: UUID.optional(),
  kind: z.enum(PARTY_ADDRESS_KINDS),
  postalCode: text(20).optional(),
  street: text(200).optional(),
  number: text(30).optional(),
  complement: text(200).optional(),
  district: text(120).optional(),
  city: text(120).optional(),
  cityIbge: text(7).optional(),
  state: text(60).optional(),
  country: text(2).optional(),
  // F4 (ONB-T16): código de país do Banco Central escolhido (tabela pais_bacen; o cadastro confere a tabela e a coerência com country).
  countryBacen: text(4).optional(),
}).strict().transform((address): PartyAddressInput => withoutUndefined(address));

const contactSchema = z.object({
  id: UUID.optional(),
  name: text(200),
  role: text(120).optional(),
  email: z.string().email().max(320).optional(),
  phone: text(40).optional(),
  isBilling: z.boolean().optional(),
}).strict().transform((contact): PartyContactInput => withoutUndefined(contact));

const editableFields = {
  tradeName: text(300),
  stateRegistration: text(30),
  stateRegistrationUf: text(2),
  municipalRegistration: text(30),
  // F4 (ONB-T16): NIF do estrangeiro ou o motivo de não ter (DPS cNaoNIF 0, 1 ou 2); só pessoa estrangeira.
  foreignTaxId: text(40),
  foreignTaxIdAbsenceReason: z.enum(FOREIGN_TAX_ID_ABSENCE_REASONS),
  // R27: órgão público ou particular; só pessoa jurídica.
  buyerType: z.enum(BUYER_TYPES),
  email: z.string().email().max(320),
  phone: text(40),
  mobile: text(40),
  birthDate: DATE,
  notes: text(10_000),
  creditLimitCents: z.number().int().min(0).max(99_999_999_999_999),
  defaultPriceListId: UUID,
  defaultSalespersonId: UUID,
  paymentTermsDays: z.number().int().min(0).max(3650),
} as const;

export const createPartyBodySchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(200),
  kind: z.enum(PARTY_KINDS),
  roles: z.array(ROLE).max(PARTY_ROLES.length * 2),
  name: z.string().trim().min(1).max(300),
  document: text(40).optional(),
  taxpayerIndicator: z.enum(TAXPAYER_INDICATORS).optional(),
  tags: z.array(text(60)).max(50).optional(),
  addresses: z.array(addressSchema).max(20).optional(),
  contacts: z.array(contactSchema).max(50).optional(),
  active: z.boolean().optional(),
  tradeName: editableFields.tradeName.optional(),
  stateRegistration: editableFields.stateRegistration.optional(),
  stateRegistrationUf: editableFields.stateRegistrationUf.optional(),
  municipalRegistration: editableFields.municipalRegistration.optional(),
  foreignTaxId: editableFields.foreignTaxId.optional(),
  foreignTaxIdAbsenceReason: editableFields.foreignTaxIdAbsenceReason.optional(),
  buyerType: editableFields.buyerType.optional(),
  email: editableFields.email.optional(),
  phone: editableFields.phone.optional(),
  mobile: editableFields.mobile.optional(),
  birthDate: editableFields.birthDate.optional(),
  notes: editableFields.notes.optional(),
  creditLimitCents: editableFields.creditLimitCents.nullable().optional(),
  defaultPriceListId: editableFields.defaultPriceListId.optional(),
  defaultSalespersonId: editableFields.defaultSalespersonId.optional(),
  paymentTermsDays: editableFields.paymentTermsDays.optional(),
}).strict();

export type CreatePartyBody = z.infer<typeof createPartyBodySchema>;

/** Campo ausente fica como está; `null` limpa; `addresses`/`contacts` substituem a lista inteira. */
export const updatePartyBodySchema = z.object({
  kind: z.enum(PARTY_KINDS).optional(),
  roles: z.array(ROLE).max(PARTY_ROLES.length * 2).optional(),
  name: z.string().trim().min(1).max(300).optional(),
  document: text(40).nullable().optional(),
  taxpayerIndicator: z.enum(TAXPAYER_INDICATORS).optional(),
  tags: z.array(text(60)).max(50).optional(),
  addresses: z.array(addressSchema).max(20).optional(),
  contacts: z.array(contactSchema).max(50).optional(),
  active: z.boolean().optional(),
  tradeName: editableFields.tradeName.nullable().optional(),
  stateRegistration: editableFields.stateRegistration.nullable().optional(),
  stateRegistrationUf: editableFields.stateRegistrationUf.nullable().optional(),
  municipalRegistration: editableFields.municipalRegistration.nullable().optional(),
  foreignTaxId: editableFields.foreignTaxId.nullable().optional(),
  foreignTaxIdAbsenceReason: editableFields.foreignTaxIdAbsenceReason.nullable().optional(),
  buyerType: editableFields.buyerType.nullable().optional(),
  email: editableFields.email.nullable().optional(),
  phone: editableFields.phone.nullable().optional(),
  mobile: editableFields.mobile.nullable().optional(),
  birthDate: editableFields.birthDate.nullable().optional(),
  notes: editableFields.notes.nullable().optional(),
  creditLimitCents: editableFields.creditLimitCents.nullable().optional(),
  defaultPriceListId: editableFields.defaultPriceListId.nullable().optional(),
  defaultSalespersonId: editableFields.defaultSalespersonId.nullable().optional(),
  paymentTermsDays: editableFields.paymentTermsDays.nullable().optional(),
}).strict();

export type UpdatePartyBody = z.infer<typeof updatePartyBodySchema>;

export const partyRolesBodySchema = z.object({
  add: z.array(ROLE).max(PARTY_ROLES.length).optional(),
  remove: z.array(ROLE).max(PARTY_ROLES.length).optional(),
}).strict().refine((body) => (body.add?.length ?? 0) + (body.remove?.length ?? 0) > 0, {
  message: 'Informe ao menos um papel em add ou remove.',
});

export type PartyRolesBody = z.infer<typeof partyRolesBodySchema>;

const BOOLEAN_QUERY = z.enum(['true', 'false']).transform((value) => value === 'true');

export const listPartiesQuerySchema = z.object({
  role: ROLE,
  q: z.string().max(200).optional(),
  tag: z.string().max(60).optional(),
  active: BOOLEAN_QUERY.optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(PARTY_PAGE_SIZE_MAX).default(20),
  companyId: z.string().trim().min(1).max(200).optional(),
}).strict();

export type ListPartiesQuery = z.infer<typeof listPartiesQuerySchema>;

export const companyQuerySchema = z.object({ companyId: z.string().trim().min(1).max(200).optional() }).strict();

export const partyIdParamsSchema = z.object({ id: z.string().max(100) }).strict();
export const partyDocumentParamsSchema = z.object({ document: z.string().max(40) }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação)
 * ---------------------------------------------------------------------------------------------- */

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

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);

const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'PARTY_DOCUMENT_INVALID', 'PARTY_IE_INVALID', 'PARTY_INVALID', 'PARTY_PATCH_EMPTY'], 'Pedido inválido: campo fora do formato, CPF/CNPJ ou inscrição estadual com dígito errado');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação nos recursos dos papéis da pessoa (cliente → customers; fornecedor e transportadora → suppliers)');
const E404 = errorEnvelope(404, ['PARTY_NOT_FOUND'], 'Cadastro não encontrado (ou de outra empresa)');
const E409 = errorEnvelope(409, ['PARTY_DOCUMENT_DUPLICATE', 'PARTY_DOCUMENT_UNAVAILABLE', 'PARTY_IN_USE', 'PARTY_IDEMPOTENCY_KEY_REUSED'], 'Documento já cadastrado (PARTY_DOCUMENT_DUPLICATE com details.existingId/existingName só para quem vê o cadastro e o documento inteiro; senão PARTY_DOCUMENT_UNAVAILABLE genérico) ou pessoa em uso');
const E422 = errorEnvelope(422, ['PARTY_ROLE_REQUIRED'], 'A pessoa precisa de ao menos um papel');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi alterado');

// Sem `format: uuid`: id fora do formato responde 404 (como o inexistente), não 400 antes do perfil.
const id = { type: 'object', properties: { id: { type: 'string', description: 'UUID do cadastro' } } } as const;
const roles = { type: 'array', items: { type: 'string', enum: [...PARTY_ROLES] } } as const;

const partyBodyDoc = {
  type: 'object',
  properties: {
    idempotencyKey: { type: 'string', description: '8 a 200 caracteres; repetir a chave devolve o mesmo cadastro (só no POST).' },
    kind: { type: 'string', enum: [...PARTY_KINDS] },
    roles,
    name: { type: 'string' },
    tradeName: { type: 'string' },
    document: { type: 'string', description: 'CPF (pessoa física) ou CNPJ numérico/alfanumérico (jurídica), com ou sem máscara.' },
    stateRegistration: { type: 'string', description: 'Inscrição estadual (ou ISENTO); exige stateRegistrationUf.' },
    stateRegistrationUf: { type: 'string' },
    municipalRegistration: { type: 'string' },
    foreignTaxId: { type: 'string', nullable: true, description: 'NIF do estrangeiro (até 40; só pessoa estrangeira). Nunca junto de foreignTaxIdAbsenceReason.' },
    foreignTaxIdAbsenceReason: { type: 'string', nullable: true, enum: ['0', '1', '2', null], description: 'Motivo de não ter NIF (DPS cNaoNIF): 0 não informado na nota de origem, 1 dispensado, 2 não exigência.' },
    buyerType: { type: 'string', nullable: true, enum: [...BUYER_TYPES, null], description: 'Tipo de comprador (só pessoa jurídica): particular ou o ente público. null = não respondido. Da Reforma em diante, vender para órgão público é recusado enquanto o DZ23 não calcula a redução.' },
    taxpayerIndicator: { type: 'string', enum: [...TAXPAYER_INDICATORS] },
    email: { type: 'string' },
    phone: { type: 'string' },
    mobile: { type: 'string' },
    birthDate: { type: 'string', description: 'AAAA-MM-DD' },
    notes: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    addresses: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Cada endereço: kind, postalCode, street, number, complement, district, city, cityIbge, state, country (ISO 2 letras) e countryBacen (código de país do Banco Central, 4 dígitos, da tabela oficial; 1058 só com BR).' },
    contacts: { type: 'array', items: { type: 'object', additionalProperties: true } },
    creditLimitCents: { type: 'integer', nullable: true, description: 'Centavos inteiros.' },
    paymentTermsDays: { type: 'integer' },
    // F2-C3: nullable — sem isto o AJV converte null em '' e o zod recusa ("limpar" o padrão não funcionava).
    defaultPriceListId: { type: 'string', nullable: true },
    defaultSalespersonId: { type: 'string', nullable: true },
    active: { type: 'boolean' },
  },
} as const;

const security = [{ bearerAuth: [] }];
const tags = ['parties'];

export const listPartiesRouteSchema = {
  tags, security,
  summary: 'Lista clientes, fornecedores ou transportadoras da empresa da sessão',
  description: 'Query: role (customer | supplier | carrier, obrigatório), q (nome, fantasia, documento com ou sem máscara, e-mail, telefone), tag, active, page, pageSize (até 100). '
    + 'Exige view em customers (clientes) ou suppliers (fornecedores e transportadoras); "só os seus" filtra a lista e o total pelo dono. CPF sai mascarado (***.456.789-**) para quem não edita a pessoa.',
  response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403 },
} as const;

export const getPartyRouteSchema = {
  tags, security,
  summary: 'Lê um cadastro de pessoa (com endereços e contatos)',
  params: id,
  response: { 200: ok('O cadastro'), 401: E401, 403: E403, 404: E404 },
} as const;

export const findPartyByDocumentRouteSchema = {
  tags, security,
  summary: 'Procura um cadastro pelo CPF ou CNPJ (para evitar duplicado)',
  description: 'Devolve só { id, name, roles }. Cadastro que quem pergunta não pode ver responde 404, como o inexistente.',
  params: { type: 'object', properties: { document: { type: 'string' } } },
  response: { 200: ok('{ id, name, roles }'), 400: E400, 401: E401, 403: E403, 404: E404 },
} as const;

export const createPartyRouteSchema = {
  tags, security,
  summary: 'Cria cliente, fornecedor e/ou transportadora (idempotente por idempotencyKey)',
  description: 'Exige create nos recursos de TODOS os papéis pedidos. A mesma idempotencyKey (da mesma pessoa, na mesma empresa) devolve o mesmo cadastro.',
  body: partyBodyDoc,
  response: { 201: ok('O cadastro criado'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 503: E503 },
} as const;

export const updatePartyRouteSchema = {
  tags, security,
  summary: 'Altera um cadastro de pessoa (null limpa o campo)',
  description: 'Exige edit nos recursos de TODOS os papéis que a pessoa tem e dos que ganha.',
  params: id,
  body: partyBodyDoc,
  response: { 200: ok('O cadastro alterado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

export const changePartyRolesRouteSchema = {
  tags, security,
  summary: 'Acrescenta ou tira papéis (cliente, fornecedor, transportadora) de uma pessoa',
  params: id,
  body: { type: 'object', properties: { add: roles, remove: roles } },
  response: { 200: ok('O cadastro com os papéis novos'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
} as const;

export const deletePartyRouteSchema = {
  tags, security,
  summary: 'Exclui um cadastro (exclusão lógica); pessoa com vendas: inative',
  params: id,
  response: { 204: { description: 'Excluído', type: 'null' }, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;
