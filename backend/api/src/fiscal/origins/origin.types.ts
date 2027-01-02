/**
 * F4-H1: emitir nota a partir da venda, do ciclo do contrato e da venda do PDV (REQ-F4-001…004, 050).
 *
 * O leitor de cada origem (venda, contrato, PDV) lê a operação NO SERVIDOR, na transação da emissão, e devolve o
 * `FiscalOriginSnapshot` da D4 com `payload.origin` = `OriginFiscalPayload`: itens separados por grupo (produto ou
 * serviço), destinatário, regra de operação escolhida na venda, parcelas e, por item, o que falta no cadastro. Quem
 * sabe o MODELO (NF-e, NFC-e, NFS-e) é o compositor (`origin-composer.ts`): ele escolhe os itens do grupo do modelo,
 * junta as lacunas que valem para aquele modelo e monta `payload.fiscal` (o rascunho da prévia da C5). Assim a prévia
 * da tela e a emissão usam a MESMA conta e dão o MESMO `previewHash`.
 *
 * Nada aqui vem do navegador: valores em centavos inteiros da venda; códigos fiscais do cadastro do produto.
 */

import type { PriceTaxMode, SaleTaxSplit } from '../../../../shared/src/price-tax.js';
import type { DocumentKind } from '../providers/fiscal-provider.port.js';
import type { Dz23PaymentIntegration } from '../providers/translation/dz23-document.js';

/** Grupo do item: produto (e kit) sai em NF-e ou NFC-e; serviço sai em NFS-e. */
export type OriginItemGroup = 'produto' | 'servico';

export const ORIGIN_GAP_CODES = [
  'CUSTOMER_FISCAL_DATA_MISSING',
  'PRODUCT_FISCAL_DATA_MISSING',
  'OPERATION_RULE_MISSING',
  'ESTABLISHMENT_FISCAL_DATA_MISSING',
  'CONSUMER_IDENTIFICATION_REQUIRED',
] as const;
export type OriginGapCode = (typeof ORIGIN_GAP_CODES)[number];

/** O que falta para emitir, com a próxima ação e o link do cadastro (a tela da I3 mostra). */
export interface OriginGap {
  code: OriginGapCode;
  /** Item da venda (`null` = a nota inteira). */
  itemId: string | null;
  field: string;
  message: string;
  link: string | null;
}

/** Identificação do cliente que o emissor exige (lida do cadastro no servidor; vai ao documento, nunca à prévia da tela). */
export interface OriginPartyIdentity {
  document: { kind: 'cpf' | 'cnpj'; value: string } | null;
  stateRegistration: string | null;
  municipalRegistration: string | null;
  email: string | null;
  /** F4 (ONB-T16): NIF do estrangeiro ou o motivo de não ter (DPS cNaoNIF); ausente = não informado. */
  foreignTaxId?: string;
  foreignTaxIdAbsenceReason?: '0' | '1' | '2';
  address: {
    street: string | null; number: string | null; complement: string | null; district: string | null; cityIbge: string | null; uf: string | null;
    postalCode: string | null; country: string; city: string | null;
    /** F4 (ONB-T16): código de país do Banco Central escolhido no cadastro e o nome dele na tabela `pais_bacen` vigente. */
    countryBacen?: string; countryName?: string;
  } | null;
}

export interface OriginRecipient {
  partyId: string;
  name: string;
  kind: 'pj' | 'pf' | 'exterior';
  uf: string | null;
  cityIbge: string | null;
  icmsTaxpayer: '1' | '2' | '9';
  finalConsumer: boolean;
  /** O que falta no cadastro do cliente para NF-e e NFS-e (NFC-e aceita consumidor não identificado). */
  gaps: OriginGap[];
  /** Documento, inscrições, e-mail e endereço completo (o destinatário no documento do emissor). */
  identity?: OriginPartyIdentity;
}

export interface OriginItem {
  /** Linha da venda (id estável da linha). */
  itemId: string;
  catalogItemId: string;
  group: OriginItemGroup;
  description: string;
  ncm: string | null;
  cest: string | null;
  origin: number | null;
  nbs: string | null;
  lc116: string | null;
  cclasstrib: string | null;
  indOp: string | null;
  quantity: string;
  unitCents: number;
  /** Desconto da linha + parte do desconto do cabeçalho que cabe a ela (o rateio que a venda já gravou). */
  discountCents: number;
  /** O que falta no cadastro deste item, por grupo (NCM no produto; item da LC 116 ou NBS no serviço). */
  gaps: OriginGap[];
  /** Código (SKU), unidade e GTIN do catálogo (a identificação do item no emissor); ausente = produto fora do cadastro. */
  identity?: { code: string; unit: string; gtin: string | null };
  /**
   * Serviço: código de tributação nacional do ISSQN do cadastro (cTribNac, 6 dígitos; F4, ONB-T10). Vai ao documento do
   * emissor (`itens[].codigoTributacaoNacional`), NUNCA ao cálculo: não entra no rascunho da prévia nem no `previewHash`.
   */
  nationalTaxCode?: string | null;
}

export interface OriginInstallment {
  number: number;
  dueDate: string;
  amountCents: number;
}

/** O que o leitor da origem entrega ao compositor (em `payload.origin`). */
export interface OriginFiscalPayload {
  /** "Venda nº 12", "Contrato nº 3 — competência 2026-11", "Venda do PDV". */
  label: string;
  /** Venda que deu origem aos valores (a própria venda, a venda do ciclo ou o espelho do PDV). */
  salesDocumentId: string;
  contractId: string | null;
  contractBillingId: string | null;
  posSaleId: string | null;
  /** Venda nascida de um orçamento do caixa: também sai em NFC-e. Ausente = não é. */
  posQuote?: true;
  /** Regra de operação escolhida na venda (C2); sem ela, a natureza de operação em texto. */
  operationRuleId: string | null;
  operationNature: string | null;
  /** `null` = consumidor não identificado ("Consumidor final" do PDV). */
  recipient: OriginRecipient | null;
  items: OriginItem[];
  freightCents: number;
  otherCents: number;
  totalCents: number;
  /** R27-B6: composição do preço gravada quando a operação foi confirmada; ausente = nada é cobrado por fora. */
  price?: { mode: PriceTaxMode; recorded: SaleTaxSplit };
  installments: OriginInstallment[];
  /** Forma de pagamento de cada parcela (mesma ordem de `installments`; vai ao documento do emissor, não à tela). */
  paymentMethods?: string[];
  /** Caixa: a autorização da maquininha ligada ao DZ23 em cada parcela (mesma ordem de `installments`); `null` = pagamento não integrado. */
  paymentIntegrations?: Array<Dz23PaymentIntegration | null>;
  /** Por parcela: a maquininha aprovou sem o CNPJ da credenciadora. Só para o aviso; a nota não muda. */
  approvedWithoutAcquirer?: boolean[];
  /** Caixa: troco devolvido. As parcelas trazem o dinheiro já sem ele. */
  changeCents?: number;
  /** Competência do serviço (ciclo do contrato: AAAA-MM-01). */
  serviceCompetenceDate: string | null;
  fiscalNotes: string | null;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  SALE_NOT_CONFIRMED: {
    status: 409,
    message: 'Só a venda confirmada emite nota. Orçamento e pedido viram venda antes (converta ou fature); venda cancelada não emite.',
  },
  CONTRACT_CYCLE_NOT_BILLED: {
    status: 409,
    message: 'Este ciclo do contrato ainda não tem a cobrança gerada (ou foi cancelada). Gere a cobrança da competência antes de emitir a nota.',
  },
  FISCAL_ORIGIN_NOT_SYNCED: {
    status: 409,
    message: 'A venda do PDV ainda não chegou às Vendas (sincronização pendente). Aguarde alguns instantes e abra a prévia de novo.',
  },
  FISCAL_ORIGIN_USE_OTHER: {
    status: 409,
    message: 'Esta venda nasceu em outro lugar: emita a nota pela origem dela (o ciclo do contrato ou a venda do PDV), para não haver nota em dobro.',
  },
  FISCAL_ORIGIN_MODEL_MISMATCH: {
    status: 409,
    message: 'Este modelo de nota não serve para os itens desta operação: produto sai em NF-e (ou NFC-e no PDV) e serviço sai em NFS-e.',
  },
  FISCAL_ORIGIN_INCOMPLETE: {
    status: 422,
    message: 'Faltam dados para emitir a nota. Complete os cadastros indicados e abra a prévia de novo.',
  },
  FISCAL_ORIGIN_ESTABLISHMENT_REQUIRED: {
    status: 409,
    message: 'Esta empresa ainda não tem a matriz cadastrada. Cadastre a matriz (CNPJ, endereço e fuso) em Configurações fiscais.',
  },
} as const;

export type FiscalOriginErrorCode = keyof typeof ERRORS;
export const FISCAL_ORIGIN_ERROR_CODES = Object.keys(ERRORS) as FiscalOriginErrorCode[];
export const fiscalOriginErrorStatus = (code: FiscalOriginErrorCode): number => ERRORS[code].status;

export class FiscalOriginError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalOriginErrorCode, message?: string, readonly details: Record<string, unknown> = {}) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalOriginError';
    this.statusCode = ERRORS[code].status;
  }
}

/** Recusa com a lista do que falta (`details.gaps`). */
export function incomplete(gaps: readonly OriginGap[]): FiscalOriginError {
  const first = gaps[0]?.message;
  return new FiscalOriginError('FISCAL_ORIGIN_INCOMPLETE',
    first ? `Faltam dados para emitir a nota: ${first}${gaps.length > 1 ? ` (e mais ${gaps.length - 1})` : ''}` : undefined,
    { gaps: gaps.map((gap) => ({ ...gap })) });
}

/** Modelos que a venda, o contrato e o PDV emitem (os do motor da C3/C4). */
export const ORIGIN_DOCUMENT_TYPES = ['nfe', 'nfce', 'nfse', 'nfse_nacional'] as const satisfies readonly DocumentKind[];
export type OriginDocumentType = (typeof ORIGIN_DOCUMENT_TYPES)[number];

export const groupOfType = (type: OriginDocumentType): OriginItemGroup => (type === 'nfe' || type === 'nfce' ? 'produto' : 'servico');

/**
 * Links das telas onde se completa o cadastro, para as telas que existem hoje no roteador do front (conferidos pelo
 * `src/app/backend-navigation-target-contract.test.ts`): o produto e o cliente abrem pelo `?registro=` da lista, a venda pelo
 * `?documento=` de Vendas.
 */
export const ORIGIN_LINKS = {
  product: (id: string) => `/dashboard/produtos?registro=${encodeURIComponent(id)}`,
  party: (id: string) => `/dashboard/contatos?registro=${encodeURIComponent(id)}`,
  sale: (id: string) => `/dashboard/vendas?documento=${encodeURIComponent(id)}`,
  // F4-I5 (Configurações fiscais) troca pelo cadastro do estabelecimento; hoje, os dados da empresa.
  establishment: (_id: string) => '/dashboard/configuracoes?section=empresa',
  // F4-I5 (Configurações fiscais) troca pela lista de regras de operação; hoje, os dados da empresa.
  operationRules: '/dashboard/configuracoes?section=empresa',
} as const;
