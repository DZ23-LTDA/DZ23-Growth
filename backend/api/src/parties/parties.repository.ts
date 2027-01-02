import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';

import { MAX_MONEY_CENTS, toCents } from '../../../shared/src/money.js';
import { BACEN_BRAZIL, FOREIGN_TAX_ID_ABSENCE_REASONS, FOREIGN_TAX_ID_PATTERN, isBacenCountryCode } from '../../../shared/src/pais-bacen.js';
import { isBuyerType } from '../../../shared/src/public-buyer.js';
import { compactSearchTerm, escapeLikePattern } from '../search/search-text.js';
import { parties, partyAddresses, partyContacts } from './parties.schema.js';
import {
  PARTY_ADDRESS_KINDS,
  PARTY_CREDIT_STATUSES,
  PARTY_KINDS,
  PARTY_PAGE_SIZE_MAX,
  PARTY_ROLES,
  PartiesRepositoryError,
  TAXPAYER_INDICATORS,
} from './parties.types.js';

import type { SQL } from 'drizzle-orm';
import type { ForeignTaxIdAbsenceReason } from '../../../shared/src/pais-bacen.js';
import type { BuyerType } from '../../../shared/src/public-buyer.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PartyAddressRow, PartyContactRow, PartyRow } from './parties.schema.js';
import type {
  PartiesRepository,
  Party,
  PartyAddress,
  PartyAddressKind,
  PartyContact,
  PartyCreditStatus,
  PartyDocument,
  PartyDocumentSearchPolicy,
  PartyEditReach,
  PartyInput,
  PartyKind,
  PartyListQuery,
  PartyListResult,
  PartyPatch,
  PartyRole,
  PartyScope,
  TaxpayerIndicator,
} from './parties.types.js';

/* ------------------------------------------------------------------------------------------------
 * Normalização e validação comuns (banco e memória). Espelham os CHECK da migração: o que passa
 * aqui o banco aceita, e o banco continua recusando o que escapar (defesa em profundidade).
 * ---------------------------------------------------------------------------------------------- */

export type NormalizedPartyAddress = {
  id: string | null; kind: PartyAddressKind; postalCode: string | null; street: string | null; number: string | null;
  complement: string | null; district: string | null; city: string | null; cityIbge: string | null; state: string | null; country: string;
  countryBacen: string | null;
};
export type NormalizedPartyContact = { id: string | null; name: string; role: string | null; email: string | null; phone: string | null; isBilling: boolean };

export type NormalizedParty = {
  id: string | null; kind: PartyKind; roles: PartyRole[]; name: string; tradeName: string | null; document: PartyDocument | null;
  stateRegistration: string | null; stateRegistrationUf: string | null; municipalRegistration: string | null;
  foreignTaxId: string | null; foreignTaxIdAbsenceReason: ForeignTaxIdAbsenceReason | null; buyerType: BuyerType | null;
  taxpayerIndicator: TaxpayerIndicator; email: string | null; phone: string | null; mobile: string | null; birthDate: string | null;
  notes: string | null; tags: string[]; addresses: NormalizedPartyAddress[]; contacts: NormalizedPartyContact[];
  creditLimitCents: number | null; creditStatus: PartyCreditStatus; defaultPriceListId: string | null; defaultSalespersonId: string | null;
  paymentTermsDays: number | null; active: boolean; ownerId: string; importBatchId: string | null; isDemo: boolean;
  retentionUntil: string | null; legacySource: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CPF_FORMAT = /^[0-9]{11}$/u;
const CNPJ_FORMAT = /^[0-9A-Z]{12}[0-9]{2}$/u;
const MAX_TAGS = 50;

function invalid(field: string, message: string): PartiesRepositoryError {
  return new PartiesRepositoryError('PARTY_INVALID', message, { field });
}

function optionalText(value: string | null | undefined, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(field, `Campo ${field} inválido.`);
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if ([...trimmed].length > max) throw invalid(field, `Campo ${field} passa de ${max} caracteres.`);
  return trimmed;
}

function requiredText(value: string | undefined, field: string, max: number): string {
  const text = optionalText(value, field, max);
  if (text === null) throw invalid(field, `Preencha o campo ${field}.`);
  return text;
}

function optionalUuid(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw invalid(field, `Campo ${field} precisa ser um identificador válido.`);
  return value.toLowerCase();
}

function optionalDate(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value) : null;
  const parsed = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!match || !parsed || parsed.toISOString().slice(0, 10) !== value) throw invalid(field, `Campo ${field} precisa ser uma data AAAA-MM-DD.`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw invalid(field, `Valor de ${field} desconhecido.`);
  return value as T;
}

/** Só letras e dígitos, em maiúsculas (CNPJ alfanumérico e CPF com ou sem máscara). */
export function canonicalDocument(document: PartyDocument): PartyDocument {
  const kind = oneOf(document?.kind, ['cpf', 'cnpj'] as const, 'document');
  const value = typeof document.value === 'string' ? document.value.toUpperCase().replace(/[^0-9A-Z]/gu, '') : '';
  if (!(kind === 'cpf' ? CPF_FORMAT : CNPJ_FORMAT).test(value)) throw invalid('document', `${kind.toUpperCase()} fora do formato.`);
  return { kind, value };
}

function normalizeAddress(address: PartyInput['addresses'] extends (infer A)[] | undefined ? A : never, index: number): NormalizedPartyAddress {
  const field = `addresses[${index}]`;
  if (!address || typeof address !== 'object') throw invalid(field, 'Endereço inválido.');
  const country = (optionalText(address.country, `${field}.country`, 2) ?? 'BR').toUpperCase();
  if (!/^[A-Z]{2}$/u.test(country)) throw invalid(`${field}.country`, 'País precisa ser o código de 2 letras (ex.: BR).');
  let postalCode = optionalText(address.postalCode, `${field}.postalCode`, 20);
  if (postalCode !== null && country === 'BR') {
    postalCode = postalCode.replace(/\D/gu, '');
    if (!/^[0-9]{8}$/u.test(postalCode)) throw invalid(`${field}.postalCode`, 'CEP precisa ter 8 dígitos.');
  }
  const cityIbge = optionalText(address.cityIbge, `${field}.cityIbge`, 7);
  if (cityIbge !== null && !/^[0-9]{7}$/u.test(cityIbge)) throw invalid(`${field}.cityIbge`, 'Código IBGE do município tem 7 dígitos.');
  const state = optionalText(address.state, `${field}.state`, 60);
  // F4 (ONB-T16): código BACEN escolhido no cadastro; 1058 (Brasil) só com o país BR e vice-versa. A existência na tabela
  // vigente é conferida no Postgres (`assertBacenCountries`).
  const countryBacen = optionalText(address.countryBacen, `${field}.countryBacen`, 4);
  if (countryBacen !== null && !isBacenCountryCode(countryBacen)) throw invalid(`${field}.countryBacen`, 'Código do país do Banco Central tem 4 dígitos (ex.: 1058).');
  if (countryBacen !== null && (countryBacen === BACEN_BRAZIL) !== (country === 'BR')) {
    throw invalid(`${field}.countryBacen`, 'O código do país do Banco Central não bate com o país do endereço (1058 é o Brasil).');
  }
  return {
    id: optionalUuid(address.id, `${field}.id`),
    kind: oneOf(address.kind, PARTY_ADDRESS_KINDS, `${field}.kind`),
    postalCode,
    street: optionalText(address.street, `${field}.street`, 200),
    number: optionalText(address.number, `${field}.number`, 30),
    complement: optionalText(address.complement, `${field}.complement`, 200),
    district: optionalText(address.district, `${field}.district`, 120),
    city: optionalText(address.city, `${field}.city`, 120),
    cityIbge,
    state: state !== null && country === 'BR' ? state.toUpperCase() : state,
    country,
    countryBacen,
  };
}

/**
 * F4 (ONB-T16): o código BACEN escolhido existe na tabela oficial carregada (`pais_bacen`) e vale hoje. Sem a tabela, recusa
 * (falha fechada): nada é aceito sem a fonte.
 */
async function assertBacenCountries(tx: DatabaseTransaction, addresses: readonly NormalizedPartyAddress[]): Promise<void> {
  for (const [index, address] of addresses.entries()) {
    if (address.countryBacen === null) continue;
    const result = await tx.execute(sql`SELECT 1 FROM public.fiscal_reference_codes
      WHERE code_type = 'pais_bacen' AND code = ${address.countryBacen} AND valid_from <= CURRENT_DATE AND (valid_to IS NULL OR CURRENT_DATE < valid_to) LIMIT 1`);
    if (result.rows.length === 0) {
      throw invalid(`addresses[${index}].countryBacen`, `O código ${address.countryBacen} não está na tabela de países do Banco Central vigente. Escolha o país na lista `
        + '(ou peça para carregar as tabelas fiscais).');
    }
  }
}

function normalizeContact(contact: PartyInput['contacts'] extends (infer C)[] | undefined ? C : never, index: number): NormalizedPartyContact {
  const field = `contacts[${index}]`;
  if (!contact || typeof contact !== 'object') throw invalid(field, 'Contato inválido.');
  return {
    id: optionalUuid(contact.id, `${field}.id`),
    name: requiredText(contact.name, `${field}.name`, 200),
    role: optionalText(contact.role, `${field}.role`, 120),
    email: optionalText(contact.email, `${field}.email`, 320),
    phone: optionalText(contact.phone, `${field}.phone`, 40),
    isBilling: contact.isBilling === true,
  };
}

/** Valida e normaliza a entrada inteira (criação, ou o estado final de uma alteração). */
export function normalizePartyInput(input: PartyInput, actorId: string): NormalizedParty {
  if (!input || typeof input !== 'object') throw invalid('party', 'Cadastro inválido.');
  const kind = oneOf(input.kind, PARTY_KINDS, 'kind');
  if (!Array.isArray(input.roles)) throw invalid('roles', 'Informe ao menos um papel: cliente, fornecedor ou transportadora.');
  const roleSet = new Set<string>(input.roles);
  for (const role of roleSet) oneOf(role, PARTY_ROLES, 'roles');
  const roles = PARTY_ROLES.filter((role) => roleSet.has(role));
  if (roles.length === 0) throw invalid('roles', 'Informe ao menos um papel: cliente, fornecedor ou transportadora.');

  const document = input.document === undefined || input.document === null ? null : canonicalDocument(input.document);
  if (document && !((kind === 'pf' && document.kind === 'cpf') || (kind === 'pj' && document.kind === 'cnpj'))) {
    throw invalid('document', kind === 'estrangeiro'
      ? 'Pessoa estrangeira não leva CPF nem CNPJ.'
      : `Pessoa ${kind === 'pf' ? 'física usa CPF' : 'jurídica usa CNPJ'}.`);
  }

  // F4 (ONB-T16): NIF do estrangeiro OU o motivo de não ter (DPS: NIF | cNaoNIF); só pessoa estrangeira.
  const foreignTaxId = optionalText(input.foreignTaxId, 'foreignTaxId', 40);
  if (foreignTaxId !== null && !FOREIGN_TAX_ID_PATTERN.test(foreignTaxId)) {
    throw invalid('foreignTaxId', 'NIF do estrangeiro: até 40 letras, dígitos, ponto, dois-pontos, barra, hífen ou espaço.');
  }
  const absence = input.foreignTaxIdAbsenceReason ?? null;
  if (absence !== null && !(FOREIGN_TAX_ID_ABSENCE_REASONS as readonly string[]).includes(absence)) {
    throw invalid('foreignTaxIdAbsenceReason', 'Motivo de não ter NIF: 0 (não informado na nota de origem), 1 (dispensado) ou 2 (não exigência).');
  }
  if (foreignTaxId !== null && absence !== null) throw invalid('foreignTaxIdAbsenceReason', 'Informe o NIF ou o motivo de não ter, não os dois.');
  if ((foreignTaxId !== null || absence !== null) && kind !== 'estrangeiro') {
    throw invalid(foreignTaxId !== null ? 'foreignTaxId' : 'foreignTaxIdAbsenceReason', 'NIF (ou o motivo de não ter) é só de pessoa estrangeira.');
  }

  const buyerType = input.buyerType ?? null;
  if (buyerType !== null && !isBuyerType(buyerType)) throw invalid('buyerType', 'Tipo de comprador inválido. Escolha particular ou o ente público.');
  if (buyerType !== null && kind !== 'pj') throw invalid('buyerType', 'Tipo de comprador é só de pessoa jurídica.');

  const uf = optionalText(input.stateRegistrationUf, 'stateRegistrationUf', 2)?.toUpperCase() ?? null;
  if (uf !== null && !/^[A-Z]{2}$/u.test(uf)) throw invalid('stateRegistrationUf', 'UF precisa ter 2 letras.');

  const tags = [...new Set((input.tags ?? []).map((tag, index) => optionalText(tag, `tags[${index}]`, 60)).filter((tag): tag is string => tag !== null))];
  if (tags.length > MAX_TAGS) throw invalid('tags', `No máximo ${MAX_TAGS} etiquetas.`);

  const creditLimitCents = input.creditLimitCents ?? null;
  if (creditLimitCents !== null && (!Number.isSafeInteger(creditLimitCents) || creditLimitCents < 0 || creditLimitCents > MAX_MONEY_CENTS)) {
    throw invalid('creditLimitCents', 'Limite de crédito precisa ser um valor em centavos, zero ou positivo.');
  }
  const paymentTermsDays = input.paymentTermsDays ?? null;
  if (paymentTermsDays !== null && (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0 || paymentTermsDays > 3650)) {
    throw invalid('paymentTermsDays', 'Prazo de pagamento entre 0 e 3650 dias.');
  }

  return {
    id: optionalUuid(input.id, 'id'),
    kind,
    roles,
    name: requiredText(input.name, 'name', 300),
    tradeName: optionalText(input.tradeName, 'tradeName', 300),
    document,
    stateRegistration: optionalText(input.stateRegistration, 'stateRegistration', 30),
    stateRegistrationUf: uf,
    municipalRegistration: optionalText(input.municipalRegistration, 'municipalRegistration', 30),
    foreignTaxId,
    foreignTaxIdAbsenceReason: absence,
    buyerType,
    taxpayerIndicator: oneOf(input.taxpayerIndicator ?? 'nao_contribuinte', TAXPAYER_INDICATORS, 'taxpayerIndicator'),
    email: optionalText(input.email, 'email', 320),
    phone: optionalText(input.phone, 'phone', 40),
    mobile: optionalText(input.mobile, 'mobile', 40),
    birthDate: optionalDate(input.birthDate, 'birthDate'),
    notes: optionalText(input.notes, 'notes', 10_000),
    tags,
    addresses: (input.addresses ?? []).map(normalizeAddress),
    contacts: (input.contacts ?? []).map(normalizeContact),
    creditLimitCents,
    creditStatus: oneOf(input.creditStatus ?? 'sem_consulta', PARTY_CREDIT_STATUSES, 'creditStatus'),
    defaultPriceListId: optionalUuid(input.defaultPriceListId, 'defaultPriceListId'),
    defaultSalespersonId: optionalUuid(input.defaultSalespersonId, 'defaultSalespersonId'),
    paymentTermsDays,
    active: input.active ?? true,
    ownerId: requiredText(input.ownerId ?? actorId, 'ownerId', 200),
    importBatchId: optionalUuid(input.importBatchId, 'importBatchId'),
    isDemo: input.isDemo === true,
    retentionUntil: optionalDate(input.retentionUntil, 'retentionUntil'),
    legacySource: optionalText(input.legacySource, 'legacySource', 200),
  };
}

/** Estado final de uma alteração: a pessoa atual com o patch por cima (`null` limpa o campo). */
export function mergePartyPatch(current: Party, patch: PartyPatch): PartyInput {
  const base: Record<string, unknown> = {
    kind: current.kind,
    roles: current.roles,
    name: current.name,
    tradeName: current.tradeName,
    document: current.document,
    stateRegistration: current.stateRegistration,
    stateRegistrationUf: current.stateRegistrationUf,
    municipalRegistration: current.municipalRegistration,
    foreignTaxId: current.foreignTaxId,
    foreignTaxIdAbsenceReason: current.foreignTaxIdAbsenceReason,
    buyerType: current.buyerType,
    taxpayerIndicator: current.taxpayerIndicator,
    email: current.email,
    phone: current.phone,
    mobile: current.mobile,
    birthDate: current.birthDate,
    notes: current.notes,
    tags: current.tags,
    addresses: current.addresses,
    contacts: current.contacts,
    creditLimitCents: current.creditLimitCents,
    creditStatus: current.creditStatus,
    defaultPriceListId: current.defaultPriceListId,
    defaultSalespersonId: current.defaultSalespersonId,
    paymentTermsDays: current.paymentTermsDays,
    active: current.active,
    ownerId: current.ownerId,
  };
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    merged[key] = value === null && key !== 'creditLimitCents' ? undefined : value;
  }
  return merged as unknown as PartyInput;
}

/* ------------------------------------------------------------------------------------------------
 * Texto de busca: a MESMA regra de dz23_private.party_search_text (migração). A memória usa esta
 * função; o banco calcula pela dele, e a integração confere que as duas dão igual.
 * ---------------------------------------------------------------------------------------------- */

export function normalizePartySearchTerm(value: string | null | undefined): string {
  return (value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function compactForSearch(value: string | null | undefined): string {
  return normalizePartySearchTerm(value).replace(/[^0-9a-z]/gu, '');
}

export function maskPartyDocument(document: PartyDocument): string {
  const value = document.value;
  return document.kind === 'cpf'
    ? `${value.slice(0, 3)}.${value.slice(3, 6)}.${value.slice(6, 9)}-${value.slice(9, 11)}`
    : `${value.slice(0, 2)}.${value.slice(2, 5)}.${value.slice(5, 8)}/${value.slice(8, 12)}-${value.slice(12, 14)}`;
}

export type PartySearchSource = {
  name: string;
  tradeName?: string | null;
  document?: PartyDocument | null;
  email?: string | null;
  phone?: string | null;
  mobile?: string | null;
};

export function buildPartySearchText(source: PartySearchSource): string {
  const parts = [source.name, source.tradeName, source.email, source.phone, source.mobile, source.document ? maskPartyDocument(source.document) : null]
    .filter((part): part is string => part !== null && part !== undefined);
  const pieces = [
    normalizePartySearchTerm(parts.join(' ')),
    compactForSearch(source.document?.value),
    compactForSearch(source.phone),
    compactForSearch(source.mobile),
  ].filter((piece) => piece !== '');
  return [...pieces.join(' ')].slice(0, 4000).join('');
}

/** Termo pronto para o LIKE (curingas escapados) e a forma compacta (documento/telefone com máscara). */
export function partySearchPatterns(search: string | undefined): { term: string; compact: string | null } | null {
  const trimmed = search?.trim().replace(/\s+/gu, ' ') ?? '';
  if (trimmed === '') return null;
  return { term: escapeLikePattern(trimmed), compact: compactSearchTerm(trimmed) };
}

/**
 * F2-FIX2 (LGPD): o documento da pessoa pode casar na busca de quem pesquisa? CNPJ (e pessoa sem
 * documento): sim. CPF: só se quem pesquisa EDITA a pessoa — o mesmo critério que decide a máscara
 * (`shouldMaskPartyDocument`): `edit` em todos os recursos dos papéis, com "só os seus" valendo só
 * para o próprio dono. Sem papel nenhum (o banco recusa): não.
 */
export function partyDocumentSearchAllowed(policy: PartyDocumentSearchPolicy | undefined, party: Pick<Party, 'roles' | 'ownerId' | 'document'>): boolean {
  if (policy === undefined || party.document?.kind !== 'cpf') return true;
  if (party.roles.length === 0) return false;
  const reaches = (reach: PartyEditReach) => reach === 'all' || (reach === 'own' && party.ownerId === policy.actorId);
  if (party.roles.includes('customer') && !reaches(policy.customers)) return false;
  if ((party.roles.includes('supplier') || party.roles.includes('carrier')) && !reaches(policy.suppliers)) return false;
  return true;
}

/** Texto de busca SEM o documento (nome, fantasia, e-mail, telefones): o que vale para quem não vê o CPF. */
export function buildPartySearchTextWithoutDocument(source: PartySearchSource): string {
  return buildPartySearchText({ ...source, document: null });
}

/** O mesmo `partyDocumentSearchAllowed` em SQL, sobre as colunas da linha (o ator vai como parâmetro). */
function documentSearchAllowedSql(policy: PartyDocumentSearchPolicy): SQL {
  const reach = (value: PartyEditReach): SQL => (value === 'all' ? sql`true` : value === 'own' ? sql`${parties.ownerId} = ${policy.actorId}` : sql`false`);
  return sql`(${parties.documentKind} IS DISTINCT FROM 'cpf' OR (
    pg_catalog.cardinality(${parties.roles}) > 0
    AND (NOT ('customer' = ANY(${parties.roles})) OR ${reach(policy.customers)})
    AND (NOT (${parties.roles} && ARRAY['supplier', 'carrier']::text[]) OR ${reach(policy.suppliers)})
  ))`;
}

/**
 * Texto de busca sem o documento, em SQL: a mesma regra de `dz23_private.party_search_text` com o
 * documento nulo (só funções que o dz23_app pode executar: search_normalize e search_compact).
 */
const PARTY_SEARCH_TEXT_WITHOUT_DOCUMENT = sql`pg_catalog.left(pg_catalog.concat_ws(' ',
  NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ', ${parties.name}, ${parties.tradeName}, ${parties.email}, ${parties.phone}, ${parties.mobile})), ''),
  NULLIF(dz23_private.search_compact(${parties.phone}), ''),
  NULLIF(dz23_private.search_compact(${parties.mobile}), '')), 4000)`;

/* ------------------------------------------------------------------------------------------------
 * Dinheiro: numeric(14,2) no banco, centavos inteiros no código (sem float).
 * ---------------------------------------------------------------------------------------------- */

export function numericToCents(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return toCents(value);
}

export function centsToNumeric(cents: number | null | undefined): string | null {
  if (cents === null || cents === undefined) return null;
  if (!Number.isSafeInteger(cents)) throw new Error('MONEY_CENTS_NOT_INTEGER');
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.trunc(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

/**
 * Ordem da lista: nome normalizado (sem acento, minúsculo) em ordem de código de ponto, depois o nome
 * e o id — a mesma da memória, independente da collation do servidor.
 */
const PARTY_LIST_ORDER = [
  sql`dz23_private.search_normalize(${parties.name}) COLLATE "C"`,
  sql`${parties.name} COLLATE "C"`,
  asc(parties.id),
];

export function clampPage(query: PartyListQuery): { page: number; pageSize: number; offset: number } {
  const page = Number.isInteger(query.page) && query.page > 0 ? query.page : 1;
  const pageSize = Number.isInteger(query.pageSize) && query.pageSize > 0 ? Math.min(query.pageSize, PARTY_PAGE_SIZE_MAX) : 20;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres (Drizzle)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Tabelas que apontam para a pessoa; as que ainda não existem (fases seguintes) são puladas.
 * F2-FIX17: inclui os títulos do Financeiro — pessoa só com título manual também está em uso.
 * F3-C4: o título é o do RAZÃO (`fin_documents.party_id`, a receber ou a pagar, qualquer situação: o
 * título cancelado ou pago continua apontando a pessoa), não mais o JSON antigo de workspace_records.
 */
export const PARTY_REFERENCE_SOURCES = [
  { table: 'sales_documents', column: 'party_id' },
  { table: 'sales_contracts', column: 'party_id' },
  { table: 'crm_opportunities', column: 'party_id' },
  { table: 'fin_documents', column: 'party_id' },
] as const;

type PgErrorLike = { code?: string; constraint?: string; message?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

function iso(value: Date | string | null): string | undefined {
  if (value === null) return undefined;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function present<T>(value: T | null): T | undefined {
  return value === null ? undefined : value;
}

function toAddress(row: PartyAddressRow): PartyAddress {
  return dropUndefined<PartyAddress>({
    id: row.id,
    kind: row.kind,
    postalCode: present(row.postalCode),
    street: present(row.street),
    number: present(row.number),
    complement: present(row.complement),
    district: present(row.district),
    city: present(row.city),
    cityIbge: present(row.cityIbge),
    state: present(row.state),
    country: row.country,
    countryBacen: present(row.countryBacen),
  });
}

function toContact(row: PartyContactRow): PartyContact {
  return dropUndefined<PartyContact>({
    id: row.id,
    name: row.name,
    role: present(row.role),
    email: present(row.email),
    phone: present(row.phone),
    isBilling: row.isBilling,
  });
}

function toParty(row: PartyRow, addresses: PartyAddressRow[], contacts: PartyContactRow[]): Party {
  return dropUndefined<Party>({
    id: row.id,
    kind: row.kind,
    roles: [...row.roles],
    name: row.name,
    tradeName: present(row.tradeName),
    document: row.documentKind && row.documentValue ? { kind: row.documentKind, value: row.documentValue } : undefined,
    stateRegistration: present(row.stateRegistration),
    stateRegistrationUf: present(row.stateRegistrationUf),
    municipalRegistration: present(row.municipalRegistration),
    foreignTaxId: present(row.foreignTaxId),
    foreignTaxIdAbsenceReason: present(row.foreignTaxIdAbsenceReason),
    buyerType: present(row.buyerType),
    taxpayerIndicator: row.taxpayerIndicator,
    email: present(row.email),
    phone: present(row.phone),
    mobile: present(row.mobile),
    birthDate: present(row.birthDate),
    notes: present(row.notes),
    tags: [...row.tags],
    addresses: addresses.map(toAddress),
    contacts: contacts.map(toContact),
    creditLimitCents: numericToCents(row.creditLimit),
    creditStatus: row.creditStatus,
    defaultPriceListId: present(row.defaultPriceListId),
    defaultSalespersonId: present(row.defaultSalespersonId),
    paymentTermsDays: present(row.paymentTermsDays),
    active: row.active,
    ownerId: row.ownerId,
    importBatchId: present(row.importBatchId),
    isDemo: row.isDemo,
    anonymizedAt: iso(row.anonymizedAt),
    retentionUntil: present(row.retentionUntil),
    createdAt: iso(row.createdAt)!,
    updatedAt: iso(row.updatedAt)!,
  });
}

/** Tira chaves com undefined: a pessoa lida do banco e da memória fica idêntica em toEqual. */
export function dropUndefined<T extends object>(value: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

function partyColumns(party: NormalizedParty, actorId: string) {
  return {
    kind: party.kind,
    roles: party.roles,
    name: party.name,
    tradeName: party.tradeName,
    documentKind: party.document?.kind ?? null,
    documentValue: party.document?.value ?? null,
    stateRegistration: party.stateRegistration,
    stateRegistrationUf: party.stateRegistrationUf,
    municipalRegistration: party.municipalRegistration,
    foreignTaxId: party.foreignTaxId,
    foreignTaxIdAbsenceReason: party.foreignTaxIdAbsenceReason,
    buyerType: party.buyerType,
    taxpayerIndicator: party.taxpayerIndicator,
    email: party.email,
    phone: party.phone,
    mobile: party.mobile,
    birthDate: party.birthDate,
    notes: party.notes,
    tags: party.tags,
    creditLimit: centsToNumeric(party.creditLimitCents),
    creditStatus: party.creditStatus,
    defaultPriceListId: party.defaultPriceListId,
    defaultSalespersonId: party.defaultSalespersonId,
    paymentTermsDays: party.paymentTermsDays,
    active: party.active,
    ownerId: party.ownerId,
    updatedBy: actorId,
  };
}

/**
 * Leituras: transação própria em withTenantScope (o RLS por empresa decide; as condições de
 * tenant/empresa na consulta são redundantes de propósito). Escritas: na transação de quem chama,
 * que já está no escopo da empresa; a escrita que bate no índice de documento roda num savepoint,
 * e o perdedor de uma corrida recebe PARTY_DOCUMENT_DUPLICATE com o id de quem ficou.
 */
export class DrizzlePartiesRepository implements PartiesRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  async list(scope: PartyScope, query: PartyListQuery): Promise<PartyListResult> {
    const { pageSize, offset } = clampPage(query);
    const patterns = partySearchPatterns(query.search);
    return this.database.withTenantScope(scope, async (tx) => {
      const conditions: SQL[] = [this.alive(scope)];
      if (query.roles && query.roles.length > 0) {
        const roles = PARTY_ROLES.filter((role) => query.roles!.includes(role));
        conditions.push(sql`${parties.roles} && ${sql.param(roles)}::text[]`);
      }
      if (query.tag !== undefined && query.tag.trim() !== '') conditions.push(sql`${parties.tags} @> ARRAY[${query.tag.trim()}]::text[]`);
      if (query.active !== undefined) conditions.push(eq(parties.active, query.active));
      if (query.ownerId !== undefined) conditions.push(eq(parties.ownerId, query.ownerId));
      if (patterns) {
        const normalized = await tx.execute(sql`SELECT dz23_private.search_normalize(${patterns.term}) AS term`);
        const term = (normalized.rows[0] as { term?: unknown } | undefined)?.term;
        if (typeof term !== 'string' || term === '') return { items: [], total: 0 };
        const matches = (text: SQL | typeof parties.searchText): SQL => (patterns.compact
          ? sql`(${text} LIKE ${`%${term}%`} OR ${text} LIKE ${`%${patterns.compact}%`})`
          : sql`${text} LIKE ${`%${term}%`}`);
        // O índice (trigrama em search_text) filtra; para quem não vê o CPF da linha, a mesma busca
        // precisa casar também no texto SEM o documento (F2-FIX2: a máscara não vira oráculo).
        conditions.push(matches(parties.searchText));
        if (query.documentSearch !== undefined) {
          conditions.push(sql`(${documentSearchAllowedSql(query.documentSearch)} OR ${matches(PARTY_SEARCH_TEXT_WITHOUT_DOCUMENT)})`);
        }
      }
      const where = and(...conditions);
      const [totalRow] = await tx.select({ total: count() }).from(parties).where(where);
      const rows = await tx.select().from(parties).where(where).orderBy(...PARTY_LIST_ORDER).limit(pageSize).offset(offset);
      return { items: await this.hydrate(tx, scope, rows), total: Number(totalRow?.total ?? 0) };
    });
  }

  async get(scope: PartyScope, id: string): Promise<Party | null> {
    if (!UUID.test(id)) return null;
    return this.database.withTenantScope(scope, (tx) => this.readAlive(tx, scope, id, false));
  }

  async namesOf(scope: PartyScope, ids: readonly string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
    if (wanted.length === 0) return new Map();
    return this.database.withTenantScope(scope, async (tx) => new Map((await tx.select({ id: parties.id, name: parties.name }).from(parties)
      .where(and(eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), inArray(parties.id, wanted), isNull(parties.deletedAt))))
      .map((row) => [row.id, row.name])));
  }

  async findByDocument(scope: PartyScope, document: PartyDocument): Promise<Party | null> {
    let canonical: PartyDocument;
    try {
      canonical = canonicalDocument(document);
    } catch {
      return null;
    }
    return this.database.withTenantScope(scope, (tx) => this.findAliveByDocument(tx, scope, canonical));
  }

  async create(tx: DatabaseTransaction, scope: PartyScope, input: PartyInput, actorId: string): Promise<Party> {
    const party = normalizePartyInput(input, actorId);
    const row = await this.guardDocument(tx, scope, party.document, async (savepoint) => {
      const [inserted] = await savepoint.insert(parties).values({
        ...(party.id ? { id: party.id } : {}),
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        ...partyColumns(party, actorId),
        importBatchId: party.importBatchId,
        isDemo: party.isDemo,
        retentionUntil: party.retentionUntil,
        legacySource: party.legacySource,
        createdBy: actorId,
      }).returning();
      return inserted!;
    });
    await this.writeChildren(tx, scope, row.id, party, actorId);
    return (await this.readAlive(tx, scope, row.id, false))!;
  }

  async update(tx: DatabaseTransaction, scope: PartyScope, id: string, patch: PartyPatch, actorId: string): Promise<{ before: Party; after: Party }> {
    const before = UUID.test(id) ? await this.readAlive(tx, scope, id, true) : null;
    if (!before) throw notFound();
    const party = normalizePartyInput(mergePartyPatch(before, patch), actorId);
    await this.guardDocument(tx, scope, party.document, async (savepoint) => {
      await savepoint.update(parties).set(partyColumns(party, actorId)).where(and(partyById(scope, id), isNull(parties.deletedAt)));
      return null;
    }, id);
    if (patch.addresses !== undefined || patch.contacts !== undefined) {
      if (patch.addresses !== undefined) await tx.delete(partyAddresses).where(partyChildrenOf(partyAddresses, scope, id));
      if (patch.contacts !== undefined) await tx.delete(partyContacts).where(partyChildrenOf(partyContacts, scope, id));
      await this.writeChildren(tx, scope, id, {
        ...party,
        addresses: patch.addresses !== undefined ? party.addresses : [],
        contacts: patch.contacts !== undefined ? party.contacts : [],
      }, actorId);
    }
    const after = (await this.readAlive(tx, scope, id, false))!;
    return { before, after };
  }

  async softDelete(tx: DatabaseTransaction, scope: PartyScope, id: string, actorId: string): Promise<void> {
    if (!UUID.test(id)) throw notFound();
    let deleted: Array<{ id: string }>;
    try {
      deleted = await tx.update(parties)
        .set({ deletedAt: sql`pg_catalog.now()`, updatedBy: actorId })
        .where(and(partyById(scope, id), isNull(parties.deletedAt)))
        .returning({ id: parties.id });
    } catch (error) {
      // F2-FIX15: o gatilho trg_parties_delete_guard recusa pessoa com venda, contrato ou oportunidade
      // viva (corrida com a conferência da API, ou o desfazer da importação): erro de domínio, não 500.
      const failure = pgError(error);
      if (failure?.code === '23503' && failure.message === 'PARTY_IN_USE') {
        throw new PartiesRepositoryError('PARTY_IN_USE', 'Esta pessoa tem vendas. Inative em vez de excluir.');
      }
      throw error;
    }
    if (deleted.length === 0) throw notFound();
  }

  async isReferenced(scope: PartyScope, id: string, transaction?: DatabaseTransaction): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const run = <T>(work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> => (transaction ? work(transaction) : this.database.withTenantScope(scope, work));
    return run(async (tx) => {
      const available = await tx.execute(sql`
        SELECT c.relname AS table_name
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
          JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
         WHERE (c.relname, a.attname) IN (${sql.join(PARTY_REFERENCE_SOURCES.map((source) => sql`(${source.table}, ${source.column})`), sql`, `)})
           AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
      `);
      const tables = new Set((available.rows as Array<{ table_name: string }>).map((row) => row.table_name));
      const sources = PARTY_REFERENCE_SOURCES.filter((source) => tables.has(source.table));
      if (sources.length === 0) return false;
      if (transaction) {
        // F2-FIX17: na transação de quem chama (exclusão pela tela ou desfazer importação), a pessoa fica
        // travada (FOR UPDATE) antes da conferência: venda nova para ela espera e, depois, vê a exclusão.
        await tx.execute(sql`
          SELECT 1 FROM public.parties
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
           FOR UPDATE
        `);
      }
      // Nomes vêm da lista fixa acima (nunca da requisição); o RLS de cada tabela restringe à empresa.
      const probes = sources.map((source) => sql`SELECT 1 FROM public.${sql.identifier(source.table)} WHERE ${sql.identifier(source.column)} = ${id}::uuid`);
      const found = await tx.execute(sql`SELECT EXISTS (${sql.join(probes, sql` UNION ALL `)}) AS referenced`);
      return (found.rows[0] as { referenced?: boolean } | undefined)?.referenced === true;
    });
  }

  private alive(scope: PartyScope): SQL {
    return and(eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), isNull(parties.deletedAt))!;
  }

  private async findAliveByDocument(tx: DatabaseTransaction, scope: PartyScope, document: PartyDocument): Promise<Party | null> {
    const [row] = await tx.select().from(parties)
      .where(and(this.alive(scope), eq(parties.documentValue, document.value), isNull(parties.anonymizedAt)))
      .limit(1);
    if (!row) return null;
    return (await this.hydrate(tx, scope, [row]))[0] ?? null;
  }

  private async readAlive(tx: DatabaseTransaction, scope: PartyScope, id: string, forUpdate: boolean): Promise<Party | null> {
    const query = tx.select().from(parties).where(and(partyById(scope, id), isNull(parties.deletedAt))).limit(1);
    const [row] = forUpdate ? await query.for('update') : await query;
    if (!row) return null;
    return (await this.hydrate(tx, scope, [row]))[0] ?? null;
  }

  private async hydrate(tx: DatabaseTransaction, scope: PartyScope, rows: PartyRow[]): Promise<Party[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const [addresses, contacts] = await Promise.all([
      tx.select().from(partyAddresses)
        .where(and(eq(partyAddresses.tenantId, scope.tenantId), eq(partyAddresses.companyId, scope.companyId), sql`${partyAddresses.partyId} = ANY(${sql.param(ids)}::uuid[])`, isNull(partyAddresses.deletedAt)))
        .orderBy(asc(partyAddresses.position), asc(partyAddresses.createdAt), asc(partyAddresses.id)),
      tx.select().from(partyContacts)
        .where(and(eq(partyContacts.tenantId, scope.tenantId), eq(partyContacts.companyId, scope.companyId), sql`${partyContacts.partyId} = ANY(${sql.param(ids)}::uuid[])`, isNull(partyContacts.deletedAt)))
        .orderBy(asc(partyContacts.position), asc(partyContacts.createdAt), asc(partyContacts.id)),
    ]);
    return rows.map((row) => toParty(
      row,
      addresses.filter((address) => address.partyId === row.id),
      contacts.filter((contact) => contact.partyId === row.id),
    ));
  }

  private async writeChildren(tx: DatabaseTransaction, scope: PartyScope, partyId: string, party: NormalizedParty, actorId: string): Promise<void> {
    await assertBacenCountries(tx, party.addresses);
    if (party.addresses.length > 0) {
      await tx.insert(partyAddresses).values(party.addresses.map((address, position) => ({
        ...(address.id ? { id: address.id } : {}),
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        partyId,
        kind: address.kind,
        postalCode: address.postalCode,
        street: address.street,
        number: address.number,
        complement: address.complement,
        district: address.district,
        city: address.city,
        cityIbge: address.cityIbge,
        state: address.state,
        country: address.country,
        countryBacen: address.countryBacen,
        position,
        createdBy: actorId,
        updatedBy: actorId,
      })));
    }
    if (party.contacts.length > 0) {
      await tx.insert(partyContacts).values(party.contacts.map((contact, position) => ({
        ...(contact.id ? { id: contact.id } : {}),
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        partyId,
        name: contact.name,
        role: contact.role,
        email: contact.email,
        phone: contact.phone,
        isBilling: contact.isBilling,
        position,
        createdBy: actorId,
        updatedBy: actorId,
      })));
    }
  }

  /**
   * Roda a escrita num savepoint: se bater no índice único do documento, volta ao savepoint (a
   * transação de quem chama continua utilizável) e devolve PARTY_DOCUMENT_DUPLICATE com o id da
   * pessoa viva que tem o documento. Id repetido vira PARTY_ID_CONFLICT.
   */
  private async guardDocument<T>(
    tx: DatabaseTransaction,
    scope: PartyScope,
    document: PartyDocument | null,
    write: (savepoint: DatabaseTransaction) => Promise<T>,
    selfId?: string,
  ): Promise<T> {
    if (document) {
      const existing = await this.findAliveByDocument(tx, scope, document);
      if (existing && existing.id !== selfId) throw duplicate(existing.id);
    }
    try {
      return await tx.transaction((savepoint) => write(savepoint));
    } catch (error) {
      const pg = pgError(error);
      if (pg?.code === '23505' && pg.constraint === 'parties_document_unique_idx' && document) {
        const existing = await this.findAliveByDocument(tx, scope, document);
        throw duplicate(existing?.id);
      }
      if (pg?.code === '23505' && (pg.constraint === 'parties_pkey' || pg.constraint === 'parties_tenant_company_id_key')) {
        throw new PartiesRepositoryError('PARTY_ID_CONFLICT', 'Já existe um cadastro com este identificador.');
      }
      // F2-C3 (000950): FK composta dos padrões — inexistente ou de outra empresa.
      if (pg?.code === '23503' && pg.constraint === 'parties_default_price_list_fkey') {
        throw new PartiesRepositoryError('PARTY_INVALID', 'Tabela de preço padrão não encontrada nesta empresa.', { field: 'defaultPriceListId' });
      }
      if (pg?.code === '23503' && pg.constraint === 'parties_default_salesperson_fkey') {
        throw new PartiesRepositoryError('PARTY_INVALID', 'Vendedor padrão não encontrado nesta empresa.', { field: 'defaultSalespersonId' });
      }
      throw error;
    }
  }
}

/** Funções de módulo (não métodos) para a varredura de tenant-mutation-inventory reconhecer o escopo. */
function partyById(scope: PartyScope, id: string): SQL {
  return and(eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), eq(parties.id, id))!;
}

function partyChildrenOf(table: typeof partyAddresses | typeof partyContacts, scope: PartyScope, partyId: string): SQL {
  return and(eq(table.tenantId, scope.tenantId), eq(table.companyId, scope.companyId), eq(table.partyId, partyId))!;
}

function notFound(): PartiesRepositoryError {
  return new PartiesRepositoryError('PARTY_NOT_FOUND', 'Cadastro não encontrado.');
}

export function duplicate(existingId: string | undefined): PartiesRepositoryError {
  return new PartiesRepositoryError(
    'PARTY_DOCUMENT_DUPLICATE',
    'Já existe um cadastro com este documento. Abra o cadastro existente.',
    existingId === undefined ? {} : { existingId },
  );
}
