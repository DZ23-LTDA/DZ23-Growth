/**
 * F4-M1 (adendo DEC-69, REQ-F4-105/106/107): prestação de transporte — a OPERAÇÃO DE ORIGEM do CT-e (57), do CT-e OS
 * (67) e do CT-e Simplificado (57, tpCTe 5). A prestação guarda os atores (remetente, expedidor, recebedor,
 * destinatário, tomador), os documentos transportados (chaves de NF-e), os valores e o percurso; quem EMITE é o serviço
 * da D4 (`POST /api/fiscal/v2/documents` com `origin.kind = 'prestacao_transporte'`), pelo roteador da D5. O ICMS e o
 * IBS/CBS do transporte são da M2 (porta `TransportTaxPort`); aqui não se calcula imposto.
 *
 * Regras com fonte (validação em `validateTransportService`, todas citam a regra):
 *  - CFOP da relação de CFOP válidos para autorização de CT-e (MOC CT-e 4.00 Visão Geral, item 12) e a matriz de
 *    início/fim (MOC CT-e 4.00 Anexo I, regras G049–G052, rejeições 676/519; NT CT-e 2024.002 v1.05, G044–G046):
 *    UF de início = UF de fim → CFOP 5xxx; UFs diferentes → 6xxx; fim no exterior → 7xxx;
 *  - município IBGE de 7 dígitos da UF informada (Anexo I: "Município deve pertencer à UF", rejeição 447);
 *  - tomador indicado tem de existir no papel correspondente (Anexo I G018–G021, rejeições 460–463); tomador "outro"
 *    usa o grupo `toma4` (Anexo I, leiaute; NT 2024.002: `toma` 4-Terceiro no simplificado);
 *  - valor a receber ≤ valor da prestação (Anexo I G047, rejeição 531; NT 2024.002 G043) e prestação ≤ R$ 9.999.999,99
 *    (Anexo I G046, rejeição 650);
 *  - chaves das NF-e transportadas: 44 posições, DV válido (A6, `fiscal-keys.ts`), modelo 55 (Anexo I: chave da NF-e em
 *    `infDoc/infNFe/chave`), sem repetir (NT 2024.002 G019, rejeição 527) e até 2000 documentos (Anexo I);
 *  - `infDoc` obrigatório salvo redespacho intermediário e serviço vinculado a multimodal (Anexo I, campo infDoc
 *    "Opcional para Redespacho Intermediário e Serviço vinculado a multimodal");
 *  - CT-e OS: sem carga e sem documentos transportados (o leiaute do CT-e OS não tem `infCarga` nem `infDoc`), com
 *    descrição do serviço (`infServico/xDescServ`) e `tpServ` 6 (pessoas), 7 (valores) ou 8 (excesso de bagagem);
 *  - CT-e Simplificado: uma entrega (`det`) por destinatário, de 1 a 999 (NT 2024.002 v1.05, leiaute `det` 1–999), cada
 *    uma com as suas NF-e; carga com `vCarga` obrigatório (leiaute `infCarga/vCarga` 1–1 no simplificado).
 * Regras do DZ23 (marcadas [decisão DZ23], sem regra SEFAZ): componentes somam o valor da prestação; no simplificado, as
 * entregas somam o valor da prestação (ONB-013: total = soma exata dos itens).
 *
 * Dinheiro em centavos inteiros; quantidade da carga em texto decimal de até 4 casas (leiaute `qCarga` 11,4).
 */

import type { FiscalDocumentType } from '../issuance/fiscal-document.types.js';

export const TRANSPORT_SERVICE_KINDS = ['carga', 'carga_simplificado', 'pessoas_valores'] as const;
export type TransportServiceKind = (typeof TRANSPORT_SERVICE_KINDS)[number];

/** Modelo de documento de cada tipo de prestação. */
export const TRANSPORT_MODEL_BY_KIND: Readonly<Record<TransportServiceKind, Extract<FiscalDocumentType, 'cte' | 'cteos' | 'cte_simplificado'>>> = Object.freeze({
  carga: 'cte',
  carga_simplificado: 'cte_simplificado',
  pessoas_valores: 'cteos',
});

export const TRANSPORT_DOCUMENT_TYPES = ['cte', 'cteos', 'cte_simplificado'] as const;
export type TransportDocumentType = (typeof TRANSPORT_DOCUMENT_TYPES)[number];
export const isTransportDocumentType = (value: unknown): value is TransportDocumentType =>
  typeof value === 'string' && (TRANSPORT_DOCUMENT_TYPES as readonly string[]).includes(value);

export const TRANSPORT_PARTY_ROLES = ['remetente', 'expedidor', 'recebedor', 'destinatario', 'tomador_outro'] as const;
export type TransportPartyRole = (typeof TRANSPORT_PARTY_ROLES)[number];

export const TRANSPORT_TAKERS = ['remetente', 'expedidor', 'recebedor', 'destinatario', 'outro'] as const;
export type TransportTaker = (typeof TRANSPORT_TAKERS)[number];

/** `tpServ` do CT-e 57 (Anexo I): 0 normal, 1 subcontratação, 2 redespacho, 3 redespacho intermediário, 4 vinculado a multimodal. */
export const TRANSPORT_SERVICE_TYPES = ['normal', 'subcontratacao', 'redespacho', 'redespacho_intermediario', 'vinculado_multimodal'] as const;
export type TransportServiceType = (typeof TRANSPORT_SERVICE_TYPES)[number];

/** `tpServ` do CT-e OS (Anexo I, leiaute do CT-e OS): 6 pessoas, 7 valores, 8 excesso de bagagem. */
export const TRANSPORT_OS_SERVICES = ['transporte_pessoas', 'transporte_valores', 'excesso_bagagem'] as const;
export type TransportOsService = (typeof TRANSPORT_OS_SERVICES)[number];

export const TRANSPORT_STATUSES = ['rascunho', 'pronta', 'faturada'] as const;
export type TransportServiceStatus = (typeof TRANSPORT_STATUSES)[number];

/** UFs e o código IBGE de cada uma (mesma tabela de `establishment.service.ts`/A3); `EX` = exterior (fim da prestação). */
export const UF_IBGE: Readonly<Record<string, string>> = Object.freeze({
  AC: '12', AL: '27', AP: '16', AM: '13', BA: '29', CE: '23', DF: '53', ES: '32', GO: '52', MA: '21', MT: '51', MS: '50', MG: '31',
  PA: '15', PB: '25', PR: '41', PE: '26', PI: '22', RJ: '33', RN: '24', RS: '43', RO: '11', RR: '14', SC: '42', SP: '35', SE: '28', TO: '17',
});
/** Município do exterior no leiaute do CT-e: 9999999 (Anexo I, "Informar 9999999 para operações com o exterior"). */
export const FOREIGN_CITY_IBGE = '9999999';

/**
 * Relação de CFOP válidos para autorização de CT-e (MOC CT-e 4.00 Visão Geral, item 12, página 98 —
 * `evidencias/F04/K2/fontes/cte-moc-4.00-visao-geral`).
 */
export const CTE_VALID_CFOPS: readonly string[] = Object.freeze([
  '5351', '5352', '5353', '5354', '5355', '5356', '5357', '5359', '5360', '5601', '5602', '5603', '5605', '5606', '5932', '5949',
  '6351', '6352', '6353', '6354', '6355', '6356', '6357', '6359', '6360', '6603', '6932', '6949',
  '7358', '7949',
]);

/** Limite do valor da prestação (MOC CT-e 4.00 Anexo I G046, rejeição 650): R$ 9.999.999,99. */
export const MAX_SERVICE_VALUE_CENTS = 999_999_999;
/** Documentos transportados por CT-e (Anexo I: infNF/infNFe/infOutros "não pode ultrapassar 2000 documentos"). */
export const MAX_TRANSPORTED_DOCUMENTS = 2000;
/** Entregas do CT-e Simplificado (NT CT-e 2024.002 v1.05, leiaute `det` 1–999). */
export const MAX_DELIVERIES = 999;

export interface TransportParty {
  partyId: string;
  role: TransportPartyRole;
}

export interface TransportComponent {
  /** `Comp/xNome` (Anexo I: 1 a 15 caracteres; ex.: FRETE PESO, FRETE VALOR). */
  name: string;
  valueCents: number;
}

export interface TransportCargoQuantity {
  /** `infQ/cUnid` (Anexo I: 00-M3, 01-KG, 02-TON, 03-UNIDADE, 04-LITROS, 05-MMBTU). */
  unit: '00' | '01' | '02' | '03' | '04' | '05';
  /** `infQ/tpMed` (ex.: PESO BRUTO, PESO DECLARADO, PESO CUBADO). */
  type: string;
  /** `infQ/qCarga`, texto decimal de até 4 casas. */
  quantityDec: string;
}

export interface TransportCargo {
  valueCents: number;
  predominantProduct: string;
  quantities: TransportCargoQuantity[];
}

export interface TransportDelivery {
  recipientPartyId: string;
  transportedKeys: string[];
  valueCents: number;
  /** Município de fim desta entrega; padrão = fim da prestação. */
  endCityIbge?: string;
}

export interface TransportService {
  id: string;
  establishmentId: string;
  kind: TransportServiceKind;
  cfop: string;
  /** Natureza da operação (`ide/natOp`, 1 a 60 caracteres). */
  operationNature: string;
  modal: 'rodoviario';
  serviceType: TransportServiceType;
  /** Só no CT-e OS (`tpServ` 6/7/8); null nos outros. */
  osService: TransportOsService | null;
  /** Só no CT-e OS (`infServico/xDescServ`). */
  serviceDescription: string | null;
  startUf: string;
  startCityIbge: string;
  endUf: string;
  endCityIbge: string;
  taker: TransportTaker;
  parties: TransportParty[];
  serviceValueCents: number;
  receivableCents: number;
  components: TransportComponent[];
  cargo: TransportCargo | null;
  /** Chaves das NF-e transportadas (44, DV pela A6). No simplificado = união das chaves das entregas. */
  transportedKeys: string[];
  /** Só no simplificado. */
  deliveries: TransportDelivery[];
  /** Data do fato (AAAA-MM-DD) no fuso do estabelecimento. */
  factDate: string;
  status: TransportServiceStatus;
  /** Dono da operação ("só os seus"): quem lançou. */
  ownerId: string;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** O que a API aceita para criar (o servidor calcula id, status e dono). */
export type TransportServiceInput = Omit<TransportService, 'id' | 'status' | 'ownerId' | 'rowVersion' | 'createdAt' | 'updatedAt'
  | 'osService' | 'serviceDescription' | 'deliveries' | 'components' | 'operationNature'> & {
  osService?: TransportOsService | null;
  serviceDescription?: string | null;
  deliveries?: TransportDelivery[];
  components?: TransportComponent[];
  operationNature?: string;
};

/** Campos que a edição pode mudar (o tipo da prestação e o estabelecimento não mudam). */
export type TransportServicePatch = Partial<Omit<TransportServiceInput, 'kind' | 'establishmentId'>>;

export interface TransportServiceListQuery {
  kind?: TransportServiceKind;
  establishmentId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

/** Linha gravada (o repositório devolve isto). */
export interface TransportServiceRow extends Omit<TransportService, 'status'> {
  tenantId: string;
  companyId: string;
  status: Exclude<TransportServiceStatus, 'faturada'>;
  createIdempotencyKeyHash: string;
  createRequestHash: string;
  /** Última edição (a mesma chave repetida devolve a prestação atual). */
  lastUpdateKeyHash: string | null;
  lastUpdateRequestHash: string | null;
}

export interface TransportScope {
  tenantId: string;
  companyId: string;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_TRANSPORT_SERVICE_NOT_FOUND: { status: 404, message: 'Prestação de transporte não encontrada nesta empresa. Confira a lista de prestações.' },
  FISCAL_TRANSPORT_INVALID: { status: 422, message: 'A prestação de transporte tem dado fora da regra do CT-e. Corrija o que está indicado e salve de novo.' },
  FISCAL_ACCESS_KEY_INVALID: {
    status: 422,
    message: 'Chave de acesso de NF-e inválida: confira as 44 posições e o dígito verificador (modelo 55). Nada foi salvo.',
  },
  FISCAL_TRANSPORT_PARTY_NOT_FOUND: { status: 422, message: 'Uma pessoa da prestação não foi encontrada no cadastro desta empresa. Escolha a pessoa de novo.' },
  FISCAL_TRANSPORT_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.' },
  FISCAL_ORIGIN_LOCKED: {
    status: 409,
    message: 'Esta prestação já tem um CT-e em andamento ou autorizado e não pode ser alterada. Cancele o CT-e antes de mudar a prestação.',
  },
  FISCAL_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e salve de novo (uma chave nova é gerada).',
  },
  FISCAL_TRANSPORT_CONCURRENT_UPDATE: { status: 409, message: 'A prestação mudou enquanto você editava. Atualize a tela e faça a alteração de novo.' },
  FISCAL_TRANSPORT_MODEL_MISMATCH: {
    status: 409,
    message: 'O modelo pedido não é o desta prestação (carga → CT-e; carga simplificada → CT-e Simplificado; pessoas e valores → CT-e OS).',
  },
  FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED: {
    status: 409,
    message: 'O RNTRC do transportador ainda não foi configurado no emissor para este estabelecimento. Peça ao suporte do emissor fiscal '
      + 'para guardar o RNTRC deste estabelecimento no cofre do emissor fiscal; o DZ23 confere de novo na próxima tentativa. Se este modelo sai pela '
      + 'Focus NFe, informe o RNTRC em Configurações fiscais > Transportador (RNTRC). Nada foi enviado.',
  },
  // FIX-O16 (item 1): o emissor não respondeu à pergunta do RNTRC (fora do ar ou conexão recusada) ≠ "não declarou". Falha fechada.
  FISCAL_TRANSPORT_EMITTER_UNAVAILABLE: {
    status: 409,
    message: 'Não foi possível confirmar agora com o emissor fiscal se o RNTRC do transportador está guardado no cofre dele para este '
      + 'estabelecimento. Tente de novo em instantes; se continuar, confira a conexão do emissor em Configurações fiscais. Nada foi enviado.',
  },
  FISCAL_TRANSPORT_TAX_NOT_AVAILABLE: {
    status: 409,
    message: 'Cálculo do transporte ainda não disponível: o ICMS e o IBS/CBS do CT-e chegam com a tarefa do cálculo do transporte (M2). Nada foi enviado.',
  },
  FISCAL_DELIVERY_PROOF_NOT_ALLOWED: {
    status: 409,
    message: 'O comprovante de entrega só pode ser registrado em CT-e ou CT-e Simplificado autorizado. A situação do CT-e foi mantida.',
  },
} as const;

export type TransportErrorCode = keyof typeof ERRORS;
export const TRANSPORT_ERROR_CODES = Object.keys(ERRORS) as TransportErrorCode[];

export function transportErrorStatus(code: TransportErrorCode): number {
  return ERRORS[code].status;
}

export interface TransportProblem {
  field: string;
  problem: string;
  source?: string;
}

export class TransportServiceError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: TransportErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'TransportServiceError';
    this.statusCode = ERRORS[code].status;
  }
}
