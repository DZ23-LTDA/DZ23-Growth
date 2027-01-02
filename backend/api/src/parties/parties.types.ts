/**
 * F2-B1: pessoas (clientes, fornecedores e transportadoras) num cadastro só, com papéis.
 * Tabelas `parties`, `party_addresses` e `party_contacts` (migração 20261202000400_f2_pessoas.sql).
 *
 * Contrato do repositório: leituras abrem a própria transação no escopo da empresa (o RLS decide);
 * escritas rodam na transação de quem chama (`tx`), para a auditoria e a mudança confirmarem ou
 * desfazerem juntas. Validação de dígito do CPF/CNPJ e da inscrição estadual é da API (B3, com A4);
 * o repositório só garante o formato que o banco também garante.
 */

import type { ForeignTaxIdAbsenceReason } from '../../../shared/src/pais-bacen.js';
import type { BuyerType } from '../../../shared/src/public-buyer.js';

export const PARTY_KINDS = ['pf', 'pj', 'estrangeiro'] as const;
export type PartyKind = (typeof PARTY_KINDS)[number];

export const PARTY_ROLES = ['customer', 'supplier', 'carrier'] as const;
export type PartyRole = (typeof PARTY_ROLES)[number];

/** indIEDest da NF-e. */
export const TAXPAYER_INDICATORS = ['contribuinte', 'isento', 'nao_contribuinte'] as const;
export type TaxpayerIndicator = (typeof TAXPAYER_INDICATORS)[number];

export const PARTY_CREDIT_STATUSES = ['sem_consulta', 'ok', 'atencao', 'bloqueado'] as const;
export type PartyCreditStatus = (typeof PARTY_CREDIT_STATUSES)[number];

export const PARTY_ADDRESS_KINDS = ['principal', 'cobranca', 'entrega'] as const;
export type PartyAddressKind = (typeof PARTY_ADDRESS_KINDS)[number];

export const PARTY_DOCUMENT_KINDS = ['cpf', 'cnpj'] as const;
export type PartyDocumentKind = (typeof PARTY_DOCUMENT_KINDS)[number];

export type PartyScope = { tenantId: string; companyId: string };

/** Documento já normalizado: CPF com 11 dígitos; CNPJ com 12 letras/dígitos maiúsculos + 2 dígitos. */
export interface PartyDocument { kind: PartyDocumentKind; value: string }

export interface PartyAddress {
  id: string;
  kind: PartyAddressKind;
  postalCode?: string;
  street?: string;
  number?: string;
  complement?: string;
  district?: string;
  city?: string;
  cityIbge?: string;
  state?: string;
  /** ISO 3166-1 alfa-2; 'BR' por padrão. */
  country: string;
  /**
   * F4 (ONB-T16): código de país do Banco Central (cPais da NF-e, 4 dígitos, tabela `pais_bacen`), ESCOLHIDO no cadastro (não há
   * de-para oficial ISO2 → BACEN). 1058 só com o país BR.
   */
  countryBacen?: string;
}

export interface PartyContact { id: string; name: string; role?: string; email?: string; phone?: string; isBilling: boolean }

export interface Party {
  id: string;
  kind: PartyKind;
  roles: PartyRole[];
  name: string;
  tradeName?: string;
  document?: PartyDocument;
  stateRegistration?: string;
  stateRegistrationUf?: string;
  municipalRegistration?: string;
  /** F4 (ONB-T16): NIF do estrangeiro (só pessoa `estrangeiro`; DPS: NIF; NF-e: idEstrangeiro). Nunca junto do motivo. */
  foreignTaxId?: string;
  /** F4 (ONB-T16): motivo de não ter o NIF (DPS cNaoNIF): 0 não informado na nota de origem, 1 dispensado, 2 não exigência. */
  foreignTaxIdAbsenceReason?: ForeignTaxIdAbsenceReason;
  /** R27: órgão público (de qual ente) ou particular; ausente = ninguém respondeu. Só pessoa jurídica. */
  buyerType?: BuyerType;
  taxpayerIndicator: TaxpayerIndicator;
  email?: string;
  phone?: string;
  mobile?: string;
  /** AAAA-MM-DD. */
  birthDate?: string;
  notes?: string;
  tags: string[];
  addresses: PartyAddress[];
  contacts: PartyContact[];
  /** Centavos inteiros; null = sem limite definido. */
  creditLimitCents: number | null;
  creditStatus: PartyCreditStatus;
  defaultPriceListId?: string;
  defaultSalespersonId?: string;
  paymentTermsDays?: number;
  active: boolean;
  ownerId: string;
  importBatchId?: string;
  isDemo: boolean;
  anonymizedAt?: string;
  /** AAAA-MM-DD: até quando o mínimo legal fica guardado depois da anonimização (H3). */
  retentionUntil?: string;
  createdAt: string;
  updatedAt: string;
}

export type PartyAddressInput = Omit<PartyAddress, 'id' | 'country'> & { id?: string; country?: string };
export type PartyContactInput = Omit<PartyContact, 'id' | 'isBilling'> & { id?: string; isBilling?: boolean };

export interface PartyInput {
  /** Informado só na cópia dos registros antigos (E3: mesmo id); senão o banco gera. */
  id?: string;
  kind: PartyKind;
  roles: PartyRole[];
  name: string;
  tradeName?: string;
  document?: PartyDocument;
  stateRegistration?: string;
  stateRegistrationUf?: string;
  municipalRegistration?: string;
  foreignTaxId?: string;
  foreignTaxIdAbsenceReason?: ForeignTaxIdAbsenceReason;
  buyerType?: BuyerType;
  taxpayerIndicator?: TaxpayerIndicator;
  email?: string;
  phone?: string;
  mobile?: string;
  birthDate?: string;
  notes?: string;
  tags?: string[];
  addresses?: PartyAddressInput[];
  contacts?: PartyContactInput[];
  creditLimitCents?: number | null;
  creditStatus?: PartyCreditStatus;
  defaultPriceListId?: string;
  defaultSalespersonId?: string;
  paymentTermsDays?: number;
  active?: boolean;
  /** Padrão: quem cria. */
  ownerId?: string;
  importBatchId?: string;
  isDemo?: boolean;
  retentionUntil?: string;
  /** Origem do dado antigo (ex.: 'workspace_records:contacts'). */
  legacySource?: string;
}

/**
 * Alteração parcial. Campo opcional ausente fica como está; `null` limpa o campo. `addresses` e
 * `contacts`, quando vêm, substituem a lista inteira (ids informados são mantidos).
 */
type Clearable<T> = { [K in keyof T]?: T[K] | null };
export type PartyPatch = Clearable<Pick<PartyInput,
  | 'tradeName' | 'document' | 'stateRegistration' | 'stateRegistrationUf' | 'municipalRegistration' | 'foreignTaxId' | 'foreignTaxIdAbsenceReason' | 'buyerType'
  | 'email' | 'phone' | 'mobile' | 'birthDate' | 'notes' | 'creditLimitCents' | 'defaultPriceListId'
  | 'defaultSalespersonId' | 'paymentTermsDays'>>
  & Partial<Pick<PartyInput, 'kind' | 'roles' | 'name' | 'taxpayerIndicator' | 'tags' | 'addresses' | 'contacts' | 'creditStatus' | 'active' | 'ownerId'>>;

export interface PartyListQuery {
  /** Pessoa com QUALQUER um dos papéis. */
  roles?: PartyRole[];
  search?: string;
  tag?: string;
  active?: boolean;
  /** F2-B3: só os cadastros deste dono (perfil "só os seus"); a lista e o total saem filtrados. */
  ownerId?: string;
  /**
   * F2-FIX2 (LGPD): quem pode achar a pessoa pelo DOCUMENTO na busca. Ausente = todos (uso interno).
   * Presente: o CPF só casa nas pessoas cujo CPF quem pesquisa vê inteiro (as que ela pode editar);
   * nas outras a busca vale só para nome, nome fantasia, e-mail e telefones. CNPJ sempre casa.
   */
  documentSearch?: PartyDocumentSearchPolicy;
  page: number;
  pageSize: number;
}

/** Alcance de `edit` num recurso de pessoas: em todas, só nas do próprio dono, ou em nenhuma. */
export type PartyEditReach = 'all' | 'own' | 'none';

/** F2-FIX2: o CPF casa na busca só onde quem pesquisa edita a pessoa (o mesmo critério da máscara). */
export interface PartyDocumentSearchPolicy {
  actorId: string;
  customers: PartyEditReach;
  suppliers: PartyEditReach;
}

export interface PartyListResult { items: Party[]; total: number }

export const PARTY_PAGE_SIZE_MAX = 100;

export interface PartiesRepository<Tx> {
  list(scope: PartyScope, query: PartyListQuery): Promise<PartyListResult>;
  get(scope: PartyScope, id: string): Promise<Party | null>;
  /** O nome de cada pessoa pedida que existe, numa leitura só (rótulos de listas e relatórios). */
  namesOf(scope: PartyScope, ids: readonly string[]): Promise<Map<string, string>>;
  findByDocument(scope: PartyScope, document: PartyDocument): Promise<Party | null>;
  create(tx: Tx, scope: PartyScope, input: PartyInput, actorId: string): Promise<Party>;
  update(tx: Tx, scope: PartyScope, id: string, patch: PartyPatch, actorId: string): Promise<{ before: Party; after: Party }>;
  softDelete(tx: Tx, scope: PartyScope, id: string, actorId: string): Promise<void>;
  /**
   * Vendas, contratos e oportunidades que apontam para a pessoa (tabela ainda ausente conta como "sem
   * referência"). F2-FIX15: com `tx`, a conferência roda NA transação de quem chama (a exclusão, com a
   * pessoa já travada); sem `tx`, abre uma leitura própria (tela, desfazer da importação).
   */
  isReferenced(scope: PartyScope, id: string, tx?: Tx): Promise<boolean>;
}

export type PartiesRepositoryErrorCode =
  | 'PARTY_DOCUMENT_DUPLICATE'
  | 'PARTY_NOT_FOUND'
  | 'PARTY_ID_CONFLICT'
  | 'PARTY_IN_USE'
  | 'PARTY_INVALID';

export class PartiesRepositoryError extends Error {
  /** PARTY_DOCUMENT_DUPLICATE: a pessoa viva que já tem o documento. */
  readonly existingId?: string;
  /** PARTY_INVALID: o campo recusado. */
  readonly field?: string;

  constructor(readonly code: PartiesRepositoryErrorCode, message: string, details: { existingId?: string; field?: string } = {}) {
    super(message);
    this.name = 'PartiesRepositoryError';
    if (details.existingId !== undefined) this.existingId = details.existingId;
    if (details.field !== undefined) this.field = details.field;
  }
}
