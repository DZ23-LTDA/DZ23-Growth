/**
 * F4-M5 (REQ-F4-112; adendo DEC-69, Parte M): NFCom (modelo 62) — fatura de serviço de comunicação a partir do ciclo de
 * contrato. Tipos, domínios do leiaute e erros do módulo.
 *
 * Fonte dos domínios: MOC NFCom 1.00a Anexo I (`evidencias/F04/K2/fontes/nfcom-moc-nfcom-anexo-i-leiaute-e-regras-de-validacao-v1-00a`):
 * tpAssinante (campo 63, D16), tpServUtil (campo 64, D23), uMed (campo 97, D17), cClass (campo 94, 7 dígitos, tabela de
 * classificação do item — `fiscal_reference_codes` tipo `nfcom_cclass`, carregada do Informe Técnico NFCom 2025.001 v1.01).
 * Dados de NFCom ficam em tabelas fiscais próprias (decisão 8 do adendo), não no catálogo.
 */

/** tpAssinante: 1 comercial … 8 igrejas e templos, 99 outros (campo 63). */
export const NFCOM_SUBSCRIBER_TYPES = ['1', '2', '3', '4', '5', '6', '7', '8', '99'] as const;
export type NfcomSubscriberType = (typeof NFCOM_SUBSCRIBER_TYPES)[number];

/** tpServUtil: 1 telefonia, 2 dados, 3 TV por assinatura, 4 internet, 5 multimídia, 6 outros, 7 vários (campo 64). */
export const NFCOM_SERVICE_TYPES = ['1', '2', '3', '4', '5', '6', '7'] as const;
export type NfcomServiceType = (typeof NFCOM_SERVICE_TYPES)[number];

/** uMed: 1 minuto, 2 MB, 3 GB, 4 unidade (campo 97). */
export const NFCOM_UNITS = ['1', '2', '3', '4'] as const;
export type NfcomUnit = (typeof NFCOM_UNITS)[number];

export const NFCOM_UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN',
  'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'] as const;

export interface TelecomScope {
  tenantId: string;
  companyId: string;
}

/** Perfil fiscal da NFCom por serviço do catálogo (tabela fiscal própria, não o catálogo — decisão 8). */
export interface NfcomProductProfile {
  id: string;
  productId: string;
  /** cClass (7 dígitos) da tabela oficial de classificação do item da NFCom. */
  cClass: string;
  /** Serviço exclusivamente pré-pago (regra G87: marca `indPrePago`). */
  prepaid: boolean;
  unit: NfcomUnit;
  /** O contador marcou que o item tem FUST/FUNTTEL destacado (sem a lei baixada, o cálculo recusa — PEND-55). */
  fustFunttel: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** Assinante do contrato (grupo `assinante`, campos 61–73). */
export interface NfcomSubscriber {
  id: string;
  contractId: string;
  /** iCodAssinante (1 a 15). */
  subscriberCode: string;
  subscriberType: NfcomSubscriberType;
  serviceType: NfcomServiceType;
  /** Município (IBGE) da instalação do serviço: local do consumo (ICMS interno e local do IBS). */
  serviceAddressCityIbge: string;
  /** Terminal principal (7 a 12 dígitos) e UF de habilitação, quando o plano tiver. */
  mainTerminal: string | null;
  mainTerminalUf: string | null;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type NfcomProductProfileInput = Pick<NfcomProductProfile, 'productId' | 'cClass' | 'prepaid' | 'unit' | 'fustFunttel'> & { expectedRowVersion?: number | undefined };
export type NfcomSubscriberInput = Pick<NfcomSubscriber, 'contractId' | 'subscriberCode' | 'subscriberType' | 'serviceType' | 'serviceAddressCityIbge'>
  & { mainTerminal?: string | null | undefined; mainTerminalUf?: string | null | undefined; expectedRowVersion?: number | undefined };

/** O que o enriquecedor do ciclo acrescenta em `payload.enrichments.nfcom`. */
export interface NfcomEnrichment {
  subscriber: Pick<NfcomSubscriber, 'subscriberCode' | 'subscriberType' | 'serviceType' | 'serviceAddressCityIbge' | 'mainTerminal' | 'mainTerminalUf'>;
  contract: { number: string; startDate: string | null };
  billing: { competence: string; dueDate: string; periodStart: string; periodEnd: string; barcode: string | null };
  /** Perfil por serviço do catálogo (id do item do catálogo → perfil). */
  profiles: Record<string, Pick<NfcomProductProfile, 'cClass' | 'prepaid' | 'unit' | 'fustFunttel'>>;
}

export interface TelecomActorContext extends TelecomScope {
  actorId: string;
  audit(event: { action: string; resource: string; recordId: string; summary: string; before?: Record<string, unknown>; after?: Record<string, unknown> }, tx: unknown): Promise<void>;
}

const ERRORS = {
  NFCOM_SUBSCRIBER_MISSING: { status: 422, message: 'O contrato não tem o assinante da NFCom cadastrado (código, tipo de assinante e tipo de serviço). Cadastre em Configurações fiscais › Comunicação; nada foi enviado.' },
  NFCOM_PRODUCT_PROFILE_MISSING: { status: 422, message: 'Há serviço do ciclo sem o perfil da NFCom (cClass, unidade e pré-pago). Cadastre em Configurações fiscais › Comunicação; nada foi enviado.' },
  NFCOM_PREPAID_MIXED: { status: 422, message: 'A NFCom mistura item pré-pago com item pós-pago: o indicador de pré-pago (regra G87) vale para a nota inteira e só para serviço exclusivamente pré-pago (MOC NFCom 1.00a Anexo I, campo 19). Emita notas separadas.' },
  NFCOM_INVALID: { status: 422, message: 'Os dados da NFCom estão fora do leiaute (MOC NFCom 1.00a Anexo I). Corrija e tente de novo; nada foi enviado.' },
  NFCOM_PRODUCT_NOT_FOUND: { status: 404, message: 'Serviço do catálogo não encontrado nesta empresa.' },
  NFCOM_CONTRACT_NOT_FOUND: { status: 404, message: 'Contrato não encontrado nesta empresa.' },
  NFCOM_VERSION_CONFLICT: { status: 409, message: 'O cadastro mudou desde que você abriu. Abra de novo e repita a alteração.' },
} as const;

export type TelecomErrorCode = keyof typeof ERRORS;
export const TELECOM_ERROR_CODES = Object.keys(ERRORS) as TelecomErrorCode[];
export const telecomErrorStatus = (code: TelecomErrorCode): number => ERRORS[code].status;

export class TelecomError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: TelecomErrorCode, message?: string, readonly details: Record<string, unknown> = {}) {
    super(message ?? ERRORS[code].message);
    this.name = 'TelecomError';
    this.statusCode = ERRORS[code].status;
  }
}

/** UF pelo prefixo IBGE do município (tabela de UF do IBGE). */
const UF_OF_PREFIX: Readonly<Record<string, string>> = Object.freeze({
  11: 'RO', 12: 'AC', 13: 'AM', 14: 'RR', 15: 'PA', 16: 'AP', 17: 'TO', 21: 'MA', 22: 'PI', 23: 'CE', 24: 'RN', 25: 'PB', 26: 'PE', 27: 'AL', 28: 'SE',
  29: 'BA', 31: 'MG', 32: 'ES', 33: 'RJ', 35: 'SP', 41: 'PR', 42: 'SC', 43: 'RS', 50: 'MS', 51: 'MT', 52: 'GO', 53: 'DF',
});

export function ufOfCity(cityIbge: string): string | null {
  return /^\d{7}$/u.test(cityIbge) ? UF_OF_PREFIX[cityIbge.slice(0, 2)] ?? null : null;
}

/** Último dia do mês da competência (AAAA-MM). */
export function lastDayOf(competence: string): string {
  const [year, month] = competence.split('-').map(Number) as [number, number];
  const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${competence}-${String(day).padStart(2, '0')}`;
}
