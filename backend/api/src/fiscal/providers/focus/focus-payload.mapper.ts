/**
 * F4-D2: documento fiscal do DZ23 (centavos inteiros e alíquota em ppm) → corpo JSON da API v2 da Focus NFe.
 * É o ÚNICO lugar em que centavos viram decimal (`centsToDecimalString`) e ppm vira percentual
 * (`ppmToPercentString`). O documento chega do motor do servidor (D4/C3/C4), nunca do navegador.
 *
 * Nomes de campo só os da documentação pública do fornecedor:
 *  - `evidencias/F04/K1/fontes/focus-doc-api/reference_emitir_nfe.md` (NFeRequest), `reference_emitir_nfce.md`
 *    (NFCeRequest, ItemNFCe, FormaPagamentoNFCe), `reference_emitir_nfse.md` (NFSeRequest, Prestador, Tomador,
 *    Servico), `docs_ibs-e-cbs.md` (grupo IBS/CBS);
 *  - `evidencias/F04/D2/fontes/focus-campos-nfe/campos-nfe-NotaFiscalXML.html` (campos.focusnfe.com.br, tabela
 *    campo ↔ tag XML da NF-e 4.00: `pis_*`, `cofins_*`, `ipi_*`, `icms_*`, `formas_pagamento`).
 * Campo que a documentação não mostra não é enviado. A NFS-e Nacional (`/v2/nfsen`, DPS) não tem a tabela de
 * campos baixada: `toFocusPayload` recusa (`FOCUS_PAYLOAD_KIND_UNAVAILABLE`, aguardando documentação).
 *
 * O mapeamento copia só os campos conhecidos (lista fechada): qualquer chave extra do documento — inclusive
 * credencial colocada por engano — fica fora do corpo enviado.
 */

import { centsToDecimalString, decimalStringToCents, percentToPpm, ppmToPercentString } from '../../../../../shared/src/fiscal-math.js';
import { isValidAccessKey } from '../../../../../shared/src/fiscal-keys.js';
import { assertSafeCents } from '../../../../../shared/src/money.js';

export type FocusPayloadErrorCode = 'FOCUS_PAYLOAD_INVALID' | 'FOCUS_PAYLOAD_KIND_UNAVAILABLE' | 'FOCUS_PAYLOAD_UNMAPPED';

export class FocusPayloadError extends Error {
  readonly code: FocusPayloadErrorCode;
  readonly field: string | undefined;

  constructor(code: FocusPayloadErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'FocusPayloadError';
    this.code = code;
    this.field = field;
  }
}

export interface FocusAddressInput {
  street?: string;
  number?: string;
  /** `complemento_*` (tabela de campos da Focus: xCpl). */
  complement?: string;
  district?: string;
  cityName?: string;
  cityCode?: string;
  uf?: string;
  zip?: string;
  /** ONB-T16: `codigo_pais_*` (cPais, código do Banco Central) e `pais_*` (xPais) — só fora do Brasil (tabela de campos da Focus). */
  countryCode?: string;
  countryName?: string;
}

export interface FocusTaxGroupInput {
  /** CST (ou CSOSN no ICMS do Simples). */
  cst: string;
  baseCents?: number;
  ratePpm?: number;
  valueCents?: number;
}

export interface FocusIbsCbsInput {
  cst: string;
  classification: string;
  baseCents: number;
  ibsUfRatePpm: number;
  ibsUfCents: number;
  ibsMunRatePpm: number;
  ibsMunCents: number;
  cbsRatePpm: number;
  cbsCents: number;
  /**
   * gRed (redução da cClassTrib): `*_percentual_reducao_aliquota` (pRedAliq) e `*_aliquota_efetiva` (pAliqEfet) por tributo,
   * da tabela oficial da Focus. As alíquotas acima são as cheias.
   */
  reductions?: { ibsUf?: { reductionPpm: number; effectiveRatePpm: number }; ibsMun?: { reductionPpm: number; effectiveRatePpm: number };
    cbs?: { reductionPpm: number; effectiveRatePpm: number } };
}

/**
 * Partilha do ICMS com a UF de destino (DIFAL, grupo ICMSUFDest) — campos `icms_*_uf_destino`, `fcp_*_uf_destino`,
 * `icms_aliquota_interestadual`, `icms_percentual_partilha`, `icms_valor_uf_remetente` da tabela de campos da Focus.
 */
export interface FocusUfDestInput {
  baseCents: number;
  fcpBaseCents?: number;
  fcpRatePpm?: number;
  fcpCents?: number;
  internalRatePpm: number;
  interstateRatePpm: number;
  sharePpm: number;
  icmsCents: number;
}

export interface FocusNfeItemInput {
  number: number;
  productCode: string;
  description: string;
  ncm: string;
  cfop: string;
  unit: string;
  /** Quantidade em texto decimal com até 4 casas (padrão F2). */
  quantity: string;
  unitPriceCents: number;
  grossCents: number;
  discountCents?: number;
  /** Rateio do cabeçalho (`valor_frete`, `valor_seguro`, `valor_outras_despesas` do item). */
  freightCents?: number;
  insuranceCents?: number;
  otherCents?: number;
  /** GTIN (`codigo_barras_comercial`); ausente = a Focus trata como sem GTIN. */
  gtin?: string;
  cest?: string;
  /** `codigo_beneficio_fiscal` (cBenef). */
  benefitCode?: string;
  icms: FocusTaxGroupInput & {
    origin: string;
    /** `icms_modalidade_base_calculo` (modBC). */
    modBC?: string;
    /** `icms_reducao_base_calculo` (pRedBC). */
    baseReductionPpm?: number;
    /** CSOSN 101: `icms_aliquota_credito_simples` (pCredSN) e `icms_valor_credito_simples` (vCredICMSSN). */
    simplesCredit?: { ratePpm: number; valueCents: number };
    /** FCP próprio: `fcp_base_calculo` (só quando informada), `fcp_percentual`, `fcp_valor`. */
    fcp?: { baseCents?: number; ratePpm: number; valueCents: number };
    /**
     * ICMS-ST (CST 10/70, CSOSN 201/202/203): `icms_modalidade_base_calculo_st` (modBCST), `icms_margem_valor_adicionado_st`
     * (pMVAST), `icms_reducao_base_calculo_st` (pRedBCST), `icms_base_calculo_st` (vBCST), `icms_aliquota_st` (pICMSST) e`
     * `icms_valor_st` (vICMSST) da tabela oficial `campos-nfe-NotaFiscalXML.html`.
     */
    st?: { modBCST: string; mvaPpm: number; baseReductionPpm?: number; baseCents: number; ratePpm: number; valueCents: number };
  };
  ufDest?: FocusUfDestInput;
  pis?: FocusTaxGroupInput;
  cofins?: FocusTaxGroupInput;
  ipi?: FocusTaxGroupInput & { legalFramework?: string };
  ibsCbs?: FocusIbsCbsInput;
  approximateTaxesCents?: number;
}

export interface FocusNfePaymentInput {
  /** Código de `forma_pagamento` (tPag), dois dígitos. */
  method: string;
  amountCents: number;
  /** `indicador_pagamento` (indPag): 0 à vista, 1 a prazo. */
  indicator?: '0' | '1';
  /** `descricao_pagamento` (xPag), só com forma 99. */
  description?: string;
  /** `tipo_integracao` (tpIntegra): 1 integrado, 2 não integrado. */
  integration?: '1' | '2';
}

export interface FocusNfeTotalsInput {
  productsCents: number;
  totalCents: number;
  freightCents?: number;
  insuranceCents?: number;
  discountCents?: number;
  otherCents?: number;
  icmsBaseCents?: number;
  icmsCents?: number;
  ipiCents?: number;
  pisCents?: number;
  cofinsCents?: number;
  ibsCents?: number;
  cbsCents?: number;
  /** `fcp_valor_total`, `icms_valor_total_uf_destino`, `fcp_valor_total_uf_destino`, `icms_valor_total_uf_remetente`. */
  fcpCents?: number;
  icmsUfDestCents?: number;
  fcpUfDestCents?: number;
  icmsUfRemetCents?: number;
  /** `icms_base_calculo_st` (vBCST) e `icms_valor_total_st` (vST) dos totais. */
  stBaseCents?: number;
  stCents?: number;
}

export interface FocusNfeDocumentInput {
  kind: 'nfe' | 'nfce';
  operationNature: string;
  /** ISO 8601 com fuso do estabelecimento. */
  issuedAt: string;
  /** NF-e: 0 entrada, 1 saída. */
  documentType?: 0 | 1;
  /** NF-e: 1 normal, 2 complementar, 3 ajuste, 4 devolução. */
  purpose?: 1 | 2 | 3 | 4;
  /**
   * Chaves de acesso das notas referenciadas (refNFe): `notas_referenciadas[].chave_nfe` da tabela oficial da Focus
   * (`campos-nfe-NotaFiscalXML.html`, NotaReferenciadaXML). Obrigatório na complementar (2) e na devolução (4).
   */
  referencedAccessKeys?: string[];
  destination: 1 | 2 | 3;
  finalConsumer?: 0 | 1;
  buyerPresence: 0 | 1 | 2 | 3 | 4 | 9;
  /** `indicador_intermediario` (indIntermed, NT 2020.006): 0 sem intermediador. */
  intermediaryIndicator?: 0 | 1;
  freightMode: 0 | 1 | 2 | 9;
  emitter: {
    cnpj: string;
    stateRegistration?: string;
    taxRegime?: 1 | 2 | 3;
    name?: string;
    tradeName?: string;
    address?: FocusAddressInput;
  };
  /** NFC-e: consumidor não identificado = sem destinatário. */
  recipient?: {
    /** `estrangeiro` → `id_estrangeiro_destinatario` (idEstrangeiro, 5 a 20; ONB-T16). */
    document: { type: 'cnpj' | 'cpf' | 'estrangeiro'; value: string };
    name: string;
    stateRegistrationIndicator?: 1 | 2 | 9;
    stateRegistration?: string;
    /** `email_destinatario`. */
    email?: string;
    address?: FocusAddressInput;
  };
  items: FocusNfeItemInput[];
  totals: FocusNfeTotalsInput;
  payments: FocusNfePaymentInput[];
  additionalInfo?: string;
}

export interface FocusNfseDocumentInput {
  kind: 'nfse';
  issuedAt: string;
  /** Natureza da operação da NFS-e municipal (código 1..6 da documentação). */
  operationNature: '1' | '2' | '3' | '4' | '5' | '6';
  simplesNacional: boolean;
  specialRegime?: '1' | '2' | '3' | '4' | '5' | '6';
  provider: { cnpj: string; municipalRegistration: string; cityCode?: string };
  taker?: {
    /** `estrangeiro` → `id_estrangeiro_destinatario` (idEstrangeiro, 5 a 20; ONB-T16). */
    document: { type: 'cnpj' | 'cpf' | 'estrangeiro'; value: string };
    name: string;
    email?: string;
    municipalRegistration?: string;
    address?: FocusAddressInput;
  };
  service: {
    amountCents: number;
    deductionsCents?: number;
    /** `desconto_incondicionado`. */
    unconditionalDiscountCents?: number;
    issWithheld: boolean;
    issCents?: number;
    issWithheldCents?: number;
    issBaseCents?: number;
    issRatePpm?: number;
    pisCents?: number;
    cofinsCents?: number;
    inssCents?: number;
    irCents?: number;
    csllCents?: number;
    listItem: string;
    municipalTaxCode?: string;
    cnae?: string;
    description: string;
    cityCode: string;
    ibsCbs?: FocusIbsCbsInput;
  };
}

export interface FocusNfseNacionalDocumentInput {
  kind: 'nfse_nacional';
}

export type FocusDocumentInput = FocusNfeDocumentInput | FocusNfseDocumentInput | FocusNfseNacionalDocumentInput;

function fail(field: string, message: string): never {
  throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `${message} (campo ${field}).`, field);
}

function money(value: number, field: string): string {
  try {
    assertSafeCents(value, field);
  } catch {
    fail(field, 'Valor em centavos inválido');
  }
  if (value < 0) fail(field, 'Valor negativo não vai para a nota');
  return centsToDecimalString(value);
}

function percent(value: number, field: string): string {
  try {
    return ppmToPercentString(value);
  } catch {
    return fail(field, 'Alíquota em ppm inválida');
  }
}

function text(value: unknown, field: string, max = 2000): string {
  if (typeof value !== 'string' || value.trim().length === 0) fail(field, 'Texto obrigatório ausente');
  if (value.length > max) fail(field, `Texto maior que ${max} caracteres`);
  return value;
}

function digits(value: unknown, field: string, length: number | [number, number]): string {
  const [min, max] = Array.isArray(length) ? length : [length, length];
  if (typeof value !== 'string' || !new RegExp(`^\\d{${min},${max}}$`, 'u').test(value)) fail(field, 'Código numérico inválido');
  return value;
}

/** CNPJ com as 14 posições (alfanumérico pela NT Conjunta 2025.001: 12 [0-9A-Z] + 2 dígitos). */
function cnpj(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9A-Z]{12}\d{2}$/u.test(value)) fail(field, 'CNPJ inválido');
  return value;
}

function quantity(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{1,11}(\.\d{1,4})?$/u.test(value)) fail(field, 'Quantidade inválida (até 4 casas)');
  return value;
}

function optionalMoney(target: Record<string, unknown>, key: string, value: number | undefined, field: string): void {
  if (value !== undefined) target[key] = money(value, field);
}

function address(target: Record<string, unknown>, suffix: string, value: FocusAddressInput | undefined): void {
  if (!value) return;
  const pairs: Array<[keyof FocusAddressInput, string]> = [
    ['street', 'logradouro'], ['number', 'numero'], ['complement', 'complemento'], ['district', 'bairro'], ['cityName', 'municipio'],
    ['cityCode', 'codigo_municipio'], ['uf', 'uf'], ['zip', 'cep'], ['countryCode', 'codigo_pais'], ['countryName', 'pais'],
  ];
  for (const [from, to] of pairs) {
    const item = value[from];
    if (item !== undefined) target[`${to}_${suffix}`] = text(item, `${suffix}.${from}`, 200);
  }
}

/** Partilha do ICMS com a UF de destino (tabela de campos da Focus, grupo ICMSUFDest). */
function ufDestGroup(target: Record<string, unknown>, group: FocusUfDestInput, field: string): void {
  target.icms_base_calculo_uf_destino = money(group.baseCents, `${field}.baseCents`);
  optionalMoney(target, 'fcp_base_calculo_uf_destino', group.fcpBaseCents, `${field}.fcpBaseCents`);
  if (group.fcpRatePpm !== undefined) target.fcp_percentual_uf_destino = percent(group.fcpRatePpm, `${field}.fcpRatePpm`);
  target.icms_aliquota_interna_uf_destino = percent(group.internalRatePpm, `${field}.internalRatePpm`);
  target.icms_aliquota_interestadual = percent(group.interstateRatePpm, `${field}.interstateRatePpm`);
  target.icms_percentual_partilha = percent(group.sharePpm, `${field}.sharePpm`);
  optionalMoney(target, 'fcp_valor_uf_destino', group.fcpCents, `${field}.fcpCents`);
  target.icms_valor_uf_destino = money(group.icmsCents, `${field}.icmsCents`);
  target.icms_valor_uf_remetente = money(0, `${field}.senderCents`);
}

function taxGroup(target: Record<string, unknown>, prefix: 'icms' | 'pis' | 'cofins' | 'ipi', group: FocusTaxGroupInput, field: string): void {
  target[`${prefix}_situacao_tributaria`] = text(group.cst, `${field}.cst`, 3);
  optionalMoney(target, `${prefix}_base_calculo`, group.baseCents, `${field}.baseCents`);
  if (group.ratePpm !== undefined) {
    // NF-e 4.00 (campos.focusnfe.com.br): PIS/COFINS usam "*_aliquota_porcentual"; ICMS e IPI, "*_aliquota".
    const key = prefix === 'pis' || prefix === 'cofins' ? `${prefix}_aliquota_porcentual` : `${prefix}_aliquota`;
    target[key] = percent(group.ratePpm, `${field}.ratePpm`);
  }
  optionalMoney(target, `${prefix}_valor`, group.valueCents, `${field}.valueCents`);
}

function ibsCbs(target: Record<string, unknown>, group: FocusIbsCbsInput, field: string): void {
  target.ibs_cbs_situacao_tributaria = digits(group.cst, `${field}.cst`, 3);
  target.ibs_cbs_classificacao_tributaria = digits(group.classification, `${field}.classification`, 6);
  target.ibs_cbs_base_calculo = money(group.baseCents, `${field}.baseCents`);
  target.ibs_uf_aliquota = percent(group.ibsUfRatePpm, `${field}.ibsUfRatePpm`);
  target.ibs_uf_valor = money(group.ibsUfCents, `${field}.ibsUfCents`);
  target.ibs_mun_aliquota = percent(group.ibsMunRatePpm, `${field}.ibsMunRatePpm`);
  target.ibs_mun_valor = money(group.ibsMunCents, `${field}.ibsMunCents`);
  target.cbs_aliquota = percent(group.cbsRatePpm, `${field}.cbsRatePpm`);
  target.cbs_valor = money(group.cbsCents, `${field}.cbsCents`);
  for (const [key, prefix] of [['ibsUf', 'ibs_uf'], ['ibsMun', 'ibs_mun'], ['cbs', 'cbs']] as const) {
    const reduction = group.reductions?.[key];
    if (!reduction) continue;
    target[`${prefix}_percentual_reducao_aliquota`] = percent(reduction.reductionPpm, `${field}.reductions.${key}.reductionPpm`);
    target[`${prefix}_aliquota_efetiva`] = percent(reduction.effectiveRatePpm, `${field}.reductions.${key}.effectiveRatePpm`);
  }
}

function nfeItem(item: FocusNfeItemInput, index: number): Record<string, unknown> {
  const field = `items[${index}]`;
  if (!Number.isSafeInteger(item.number) || item.number < 1 || item.number > 990) fail(`${field}.number`, 'Número do item inválido');
  const out: Record<string, unknown> = {
    numero_item: String(item.number),
    codigo_produto: text(item.productCode, `${field}.productCode`, 60),
    descricao: text(item.description, `${field}.description`, 120),
    codigo_ncm: digits(item.ncm, `${field}.ncm`, 8),
    cfop: digits(item.cfop, `${field}.cfop`, 4),
    unidade_comercial: text(item.unit, `${field}.unit`, 6),
    quantidade_comercial: quantity(item.quantity, `${field}.quantity`),
    valor_unitario_comercial: money(item.unitPriceCents, `${field}.unitPriceCents`),
    unidade_tributavel: text(item.unit, `${field}.unit`, 6),
    quantidade_tributavel: quantity(item.quantity, `${field}.quantity`),
    valor_unitario_tributavel: money(item.unitPriceCents, `${field}.unitPriceCents`),
    valor_bruto: money(item.grossCents, `${field}.grossCents`),
    inclui_no_total: '1',
    icms_origem: digits(item.icms.origin, `${field}.icms.origin`, 1),
  };
  optionalMoney(out, 'valor_desconto', item.discountCents, `${field}.discountCents`);
  optionalMoney(out, 'valor_frete', item.freightCents, `${field}.freightCents`);
  optionalMoney(out, 'valor_seguro', item.insuranceCents, `${field}.insuranceCents`);
  optionalMoney(out, 'valor_outras_despesas', item.otherCents, `${field}.otherCents`);
  if (item.gtin !== undefined) out.codigo_barras_comercial = digits(item.gtin, `${field}.gtin`, [8, 14]);
  if (item.cest !== undefined) out.cest = digits(item.cest, `${field}.cest`, 7);
  if (item.benefitCode !== undefined) out.codigo_beneficio_fiscal = text(item.benefitCode, `${field}.benefitCode`, 10);
  taxGroup(out, 'icms', item.icms, `${field}.icms`);
  if (item.icms.modBC !== undefined) out.icms_modalidade_base_calculo = digits(item.icms.modBC, `${field}.icms.modBC`, 1);
  if (item.icms.baseReductionPpm !== undefined) out.icms_reducao_base_calculo = percent(item.icms.baseReductionPpm, `${field}.icms.baseReductionPpm`);
  if (item.icms.simplesCredit) {
    out.icms_aliquota_credito_simples = percent(item.icms.simplesCredit.ratePpm, `${field}.icms.simplesCredit.ratePpm`);
    out.icms_valor_credito_simples = money(item.icms.simplesCredit.valueCents, `${field}.icms.simplesCredit.valueCents`);
  }
  if (item.icms.fcp) {
    optionalMoney(out, 'fcp_base_calculo', item.icms.fcp.baseCents, `${field}.icms.fcp.baseCents`);
    out.fcp_percentual = percent(item.icms.fcp.ratePpm, `${field}.icms.fcp.ratePpm`);
    out.fcp_valor = money(item.icms.fcp.valueCents, `${field}.icms.fcp.valueCents`);
  }
  if (item.icms.st) {
    const st = item.icms.st;
    out.icms_modalidade_base_calculo_st = digits(st.modBCST, `${field}.icms.st.modBCST`, 1);
    out.icms_margem_valor_adicionado_st = percent(st.mvaPpm, `${field}.icms.st.mvaPpm`);
    if (st.baseReductionPpm !== undefined) out.icms_reducao_base_calculo_st = percent(st.baseReductionPpm, `${field}.icms.st.baseReductionPpm`);
    out.icms_base_calculo_st = money(st.baseCents, `${field}.icms.st.baseCents`);
    out.icms_aliquota_st = percent(st.ratePpm, `${field}.icms.st.ratePpm`);
    out.icms_valor_st = money(st.valueCents, `${field}.icms.st.valueCents`);
  }
  if (item.ufDest) ufDestGroup(out, item.ufDest, `${field}.ufDest`);
  if (item.pis) taxGroup(out, 'pis', item.pis, `${field}.pis`);
  if (item.cofins) taxGroup(out, 'cofins', item.cofins, `${field}.cofins`);
  if (item.ipi) {
    taxGroup(out, 'ipi', item.ipi, `${field}.ipi`);
    if (item.ipi.legalFramework !== undefined) out.ipi_codigo_enquadramento_legal = digits(item.ipi.legalFramework, `${field}.ipi.legalFramework`, 3);
  }
  if (item.ibsCbs) ibsCbs(out, item.ibsCbs, `${field}.ibsCbs`);
  optionalMoney(out, 'valor_total_tributos', item.approximateTaxesCents, `${field}.approximateTaxesCents`);
  return out;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function nfePayload(doc: FocusNfeDocumentInput): Record<string, unknown> {
  if (!Array.isArray(doc.items) || doc.items.length === 0 || doc.items.length > 990) fail('items', 'A nota precisa de 1 a 990 itens');
  if (!Array.isArray(doc.payments) || doc.payments.length === 0) fail('payments', 'Forma de pagamento obrigatória');
  // Itens primeiro (o erro aponta o campo do item); depois o total = soma dos itens, que o leiaute exige
  // (o motor arredonda por item e soma, regra global da F4).
  const items = doc.items.map(nfeItem);
  if (doc.totals.productsCents !== sum(doc.items.map((item) => item.grossCents))) {
    fail('totals.productsCents', 'Total dos produtos diferente da soma dos itens');
  }
  const out: Record<string, unknown> = {
    natureza_operacao: text(doc.operationNature, 'operationNature', 60),
    data_emissao: text(doc.issuedAt, 'issuedAt', 40),
    local_destino: String(doc.destination),
    presenca_comprador: String(doc.buyerPresence),
    modalidade_frete: String(doc.freightMode),
    cnpj_emitente: cnpj(doc.emitter.cnpj, 'emitter.cnpj'),
  };
  if (doc.kind === 'nfe') {
    out.tipo_documento = String(doc.documentType ?? 1);
    out.finalidade_emissao = String(doc.purpose ?? 1);
    out.consumidor_final = String(doc.finalConsumer ?? 0);
    const keys = doc.referencedAccessKeys ?? [];
    if ((doc.purpose === 2 || doc.purpose === 4) && keys.length === 0) fail('referencedAccessKeys', 'complementar e devolução referenciam a chave da nota original');
    if (keys.length > 500) fail('referencedAccessKeys', 'até 500 notas referenciadas');
    if (keys.length > 0) out.notas_referenciadas = keys.map((key, index) => {
      if (!isValidAccessKey(key)) fail(`referencedAccessKeys[${index}]`, 'chave de acesso com 44 posições e DV válido');
      return { chave_nfe: key };
    });
  }
  if (doc.intermediaryIndicator !== undefined) out.indicador_intermediario = String(doc.intermediaryIndicator);
  if (doc.emitter.stateRegistration !== undefined) out.inscricao_estadual_emitente = text(doc.emitter.stateRegistration, 'emitter.stateRegistration', 14);
  if (doc.emitter.taxRegime !== undefined) out.regime_tributario_emitente = String(doc.emitter.taxRegime);
  if (doc.emitter.name !== undefined) out.nome_emitente = text(doc.emitter.name, 'emitter.name', 60);
  if (doc.emitter.tradeName !== undefined) out.nome_fantasia_emitente = text(doc.emitter.tradeName, 'emitter.tradeName', 60);
  address(out, 'emitente', doc.emitter.address);
  if (doc.recipient) {
    const document = doc.recipient.document;
    if (document.type === 'cnpj') out.cnpj_destinatario = cnpj(document.value, 'recipient.document');
    else if (document.type === 'estrangeiro') out.id_estrangeiro_destinatario = text(document.value, 'recipient.document', 20);
    else out.cpf_destinatario = digits(document.value, 'recipient.document', 11);
    out.nome_destinatario = text(doc.recipient.name, 'recipient.name', 60);
    if (doc.recipient.stateRegistrationIndicator !== undefined) {
      out.indicador_inscricao_estadual_destinatario = String(doc.recipient.stateRegistrationIndicator);
    }
    if (doc.recipient.stateRegistration !== undefined) out.inscricao_estadual_destinatario = text(doc.recipient.stateRegistration, 'recipient.stateRegistration', 14);
    if (doc.recipient.email !== undefined) out.email_destinatario = text(doc.recipient.email, 'recipient.email', 60);
    address(out, 'destinatario', doc.recipient.address);
  } else if (doc.kind === 'nfe') {
    fail('recipient', 'NF-e exige destinatário');
  }
  out.items = items;
  out.formas_pagamento = doc.payments.map((payment, index) => {
    const entry: Record<string, unknown> = {
      forma_pagamento: digits(payment.method, `payments[${index}].method`, 2),
      valor_pagamento: money(payment.amountCents, `payments[${index}].amountCents`),
    };
    if (payment.indicator !== undefined) entry.indicador_pagamento = payment.indicator;
    if (payment.description !== undefined) entry.descricao_pagamento = text(payment.description, `payments[${index}].description`, 60);
    if (payment.integration !== undefined) entry.tipo_integracao = payment.integration;
    return entry;
  });
  const totals = doc.totals;
  out.valor_produtos = money(totals.productsCents, 'totals.productsCents');
  out.valor_total = money(totals.totalCents, 'totals.totalCents');
  optionalMoney(out, 'valor_frete', totals.freightCents, 'totals.freightCents');
  optionalMoney(out, 'valor_seguro', totals.insuranceCents, 'totals.insuranceCents');
  optionalMoney(out, 'valor_desconto', totals.discountCents, 'totals.discountCents');
  optionalMoney(out, 'valor_outras_despesas', totals.otherCents, 'totals.otherCents');
  optionalMoney(out, 'icms_base_calculo', totals.icmsBaseCents, 'totals.icmsBaseCents');
  optionalMoney(out, 'icms_valor_total', totals.icmsCents, 'totals.icmsCents');
  optionalMoney(out, 'valor_ipi', totals.ipiCents, 'totals.ipiCents');
  optionalMoney(out, 'valor_pis', totals.pisCents, 'totals.pisCents');
  optionalMoney(out, 'valor_cofins', totals.cofinsCents, 'totals.cofinsCents');
  optionalMoney(out, 'ibs_valor_total', totals.ibsCents, 'totals.ibsCents');
  optionalMoney(out, 'cbs_valor_total', totals.cbsCents, 'totals.cbsCents');
  optionalMoney(out, 'fcp_valor_total', totals.fcpCents, 'totals.fcpCents');
  optionalMoney(out, 'icms_valor_total_uf_destino', totals.icmsUfDestCents, 'totals.icmsUfDestCents');
  optionalMoney(out, 'fcp_valor_total_uf_destino', totals.fcpUfDestCents, 'totals.fcpUfDestCents');
  optionalMoney(out, 'icms_valor_total_uf_remetente', totals.icmsUfRemetCents, 'totals.icmsUfRemetCents');
  optionalMoney(out, 'icms_base_calculo_st', totals.stBaseCents, 'totals.stBaseCents');
  optionalMoney(out, 'icms_valor_total_st', totals.stCents, 'totals.stCents');
  if (doc.additionalInfo !== undefined) out.informacoes_adicionais_contribuinte = text(doc.additionalInfo, 'additionalInfo', 5000);
  return out;
}

function nfsePayload(doc: FocusNfseDocumentInput): Record<string, unknown> {
  const service = doc.service;
  const servico: Record<string, unknown> = {
    valor_servicos: money(service.amountCents, 'service.amountCents'),
    iss_retido: service.issWithheld === true,
    item_lista_servico: text(service.listItem, 'service.listItem', 10),
    discriminacao: text(service.description, 'service.description', 2000),
    codigo_municipio: digits(service.cityCode, 'service.cityCode', 7),
  };
  optionalMoney(servico, 'valor_deducoes', service.deductionsCents, 'service.deductionsCents');
  optionalMoney(servico, 'desconto_incondicionado', service.unconditionalDiscountCents, 'service.unconditionalDiscountCents');
  optionalMoney(servico, 'valor_iss', service.issCents, 'service.issCents');
  optionalMoney(servico, 'valor_iss_retido', service.issWithheldCents, 'service.issWithheldCents');
  optionalMoney(servico, 'base_calculo', service.issBaseCents, 'service.issBaseCents');
  if (service.issRatePpm !== undefined) servico.aliquota = percent(service.issRatePpm, 'service.issRatePpm');
  optionalMoney(servico, 'valor_pis', service.pisCents, 'service.pisCents');
  optionalMoney(servico, 'valor_cofins', service.cofinsCents, 'service.cofinsCents');
  optionalMoney(servico, 'valor_inss', service.inssCents, 'service.inssCents');
  optionalMoney(servico, 'valor_ir', service.irCents, 'service.irCents');
  optionalMoney(servico, 'valor_csll', service.csllCents, 'service.csllCents');
  if (service.municipalTaxCode !== undefined) servico.codigo_tributario_municipio = text(service.municipalTaxCode, 'service.municipalTaxCode', 20);
  if (service.cnae !== undefined) servico.codigo_cnae = digits(service.cnae, 'service.cnae', 7);
  if (service.ibsCbs) ibsCbs(servico, service.ibsCbs, 'service.ibsCbs');

  const prestador: Record<string, unknown> = {
    cnpj: cnpj(doc.provider.cnpj, 'provider.cnpj'),
    inscricao_municipal: text(doc.provider.municipalRegistration, 'provider.municipalRegistration', 20),
  };
  if (doc.provider.cityCode !== undefined) prestador.codigo_municipio = digits(doc.provider.cityCode, 'provider.cityCode', 7);

  const out: Record<string, unknown> = {
    data_emissao: text(doc.issuedAt, 'issuedAt', 40),
    natureza_operacao: doc.operationNature,
    optante_simples_nacional: doc.simplesNacional === true,
    prestador,
    servico,
  };
  if (doc.specialRegime !== undefined) out.regime_especial_tributacao = doc.specialRegime;
  if (doc.taker) {
    const tomador: Record<string, unknown> = { razao_social: text(doc.taker.name, 'taker.name', 150) };
    if (doc.taker.document.type === 'cnpj') tomador.cnpj = cnpj(doc.taker.document.value, 'taker.document');
    else tomador.cpf = digits(doc.taker.document.value, 'taker.document', 11);
    if (doc.taker.email !== undefined) tomador.email = text(doc.taker.email, 'taker.email', 80);
    if (doc.taker.municipalRegistration !== undefined) tomador.inscricao_municipal = text(doc.taker.municipalRegistration, 'taker.municipalRegistration', 20);
    if (doc.taker.address) {
      const endereco: Record<string, unknown> = {};
      const pairs: Array<[keyof FocusAddressInput, string]> = [
        ['street', 'logradouro'], ['number', 'numero'], ['complement', 'complemento'], ['district', 'bairro'], ['cityCode', 'codigo_municipio'], ['uf', 'uf'],
        ['zip', 'cep'],
      ];
      for (const [from, to] of pairs) {
        const item = doc.taker.address[from];
        if (item !== undefined) endereco[to] = text(item, `taker.address.${from}`, 200);
      }
      tomador.endereco = endereco;
    }
    out.tomador = tomador;
  }
  return out;
}

/** Documento do DZ23 → corpo da Focus. Lança `FocusPayloadError` (nunca envia documento incompleto). */
export function toFocusPayload(doc: FocusDocumentInput): Record<string, unknown> {
  if (!doc || typeof doc !== 'object') fail('document', 'Documento ausente');
  switch (doc.kind) {
    case 'nfe':
    case 'nfce':
      return nfePayload(doc);
    case 'nfse':
      return nfsePayload(doc);
    case 'nfse_nacional':
      throw new FocusPayloadError(
        'FOCUS_PAYLOAD_KIND_UNAVAILABLE',
        'NFS-e Nacional pela Focus aguarda a tabela de campos da DPS (não baixada na K1); use o piloto open_notas_br.',
        'kind',
      );
    default:
      return fail('kind', 'Modelo de documento desconhecido');
  }
}

/** Volta (só para conferência e teste de ida e volta): decimal da Focus → centavos; percentual → ppm. */
export function focusDecimalToCents(value: unknown): number {
  if (typeof value !== 'string') throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', 'Valor decimal da Focus ausente.');
  return decimalStringToCents(value);
}

export function focusPercentToPpm(value: unknown): number {
  if (typeof value !== 'string') throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', 'Percentual da Focus ausente.');
  return percentToPpm(value);
}
