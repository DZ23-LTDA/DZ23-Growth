/**
 * F4-M4 (DEC-69, REQ-F4-111): DC-e (Declaração de Conteúdo eletrônica, modelo 99) como operação de origem.
 *
 * Fonte (tudo em `evidencias/F04/K2/fontes/dce-*`): Manual DC-e 1.00 Visão Geral (§2.2, §2.2.3, §2.3.1), Anexo I
 * (leiaute e regras de validação), Anexo III (credenciamento v1.10), NT 2024.001 v1.40 (limites, C02-30, I06, W16) e
 * os esquemas PL_DCe v1.00a. A DC-e é uma DECLARAÇÃO, não uma nota: não tem grupo de tributo, não substitui nem
 * desobriga a nota fiscal ("A Declaração de Conteúdo eletrônica não desobriga a emissão de Nota Fiscal eletrônica,
 * Nota Fiscal de Consumidor eletrônica, ou qualquer outro Documento Fiscal eletrônico, e nem os substitui" — Visão
 * Geral §2.3.1) e só vale para o transporte de bens e mercadorias quando documento fiscal não é exigido (§2.2.2).
 * Quem pratica operação de circulação com habitualidade ou volume de intuito comercial é contribuinte de ICMS
 * (LC 87/96, art. 4º — texto fixo ZA02) e por isso é bloqueado pela autoridade (regra C02-30, rejeição 812).
 *
 * Dinheiro em centavos inteiros; quantidade em texto decimal de até 4 casas (qCom 11v0-4).
 */

import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';

/** Papel de quem assina a DC-e (Anexo III; `tpEmit` do Anexo I B08a). Fisco (0) e ECT (4) não são papéis do DZ23. */
export const DCE_EMITTER_ROLES = ['marketplace', 'transportadora', 'proprio'] as const;
export type DceEmitterRole = (typeof DCE_EMITTER_ROLES)[number];

/** `tpEmit` por papel: 1 Marketplace, 2 Emissor próprio, 3 Transportadora (Anexo I B08a). */
export const DCE_TP_EMIT: Readonly<Record<DceEmitterRole, '1' | '2' | '3'>> = Object.freeze({ marketplace: '1', proprio: '2', transportadora: '3' });

/** Modalidade do transporte (Anexo I X02): 0 correios, 1 conta própria, 2 empresa transportadora. */
export const DCE_TRANSPORT_MODES = ['correios', 'conta_propria', 'transportadora'] as const;
export type DceTransportMode = (typeof DCE_TRANSPORT_MODES)[number];
export const DCE_MOD_TRANS: Readonly<Record<DceTransportMode, '0' | '1' | '2'>> = Object.freeze({ correios: '0', conta_propria: '1', transportadora: '2' });

/** Limites do leiaute vigente (NT 2024.001 v1.40: I06-10 e W16-10 = R$ 100.000.000,00; H01 até 999 itens). */
export const DCE_LIMITS = Object.freeze({
  maxItems: 999,
  /** R$ 100.000.000,00 em centavos: valor bruto do item (rej. 777) e total da DC-e (rej. 776). */
  maxValueCents: 10_000_000_000,
  descriptionMax: 120,
  itemInfoMax: 500,
  additionalInfoMax: 5000,
  /** C03 e E04: xNome 2–60. */
  nameMin: 2,
  nameMax: 60,
  streetMax: 60,
  numberMax: 60,
  complementMax: 60,
  districtMax: 60,
  cityNameMax: 60,
  siteMax: 120,
  /** qCom: 11 dígitos inteiros e até 4 casas (I04). */
  quantityPattern: /^\d{1,11}(\.\d{1,4})?$/u,
});

/** Texto fixo ZA02 (Anexo I e esquema, `xObs1`), transcrito como está na fonte. */
export const DCE_XOBS1 = 'É contribuinte de ICMS qualquer pessoa física ou jurídica, que realize, com habitualidade ou em volume que caracterize '
  + 'intuito comercial, operações de circulação de mercadoria ou prestações de serviços de transportes interestadual e intermunicipal e de '
  + 'comunicação, ainda que as operações e prestações de iniciem no exterior (Lei Complementar nº 87/96, Art. 4º)';
/** Texto fixo ZA03 (`xObs2`), transcrito como está na fonte. */
export const DCE_XOBS2 = 'Constitui crime contra a ordem tributária suprimir ou reduzir tributo, ou contribuição social e qualquer acessório: '
  + 'quando negar ou deixar de fornecer, quando obrigatório, nota fiscal ou documento equivalente, relativa a venda de mercadoria ou prestação '
  + 'de serviço, efetivamente realizada ou fornece-la em desacordo com a legislação. Sob pena de reclusão de 2 (dois) e 5 (cinco) anos, e multa '
  + '(Lei 8.137/90, Art 1ª, V)';

/** `xNome` do destinatário na homologação (E04-20, rejeição 598). */
export const DCE_HOMOLOGATION_RECIPIENT_NAME = 'DCE EMITIDA EM AMBIENTE DE HOMOLOGACAO';

/** Aviso que acompanha toda DC-e na tela e na prévia (Visão Geral §2.2.2, §2.3.1; ZA02). */
export const DCE_NOTICE = 'A DC-e é uma declaração para transportar bens ou mercadorias quando nota fiscal não é exigida. Ela não substitui nem '
  + 'desobriga a nota fiscal (NF-e, NFC-e ou outra). Quem faz operações de circulação de mercadoria com habitualidade ou em volume de intuito '
  + 'comercial é contribuinte de ICMS e deve emitir nota fiscal (LC 87/96, art. 4º).';

export type DcePartyKind = 'cpf' | 'cnpj';

export interface DceAddress {
  street: string;
  number: string;
  complement: string | null;
  district: string;
  /** Código IBGE do município (7 dígitos). */
  cityIbge: string;
  cityName: string;
  uf: string;
  /** 8 dígitos. */
  postalCode: string | null;
  /** País (ISO, 2 letras). Só `BR` é aceito (exterior fica para a tabela de países do BACEN). Ausente = `BR`. */
  country?: string;
}

/** Pessoa da declaração já lida do cadastro (o leitor de origem monta; nada vem do navegador). */
export interface DcePerson {
  partyId: string | null;
  kind: DcePartyKind;
  /** CPF (11) ou CNPJ (14, normalizado). */
  document: string;
  name: string;
  taxpayer: 'contribuinte' | 'isento' | 'nao_contribuinte';
  address: DceAddress;
  phone: string | null;
  email: string | null;
}

export interface DceItem {
  description: string;
  /** NCM de 2 ou 8 dígitos (I02); null = não informado. */
  ncm: string | null;
  quantityDec: string;
  unitValueCents: number;
  additionalInfo: string | null;
}

export interface DceTransport {
  mode: DceTransportMode;
  /** CNPJ da transportadora (X03), só quando `mode` = `transportadora`. */
  carrierCnpj: string | null;
}

/**
 * A declaração como o usuário a cadastra (persistida em `fiscal_content_declarations`): só ids de cadastro. O remetente
 * é o "usuário emitente" do Anexo I (quem remete o bem); `senderPartyId` nulo = o próprio estabelecimento (papel
 * `proprio`).
 */
export interface DceDeclarationInput {
  establishmentId: string;
  emitterRole: DceEmitterRole;
  senderPartyId: string | null;
  recipientPartyId: string;
  /** Data do fato (AAAA-MM-DD) no fuso do estabelecimento. */
  factDate: string;
  items: DceItem[];
  transport: DceTransport;
  /** `infCpl` (Z03): informações complementares do usuário emitente. */
  additionalInfo: string | null;
  /** Endereço do site do marketplace (D11); obrigatório no papel `marketplace`. */
  marketplaceSite: string | null;
}

export interface DceDeclaration extends DceDeclarationInput {
  id: string;
  /** Soma dos valores dos itens (`vDC`), em centavos. */
  totalCents: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** O emitente que assina (estabelecimento): CNPJ, nome e município; vem do cadastro de estabelecimentos. */
export interface DceIssuer {
  establishmentId: string;
  cnpj: string;
  name: string;
  address: DceAddress | null;
}

/** Declaração resolvida: o que o construtor do documento e as regras consomem. */
export interface DceResolved {
  declarationId: string;
  issuer: DceIssuer;
  emitterRole: DceEmitterRole;
  sender: DcePerson;
  recipient: DcePerson;
  factDate: string;
  items: DceItem[];
  transport: DceTransport;
  additionalInfo: string | null;
  marketplaceSite: string | null;
}

export interface DceDocumentInput extends DceResolved {
  /** Id do snapshot do cálculo (sem tributo) que a D4 grava; vai em `calculo.id` (ONB-015). */
  calculationId: string;
  /** Instante de emissão (ISO 8601 com fuso). */
  issuedAt: string;
  environment: FiscalEnvironment;
  /** Série (B05): 0–909 quando o dono da chave é CNPJ (NT 2024.001 §8.1). Padrão 1. */
  series?: string;
}

export interface DceIssue {
  code: DceIssueCode;
  /** Caminho do campo no leiaute (ex.: `emit.CNPJ`, `det[2].prod.vProd`). */
  field: string;
  message: string;
  /** Fonte da regra (documento, campo e, quando há, rejeição). */
  source: string;
  severity: 'erro' | 'aviso';
}

export const DCE_ISSUE_CODES = [
  'DCE_ITEMS_REQUIRED', 'DCE_ITEM_DESCRIPTION_INVALID', 'DCE_ITEM_NCM_INVALID', 'DCE_ITEM_QUANTITY_INVALID', 'DCE_ITEM_UNIT_VALUE_INVALID',
  'DCE_ITEM_VALUE_ABOVE_LIMIT', 'DCE_TOTAL_ABOVE_LIMIT', 'DCE_ITEM_INFO_TOO_LONG', 'DCE_ADDITIONAL_INFO_TOO_LONG',
  'DCE_SENDER_ICMS_TAXPAYER', 'DCE_SENDER_CPF_NEEDS_INTERMEDIARY', 'DCE_OWN_SENDER_NOT_ESTABLISHMENT', 'DCE_DOCUMENT_INVALID',
  'DCE_DOCUMENT_ALPHANUMERIC_UNSUPPORTED', 'DCE_ADDRESS_INCOMPLETE', 'DCE_ADDRESS_CITY_UF_MISMATCH', 'DCE_ADDRESS_TOO_LONG',
  'DCE_ADDRESS_FOREIGN_UNSUPPORTED', 'DCE_SENDER_REQUIRED',
  'DCE_MARKETPLACE_SITE_REQUIRED', 'DCE_CARRIER_CNPJ_INVALID', 'DCE_TRANSPORT_INVALID', 'DCE_PARTY_NAME_TRUNCATED', 'DCE_PARTY_NAME_TOO_SHORT', 'DCE_NOT_A_FISCAL_DOCUMENT',
] as const;
export type DceIssueCode = (typeof DCE_ISSUE_CODES)[number];

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação). Mesmo contrato do `FiscalIssuanceError`: o tratador de erro
 * do app mostra `expose`, `statusCode`, `code` e `details`.
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  DCE_DECLARATION_NOT_FOUND: { status: 404, message: 'Declaração de conteúdo não encontrada nesta empresa. Confira a lista de declarações.' },
  DCE_DECLARATION_INVALID: {
    status: 422,
    message: 'A declaração de conteúdo tem dados que o leiaute da DC-e não aceita. Corrija os pontos listados e tente de novo.',
  },
  DCE_DECLARATION_LOCKED: {
    status: 409,
    message: 'Esta declaração já tem uma DC-e emitida e não pode mais ser alterada. Crie uma declaração nova.',
  },
  DCE_PARTY_NOT_FOUND: { status: 404, message: 'Remetente ou destinatário não encontrado no cadastro de pessoas desta empresa. Confira o cadastro.' },
  DCE_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.' },
  FISCAL_CAPABILITY_UNAVAILABLE: {
    status: 409,
    message: 'Credenciamento da DC-e pendente: o emissor ainda não confirmou que esta empresa pode emitir a DC-e neste papel. Veja o passo a passo do '
      + 'credenciamento (Manual DC-e, Anexo III) e tente de novo depois da confirmação. Nada foi enviado.',
  },
  // FIX-O16 (item 1): o emissor não respondeu à pergunta dos papéis (fora do ar ou conexão recusada) ≠ credenciamento pendente.
  DCE_EMITTER_UNAVAILABLE: {
    status: 409,
    message: 'Não foi possível confirmar agora com o emissor fiscal o credenciamento da DC-e desta empresa. Tente de novo em instantes; '
      + 'se continuar, confira a conexão do emissor em Configurações fiscais. Nada foi enviado.',
  },
} as const;

export type DceErrorCode = keyof typeof ERRORS;
export const DCE_ERROR_CODES = Object.keys(ERRORS) as DceErrorCode[];

export function dceErrorStatus(code: DceErrorCode): number {
  return ERRORS[code].status;
}

export class DceError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: DceErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'DceError';
    this.statusCode = ERRORS[code].status;
  }
}

/** Passo do credenciamento por papel (Anexo III v1.10, itens 1.2 a 1.4), para a mensagem do 409 e para a tela. */
export const DCE_CREDENTIAL_STEPS: Readonly<Record<DceEmitterRole, string>> = Object.freeze({
  marketplace: 'Marketplace: não há cadastro prévio exigido pelo Anexo III (item 1.2); basta seguir o leiaute e assinar com certificado digital '
    + 'válido do marketplace. O emissor precisa confirmar o papel "marketplace" para esta empresa.',
  proprio: 'Emissão própria: só para empresa (CNPJ) não contribuinte do ICMS (Anexo III, item 1.3); sem cadastro prévio, com certificado digital '
    + 'válido da empresa. O emissor precisa confirmar o papel "emissão própria" para esta empresa.',
  transportadora: 'Transportadora: precisa estar habilitada a emitir CT-e no Cadastro Centralizado de Contribuintes (CCC) (Anexo III, item 1.4) e '
    + 'assinar com certificado digital válido. O emissor precisa confirmar o papel "transportadora" para esta empresa.',
});
