/**
 * NF-e (55) e NFC-e (65): do `dz23-documento-fiscal/1` para uma VISÃO NORMALIZADA do leiaute (MOC 7.0 Anexo I; NT
 * 2025.002 v1.61 para IBS/CBS), que os dois emissores só "desenham" no formato deles (`open-notas/v2/translate/nfe.ts`,
 * `focus/translate/nfe.ts`). Uma decisão por campo, num lugar só; sem rede, banco nem relógio.
 *
 * Tabela das decisões (campo do leiaute ← documento do DZ23):
 *   ide.natOp ← operacao.nome · ide.mod ← modelo (55/65) · ide.cUF ← UF do estabelecimento (código IBGE)
 *   ide.tpNF ← tipoOperacao (entrada 0, saída 1; padrão 1) · ide.finNFe ← finalidade (normal/remessa 1, complementar 2,
 *   ajuste 3, devolução 4) · ide.NFref.refNFe ← referencias[].chaveAcesso
 *   ide.idDest ← UF do destinatário × UF do estabelecimento (interna 1, interestadual 2, exterior 3; NFC-e sempre 1)
 *   ide.indFinal ← destinatario.consumidorFinal (NFC-e sempre 1) · ide.indPres ← complementar/ajuste 0; NFC-e e PDV 1;
 *   venda pelo sistema 9 · ide.indIntermed ← 0 (venda própria, sem marketplace) quando indPres é 2, 3, 4 ou 9 (NT 2020.006)
 *   ide.tpEmis ← 1 sempre (contingência é do emissor, ONB-043) · ide.tpImp ← 1 (NF-e) / 4 (NFC-e) · ide.cMunFG ← município
 *   do estabelecimento · ide.procEmi 0 · ide.verProc DZ23-F4 · número e série: do emissor (ONB-023)
 *   emit ← identificacao.emitente + estabelecimento.crt · dest ← identificacao.destinatario + destinatario.contribuinteIcms
 *   det.prod ← item + identificacao.itens (código, unidade, GTIN; sem GTIN = "SEM GTIN", NT 2017.001) + rateio (vFrete,
 *   vSeg, vOutro; vDesc = desconto do item + desconto rateado do cabeçalho)
 *   det.imposto.ICMS ← linha `icms` (ou a regra de operação quando não há linha): CST 00 (ICMS00, modBC 3 = valor da
 *   operação), 10 (ICMS10), 20 (ICMS20 com o pRedBC que o motor usou — `detalhe.reducaoBasePpm` — ou o da regra de operação),
 *   70 (ICMS70), 40/41/50 (ICMS40), 60 (ICMS60, só consumidor final), CSOSN 101 (ICMSSN101 com pCredSN/vCredICMSSN), 201 (ICMSSN201), 202/203
 *   (ICMSSN202), 102/103/300/400 (ICMSSN102), 500 (ICMSSN500, só consumidor final); linha `fcp` sem DIFAL → pFCP/vFCP do grupo
 *   ST ← linha `icms_st`: modBCST 4 (margem de valor agregado: o motor só calcula pela MVA), pMVAST e pRedBCST do
 *   `detalhe`, vBCST/pICMSST/vICMSST da linha; vBCST e vST somam nos totais e o vST no vNF
 *   det.imposto.ICMSUFDest ← linhas `icms_difal` (+ `fcp` do destino): pICMSUFDest = diferença + interestadual, pICMSInter
 *   = alíquota da linha `icms` (regime normal) ou `detalhe.aliquotaInterestadualPpm` da DIFAL (Simples), pICMSInterPart = 100 %
 *   (ADCT art. 99, desde 2019), vICMSUFRemet = 0
 *   det.imposto.PIS/COFINS ← linhas `pis`/`cofins` (CST 01/02: Aliq) ou a regra de operação (04–09: NT; 49–99: Outr zerado)
 *   det.imposto.IBSCBS ← item.reforma + linhas `ibs_uf`, `ibs_mun`, `cbs`: CST 000 com valores; CST com redução da cClassTrib
 *   → alíquota cheia + gRed (pRedAliq, pAliqEfet) do `detalhe`; CST sem linha = só CST e cClassTrib, sem destaque
 *   total.ICMSTot / IBSCBSTot ← soma dos itens; vNF = vProd − vDesc + vST + vFrete + vSeg + vOutro + vIPI (W16-10)
 *   e TEM de ser igual a totais.documentoCents do motor · transp.modFrete ← frete na nota 0 (por conta do emitente), senão 9
 *   R27 (CBS e IBS por fora): vItem e vNFTot ← `payableOf`; pagamento e vTroco fecham no vNFTot; vProd e vNF seguem sem CBS e IBS
 *   pag.detPag ← identificacao.pagamentos (`paymentLines`) · infAdic.infCpl ← informações adicionais + tributos aproximados por esfera + motivo do complemento
 *   det.imposto.vTotTrib ← tributosAproximados (Lei 12.741/2012; o emissor soma o total)
 *
 * Recusas (sem fonte no documento — ver "Pendências do tradutor"): ST sem a MVA, CST 30 e outros CST/CSOSN fora da lista,
 * CST 20/70 sem o percentual de redução, CST 60/CSOSN 500 com contribuinte (sem o ICMS-ST retido), IPI sem o cEnq, IS (CST e cClassTrib do IS), IBS/CBS com CST diferente de 000 sem os
 * componentes da redução (diferimento, regimes específicos), destinatário no exterior sem o país do Banco Central ou sem o NIF/motivo.
 * Exterior (ONB-T16): dest.idEstrangeiro ← identificacao.destinatario.nif (vazio só com motivoSemNif) · indIEDest 9 · enderDest com cMun
 * 9999999, xMun EXTERIOR, UF EX, cPais ← endereco.paisBacen e xPais ← endereco.nomePais (tabela pais_bacen).
 */
import {
  approximateTotalOf,
  FiscalTranslationError,
  identificationOf,
  invalidDocument,
  itemIdentity,
  lineOf,
  linesOf,
  missing,
  optionalText,
  changeOf,
  paymentLines,
  quantityDec,
  requireText,
  UF_IBGE,
  unitPriceDec,
  unsupported,
  usesCsosn,
  type Dz23Address,
  type Dz23FiscalDocument,
  type Dz23Item,
  type Dz23TaxLine,
  type PaymentLine,
} from './dz23-document.js';
import { taxOf } from '../../../../../shared/src/fiscal-math.js';
import { formatBRL } from '../../../../../shared/src/money.js';
import { CENQ_PATTERN, cenqCstConflict } from '../../../../../shared/src/ipi-cenq.js';
import { BACEN_BRAZIL, NFE_FOREIGN_ID_PATTERN, isBacenCountryCode } from '../../../../../shared/src/pais-bacen.js';

export interface NfeIcmsView {
  group: 'ICMS00' | 'ICMS10' | 'ICMS20' | 'ICMS40' | 'ICMS60' | 'ICMS70' | 'ICMSSN101' | 'ICMSSN102' | 'ICMSSN201' | 'ICMSSN202' | 'ICMSSN500' | 'ICMSSN900';
  orig: string;
  /** CST (regime normal) ou CSOSN (Simples), conforme o grupo. */
  code: string;
  baseCents?: number;
  ratePpm?: number;
  valueCents?: number;
  baseReductionPpm?: number;
  creditRatePpm?: number;
  creditCents?: number;
  fcp?: { baseCents: number; ratePpm: number; valueCents: number };
  /** ICMS-ST (CST 10/70, CSOSN 201/202/203): modBCST 4 = margem de valor agregado (o motor só calcula pela MVA). */
  st?: NfeIcmsStView;
}

export interface NfeIcmsStView {
  modBCST: '4';
  mvaPpm: number;
  baseReductionPpm: number | null;
  baseCents: number;
  ratePpm: number;
  valueCents: number;
}

export interface NfeUfDestView {
  baseCents: number;
  fcp: { baseCents: number; ratePpm: number; valueCents: number } | null;
  internalRatePpm: number;
  interstateRatePpm: number;
  sharePpm: number;
  icmsCents: number;
}

export interface NfePisCofinsView {
  group: 'Aliq' | 'NT' | 'Outr';
  cst: string;
  baseCents: number;
  ratePpm: number;
  valueCents: number;
}

/** Alíquota de IBS/CBS: `ratePpm` = a cheia do leiaute (pIBSUF, pIBSMun, pCBS); `reduction` = gRed (pRedAliq e pAliqEfet). */
export interface NfeIbsCbsRateView {
  ratePpm: number;
  valueCents: number;
  reduction: null | { reductionPpm: number; effectiveRatePpm: number };
}

export interface NfeIbsCbsView {
  cst: string;
  cClassTrib: string;
  values: null | {
    baseCents: number;
    ibsUf: NfeIbsCbsRateView;
    ibsMun: NfeIbsCbsRateView;
    cbs: NfeIbsCbsRateView;
  };
}

/**
 * ONB-T13: IPI do item (MOC 7.0 Anexo I, grupo O): `cEnq` (O06) + IPITrib (CST 50 com a linha do motor: vBC, pIPI, vIPI) ou
 * IPINT (CST 51-55, sem destaque).
 */
export type NfeIpiView =
  | { group: 'IPITrib'; cEnq: string; cst: string; baseCents: number; ratePpm: number; valueCents: number }
  | { group: 'IPINT'; cEnq: string; cst: string };

export interface NfeItemView {
  number: number;
  itemId: string;
  code: string;
  gtin: string | null;
  description: string;
  ncm: string;
  cest: string | null;
  cfop: string;
  cBenef: string | null;
  /** `cAtivSN` (NT 2026.005, 2.2): '01' = revenda e venda de produção própria (Anexo I); ver `simplesActivityOf`. `null` = não informa. */
  simplesActivity: '01' | null;
  unit: string;
  quantityDec: string;
  unitCents: number;
  /** R27: unitário com casas decimais; vai no lugar do `unitCents`. */
  unitDec: string | null;
  grossCents: number;
  discountCents: number;
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  /** Lei 12.741/2012 (`vTotTrib`, M02); `null` = sem tabela vigente. */
  approximateTaxCents: number | null;
  icms: NfeIcmsView;
  ufDest: NfeUfDestView | null;
  /** `null` = nota sem o grupo (tributo extinto, R27). */
  pis: NfePisCofinsView | null;
  cofins: NfePisCofinsView | null;
  ibsCbs: NfeIbsCbsView | null;
  /** `null` = sem IPI na regra de operação (nem linha, nem CST 51-55). */
  ipi: NfeIpiView | null;
  /** R27: vItem (NT 2025.002 v1.62, VB01-10), com CBS e IBS. `null` = nota que não leva os totais da reforma. */
  totalCents: number | null;
}

export interface NfeAddressView {
  street: string;
  number: string;
  complement: string | null;
  district: string;
  cityIbge: string;
  uf: string;
  zip: string | null;
  /**
   * ONB-T16: exterior (MOC 7.0 Anexo I, enderDest): cMun 9999999, xMun EXTERIOR, UF EX e o país do Banco Central (cPais/xPais);
   * `null` no Brasil (o emissor completa 1058/BRASIL, ONB-T05).
   */
  country: { code: string; name: string } | null;
}

/** Município, nome e UF que o leiaute pede no endereço do exterior (MOC 7.0 Anexo I, enderDest: cMun, xMun, UF). */
export const NFE_FOREIGN_CITY = { cityIbge: '9999999', cityName: 'EXTERIOR', uf: 'EX' } as const;

export interface NfeRecipientView {
  /** `estrangeiro` = idEstrangeiro (ONB-T16): `document` é o NIF, ou vazio quando o cadastro diz o motivo de não ter. */
  documentKind: 'cnpj' | 'cpf' | 'estrangeiro';
  document: string;
  name: string;
  indIEDest: '1' | '2' | '9';
  stateRegistration: string | null;
  municipalRegistration: string | null;
  email: string | null;
  address: NfeAddressView | null;
}

export interface NfeView {
  model: 'nfe' | 'nfce';
  dhEmi: string;
  natOp: string;
  cUF: string;
  tpNF: '0' | '1';
  idDest: '1' | '2' | '3';
  cMunFG: string;
  tpImp: '1' | '4';
  finNFe: '1' | '2' | '3' | '4';
  indFinal: '0' | '1';
  indPres: '0' | '1' | '9';
  indIntermed: '0' | null;
  references: string[];
  modFrete: '0' | '9';
  emitter: { cnpj: string; name: string; stateRegistration: string; municipalRegistration: string | null; crt: string; tpRegimeIbsCbs: '1' | null; address: NfeAddressView };
  recipient: NfeRecipientView | null;
  items: NfeItemView[];
  totals: {
    productsCents: number; discountCents: number; freightCents: number; insuranceCents: number; otherCents: number;
    icmsBaseCents: number; icmsCents: number; fcpCents: number; icmsUfDestCents: number; fcpUfDestCents: number; stBaseCents: number; stCents: number;
    pisCents: number; cofinsCents: number; ipiCents: number; documentCents: number;
    ibsCbs: null | { baseCents: number; ibsUfCents: number; ibsMunCents: number; cbsCents: number };
    /** R27: vNFTot (NT 2025.002 v1.61, W60-10) = soma dos vItem. `null` = nota sem CBS nem IBS cobrados. */
    payableCents: number | null;
  };
  payments: PaymentLine[];
  /** R27: vTroco (YA09). */
  changeCents: number | null;
  additionalInfo: string | null;
}

const FINALITY: Readonly<Record<Dz23FiscalDocument['finalidade'], NfeView['finNFe']>> = Object.freeze({
  normal: '1', remessa: '1', complementar: '2', ajuste: '3', devolucao: '4',
});

/** Alíquotas interestaduais válidas no grupo ICMSUFDest (MOC 7.0 Anexo I, NA09: 4, 7 ou 12 %). */
const INTERSTATE_RATES: ReadonlySet<number> = new Set([40_000, 70_000, 120_000]);
/** pICMSInterPart: 100 % para a UF de destino a partir de 2019 (EC 87/2015; ADCT art. 99, V). */
const SHARE_DESTINATION_PPM = 1_000_000;

const digitsOnly = (value: string | null | undefined): string | null => (typeof value === 'string' && value.replace(/\D/gu, '') !== '' ? value.replace(/\D/gu, '') : null);

function addressOf(address: Dz23Address | null, field: string, what: string): NfeAddressView {
  if (!address) return missing(field, `Falta o endereço ${what}. Complete o cadastro e emita de novo.`);
  if (address.pais !== 'BR') return foreignAddressOf(address, field, what);
  const cityIbge = address.municipioIbge;
  if (!cityIbge || !/^\d{7}$/u.test(cityIbge)) missing(`${field}.municipioIbge`, `Falta o município (código IBGE) do endereço ${what}. Complete o cadastro.`);
  const uf = address.uf;
  if (!uf || !Object.hasOwn(UF_IBGE, uf)) missing(`${field}.uf`, `Falta a UF do endereço ${what}. Complete o cadastro.`);
  const zip = digitsOnly(address.cep);
  return {
    street: requireText(address.logradouro, `${field}.logradouro`, `Falta o logradouro do endereço ${what}. Complete o cadastro.`).slice(0, 60),
    number: requireText(address.numero, `${field}.numero`, `Falta o número do endereço ${what} (use "SN" quando não houver). Complete o cadastro.`).slice(0, 60),
    complement: optionalText(address.complemento, 60) ?? null,
    district: requireText(address.bairro, `${field}.bairro`, `Falta o bairro do endereço ${what}. Complete o cadastro.`).slice(0, 60),
    cityIbge,
    uf,
    zip: zip && zip.length === 8 ? zip : null,
    country: null,
  };
}

/**
 * ONB-T16: endereço no exterior (MOC 7.0 Anexo I, enderDest): cMun 9999999, xMun EXTERIOR, UF EX, cPais = o código do Banco
 * Central ESCOLHIDO no cadastro (tabela `pais_bacen`; nunca deduzido do ISO2) e xPais = o nome dele na tabela. Sem CEP.
 */
function foreignAddressOf(address: Dz23Address, field: string, what: string): NfeAddressView {
  const code = address.paisBacen ?? null;
  if (!code || !isBacenCountryCode(code) || code === BACEN_BRAZIL) {
    missing(`${field}.paisBacen`, `Endereço ${what} no exterior: falta o país do Banco Central (cPais). Escolha o país no endereço do cadastro e emita de novo.`);
  }
  const name = optionalText(address.nomePais, 60);
  if (!name) {
    missing(`${field}.nomePais`, `O país ${code} do endereço ${what} não está na tabela de países do Banco Central carregada no DZ23. Carregue as tabelas fiscais.`);
  }
  return {
    street: requireText(address.logradouro, `${field}.logradouro`, `Falta o logradouro do endereço ${what}. Complete o cadastro.`).slice(0, 60),
    number: requireText(address.numero, `${field}.numero`, `Falta o número do endereço ${what} (use "SN" quando não houver). Complete o cadastro.`).slice(0, 60),
    complement: optionalText(address.complemento, 60) ?? null,
    district: requireText(address.bairro, `${field}.bairro`, `Falta o bairro (ou região) do endereço ${what}. Complete o cadastro.`).slice(0, 60),
    cityIbge: NFE_FOREIGN_CITY.cityIbge,
    uf: NFE_FOREIGN_CITY.uf,
    zip: null,
    country: { code, name },
  };
}

/** Linha de ICMS-ST do motor → grupo da ST (sem a MVA no documento, nada é inventado: recusa). */
function stViewOf(line: Dz23TaxLine, index: number): NfeIcmsStView {
  const mva = line.detalhe?.mvaPpm;
  if (mva === undefined) {
    missing(`itens[${index}].impostos.icms_st`, 'ICMS-ST sem a margem de valor agregado (MVA) usada no cálculo. Abra a prévia e emita de novo.');
  }
  const reduction = line.detalhe?.reducaoBaseStPpm ?? 0;
  return { modBCST: '4', mvaPpm: mva, baseReductionPpm: reduction > 0 ? reduction : null, baseCents: line.baseCents, ratePpm: line.aliquotaPpm, valueCents: line.valorCents };
}

/**
 * CST 60 / CSOSN 500 (ICMS cobrado antes por substituição tributária) — fonte: MOC 7.0, Anexo I (Leiaute e Regras de
 * Validação da NF-e e da NFC-e), grupos ICMS60 (N08) e ICMSSN500 (N10g): vBCSTRet, pST, vICMSSubstituto e vICMSSTRet são um
 * grupo OPCIONAL ("o valor pode ser omitido quando a legislação não exigir a sua informação", NT 2011/004); a regra de
 * validação de N12/N12a (rejeição 938, NT 2018.005 v1.30) os exige quando a operação NÃO é com consumidor final
 * (indFinal = 0), a critério da UF. O DZ23 não guarda o ICMS-ST retido da compra: com consumidor final vai só orig e o código;
 * com contribuinte, recusa antes de enviar (nada é inventado).
 */
function retainedStGuard(doc: Dz23FiscalDocument, field: string, label: string): void {
  if (doc.modelo === 'nfce' || doc.destinatario.consumidorFinal) return;
  missing(field, `${label} para contribuinte (não consumidor final): o leiaute pede a base, a alíquota e o valor do ICMS-ST retido na operação `
    + 'anterior (vBCSTRet, pST, vICMSSTRet), e o DZ23 ainda não guarda esses valores da compra. Emita esta nota fora do DZ23 por enquanto ou fale com o contador.');
}

function icmsView(doc: Dz23FiscalDocument, item: Dz23Item, index: number): { icms: NfeIcmsView; ufDest: NfeUfDestView | null } {
  const field = `itens[${index}].impostos.icms`;
  if (item.origem === null || !Number.isInteger(item.origem) || item.origem < 0 || item.origem > 8) {
    missing(`itens[${index}].origem`, 'Falta a origem da mercadoria (0 a 8) no cadastro do produto. Complete o produto.');
  }
  const orig = String(item.origem);
  const line = linesOf(item, 'icms').find((entry) => !entry.informativo) ?? null;
  const informative = linesOf(item, 'icms').find((entry) => entry.informativo) ?? null;
  const stLine = lineOf(item, 'icms_st', `itens[${index}].impostos.icms_st`);
  const config = doc.operacao.impostos?.icms ?? null;
  const simples = usesCsosn(doc.estabelecimento.crt);
  const code = line?.cst ?? informative?.cst ?? stLine?.cst ?? (simples ? config?.csosn : config?.cst) ?? null;
  if (!code) missing(field, 'A regra de operação não diz o CST/CSOSN do ICMS. O contador completa a regra de operação.');
  const st = stLine ? stViewOf(stLine, index) : null;
  const ST_CODES = ['10', '70', '201', '202', '203'];
  if (st && !ST_CODES.includes(code)) invalidDocument(`itens[${index}].impostos.icms_st`, `ICMS-ST calculado com o CST/CSOSN ${code}, que não tem ST. Abra a prévia de novo.`);
  if (!st && ST_CODES.includes(code)) invalidDocument(field, `CST/CSOSN ${code} sem a linha de ICMS-ST calculada. Abra a prévia de novo.`);
  const fcpLines = linesOf(item, 'fcp');
  const difal = lineOf(item, 'icms_difal', `itens[${index}].impostos.icms_difal`);
  if (fcpLines.length > 1) invalidDocument(`itens[${index}].impostos.fcp`, 'Mais de uma linha de FCP no item. Abra a prévia e emita de novo.');
  const fcp = fcpLines[0] ?? null;
  const ownFcp = fcp && !difal ? { baseCents: fcp.baseCents, ratePpm: fcp.aliquotaPpm, valueCents: fcp.valorCents } : undefined;
  // pRedBC: o percentual que o motor usou (regra de operação ou regra do ICMS, ONB-T12); sem ele, o da regra de operação.
  const reductionOf = (own: Dz23TaxLine) => own.detalhe?.reducaoBasePpm ?? config?.reducaoBasePpm ?? 0;
  const own = (group: 'ICMS00' | 'ICMS10' | 'ICMS20' | 'ICMS70'): NfeIcmsView => {
    if (!line) invalidDocument(field, `CST ${code} sem a linha de ICMS calculada. Abra a prévia e emita de novo.`);
    const reduced = group === 'ICMS20' || group === 'ICMS70';
    const reduction = reduced ? reductionOf(line) : 0;
    if (reduced && reduction <= 0) {
      unsupported(field, `CST ${code} sem o percentual de redução da base (pRedBC) no documento. Abra a prévia e emita de novo; se persistir, o contador `
        + 'confere a redução na regra de operação ou na regra do ICMS.');
    }
    return { group, orig, code, baseCents: line.baseCents, ratePpm: line.aliquotaPpm, valueCents: line.valorCents, ...(reduced ? { baseReductionPpm: reduction } : {}),
      ...(ownFcp ? { fcp: ownFcp } : {}), ...(st ? { st } : {}) };
  };

  let icms: NfeIcmsView;
  if (code.length === 3) {
    if (ownFcp) unsupported(`itens[${index}].impostos.fcp`, 'FCP com CSOSN: o grupo do Simples não leva FCP próprio. Fale com o contador.');
    if (code === '101' || code === '201') {
      if (!informative) missing(field, `CSOSN ${code} pede a alíquota do crédito do Simples (pCredSN) na regra de operação. O contador completa a regra.`);
      icms = { group: code === '101' ? 'ICMSSN101' : 'ICMSSN201', orig, code, creditRatePpm: informative.aliquotaPpm, creditCents: informative.valorCents,
        ...(st ? { st } : {}) };
    } else if (code === '202' || code === '203') {
      icms = { group: 'ICMSSN202', orig, code, st: st! };
    } else if (['102', '103', '300', '400'].includes(code)) {
      icms = { group: 'ICMSSN102', orig, code };
    } else if (code === '500') {
      retainedStGuard(doc, field, 'CSOSN 500');
      icms = { group: 'ICMSSN500', orig, code };
    } else if (code === '900' && doc.estabelecimento.crt === '4' && doc.finalidade === 'devolucao') {
      // R27-JAN: devolução do MEI (NT 2024.001 v1.20, N12a-90); só orig e CSOSN são obrigatórios no grupo (MOC 7.0 Anexo I, N10h).
      icms = { group: 'ICMSSN900', orig, code };
    } else {
      return unsupported(field, `CSOSN ${code} ainda não vai no documento do DZ23 (só 101, 102, 103, 201, 202, 203, 300, 400 e 500). Fale com o contador.`);
    }
  } else if (code === '00') {
    icms = own('ICMS00');
  } else if (code === '10') {
    icms = own('ICMS10');
  } else if (code === '20') {
    icms = own('ICMS20');
  } else if (code === '70') {
    icms = own('ICMS70');
  } else if (['40', '41', '50'].includes(code)) {
    icms = { group: 'ICMS40', orig, code };
  } else if (code === '60') {
    retainedStGuard(doc, field, 'CST 60');
    icms = { group: 'ICMS60', orig, code };
  } else {
    return unsupported(field, `CST ${code} do ICMS (diferimento ou outros) ainda não vai no documento do DZ23. Fale com o contador.`);
  }

  let ufDest: NfeUfDestView | null = null;
  if (difal) {
    // pICMSInter: a do ICMS próprio (regime normal) ou a que o motor guardou na linha da DIFAL (Simples, sem ICMS próprio; ONB-T17).
    const interstate = line && code.length === 2 ? line.aliquotaPpm : difal.detalhe?.aliquotaInterestadualPpm;
    if (interstate === undefined) {
      unsupported(`itens[${index}].impostos.icms_difal`, 'DIFAL sem a alíquota interestadual no documento. Abra a prévia e emita de novo.');
    }
    if (!INTERSTATE_RATES.has(interstate)) invalidDocument(field, 'Alíquota interestadual do ICMS fora de 4, 7 ou 12 %. Confira a regra de operação.');
    ufDest = {
      baseCents: difal.baseCents, fcp: fcp ? { baseCents: fcp.baseCents, ratePpm: fcp.aliquotaPpm, valueCents: fcp.valorCents } : null,
      internalRatePpm: difal.aliquotaPpm + interstate, interstateRatePpm: interstate, sharePpm: SHARE_DESTINATION_PPM, icmsCents: difal.valorCents,
    };
  }
  return { icms, ufDest };
}
/** R27: o que o emissor declara e muda a nota. Sem declaração, vale o que ele sempre exigiu. */
export interface NfeEmitterSupport {
  /** Aceita a NF-e sem os grupos PIS e COFINS depois da extinção (NT 2025.002 v1.61, Q01-20 e S01-20, exceção 2). */
  semPisCofins?: boolean;
}

/**
 * R27: a nota vai sem os grupos PIS e COFINS? Só com os dois extintos (LC 214, art. 542). A NFC-e nunca os exigiu (Q01-20 e S01-20
 * são do modelo 55). Na NF-e depende do emissor: enquanto ele não declara, Simples e MEI seguem com o CST da regra de operação, zerado
 * (a norma dispensa o grupo, não o proíbe), e o regime normal recusa, porque não há CST com valor que sirva.
 */
function withoutPisCofins(doc: Dz23FiscalDocument, support: NfeEmitterSupport): boolean {
  const ended = doc.tributosExtintos ?? [];
  if (ended.length === 0) return false;
  if (!ended.includes('pis') || !ended.includes('cofins')) invalidDocument('tributosExtintos', 'PIS e COFINS acabam juntos. Abra a prévia e emita de novo.');
  if (doc.modelo === 'nfce' || support.semPisCofins === true) return true;
  if (usesCsosn(doc.estabelecimento.crt)) return false;
  return unsupported('tributosExtintos', 'O PIS e a COFINS acabaram, e o emissor ainda não informou que aceita a NF-e sem esses grupos. A nota sai quando ele informar.');
}

function pisCofinsView(doc: Dz23FiscalDocument, item: Dz23Item, index: number, kind: 'pis' | 'cofins', omitted: boolean): NfePisCofinsView | null {
  const field = `itens[${index}].impostos.${kind}`;
  const line = lineOf(item, kind, field);
  if (line && doc.tributosExtintos) invalidDocument(field, `${kind.toUpperCase()} calculado depois da extinção. Abra a prévia e emita de novo.`);
  if (omitted) return null;
  if (line) {
    if (line.cst !== '01' && line.cst !== '02') invalidDocument(field, `CST ${String(line.cst)} de ${kind.toUpperCase()} com valor calculado. Abra a prévia de novo.`);
    return { group: 'Aliq', cst: line.cst, baseCents: line.baseCents, ratePpm: line.aliquotaPpm, valueCents: line.valorCents };
  }
  const cst = doc.operacao.impostos?.pisCofins.cst ?? null;
  if (!cst) return missing(field, 'A regra de operação não diz o CST do PIS/COFINS. O contador completa a regra de operação.');
  if (['04', '05', '06', '07', '08', '09'].includes(cst)) return { group: 'NT', cst, baseCents: 0, ratePpm: 0, valueCents: 0 };
  if (/^(49|5\d|6\d|7[0-5]|98|99)$/u.test(cst)) return { group: 'Outr', cst, baseCents: 0, ratePpm: 0, valueCents: 0 };
  return unsupported(field, `CST ${cst} do PIS/COFINS (alíquota por unidade ou tributável sem valor) ainda não vai no documento do DZ23.`);
}

/** Alíquota do IBS/CBS no leiaute: a cheia; com redução da cClassTrib (gRed), também pRedAliq e a efetiva que o motor aplicou. */
function ibsCbsRate(line: Dz23TaxLine): NfeIbsCbsRateView {
  const full = line.detalhe?.aliquotaCheiaPpm;
  const reduction = line.detalhe?.reducaoAliquotaPpm;
  if (full === undefined || reduction === undefined) return { ratePpm: line.aliquotaPpm, valueCents: line.valorCents, reduction: null };
  return { ratePpm: full, valueCents: line.valorCents, reduction: { reductionPpm: reduction, effectiveRatePpm: line.aliquotaPpm } };
}

const REFORM_KINDS = ['cbs', 'ibs_uf', 'ibs_mun'] as const;
/** CBS e IBS cobrados por fora do preço; em 2026 são só destaque (`informativo`). */
const chargedLines = (item: Dz23Item): Dz23TaxLine[] => REFORM_KINDS.flatMap((kind) => linesOf(item, kind)).filter((line) => !line.informativo);

/**
 * R27: cada valor cobrado é base × alíquota efetiva. A autoridade aceita R$ 0,01 de diferença (NT 2025.002 v1.61, 1041, 1052 e 1069); o
 * DZ23 só usa esse centavo quando a composição do preço o declarou ou quando a nota copia a parte de uma nota original.
 */
const IN_PRICE_KINDS: readonly string[] = ['icms', 'icms_difal', 'fcp', 'iss', 'pis', 'cofins'];

/**
 * R27: a base de CBS e IBS cobrados é o valor do item, com frete, seguro e outras despesas, sem o desconto e sem os tributos que estão dentro
 * do preço (LC 214, art. 12). O emissor não confere a base, então a conta é feita aqui, à parte do motor. A nota que copia a base de uma
 * nota original não entra.
 */
function assertReformBase(item: Dz23Item, index: number): void {
  const [charged] = chargedLines(item);
  if (!charged) return;
  const inside = item.impostos.filter((line) => IN_PRICE_KINDS.includes(line.tipo) && !line.informativo).reduce((total, line) => total + line.valorCents, 0);
  const { freteCents, seguroCents, outrasCents, descontoCents } = item.rateio;
  const due = item.valorBrutoCents - item.descontoCents - descontoCents + freteCents + seguroCents + outrasCents - inside;
  if (charged.baseCents !== due) {
    invalidDocument(`itens[${index}].impostos.${charged.tipo}`, `A base de CBS e IBS do item está em ${formatBRL(charged.baseCents)}, e a conta da lei dá ${formatBRL(due)}. Nada foi enviado. Abra a prévia e emita de novo.`);
  }
}

function assertReformAmounts(doc: Dz23FiscalDocument, item: Dz23Item, index: number): void {
  const copies = doc.finalidade === 'devolucao' || doc.finalidade === 'complementar';
  if (!copies) assertReformBase(item, index);
  for (const line of chargedLines(item)) {
    const kind = line.tipo as (typeof REFORM_KINDS)[number];
    const tolerance = copies || item.ajusteCentavo?.includes(kind) ? 1 : 0;
    if (Math.abs(line.valorCents - taxOf(line.baseCents, line.aliquotaPpm)) > tolerance) {
      invalidDocument(`itens[${index}].impostos.${kind}`, 'O valor não é a base vezes a alíquota. Abra a prévia e emita de novo.');
    }
  }
}

function ibsCbsView(item: Dz23Item, index: number): NfeIbsCbsView | null {
  const field = `itens[${index}].reforma`;
  const ibsUf = lineOf(item, 'ibs_uf', `itens[${index}].impostos.ibs_uf`);
  const ibsMun = lineOf(item, 'ibs_mun', `itens[${index}].impostos.ibs_mun`);
  const cbs = lineOf(item, 'cbs', `itens[${index}].impostos.cbs`);
  const any = ibsUf || ibsMun || cbs;
  const reform = item.reforma ?? null;
  if (!reform) {
    if (any) invalidDocument(field, 'IBS/CBS calculados sem a classificação (CST e cClassTrib) no documento. Abra a prévia de novo.');
    return null;
  }
  if (!/^\d{3}$/u.test(reform.cst) || !/^\d{6}$/u.test(reform.cClassTrib)) invalidDocument(field, 'CST ou cClassTrib do IBS/CBS fora do formato.');
  if (!any) return { cst: reform.cst, cClassTrib: reform.cClassTrib, values: null };
  if (!ibsUf || !ibsMun || !cbs) invalidDocument(field, 'Falta uma das linhas de IBS (UF ou município) ou da CBS. Abra a prévia de novo.');
  if (ibsUf.baseCents !== ibsMun.baseCents || ibsUf.baseCents !== cbs.baseCents) invalidDocument(field, 'Bases de IBS e CBS diferentes no mesmo item.');
  const rates = { ibsUf: ibsCbsRate(ibsUf), ibsMun: ibsCbsRate(ibsMun), cbs: ibsCbsRate(cbs) };
  // CST diferente de 000 com valores: só a redução de alíquota (gRed), que o motor guarda por linha (ONB-T15). Diferimento,
  // monofasia e regimes específicos o motor já recusa; sem o detalhe da redução, nada é inventado.
  if (reform.cst !== '000' && !rates.ibsUf.reduction && !rates.ibsMun.reduction && !rates.cbs.reduction) {
    unsupported(field, `IBS/CBS com CST ${reform.cst} sem os componentes da redução (gRed) no documento: diferimento e regimes específicos ainda não vão `
      + 'no documento do DZ23. Abra a prévia de novo; se persistir, fale com o contador.');
  }
  return { cst: reform.cst, cClassTrib: reform.cClassTrib, values: { baseCents: cbs.baseCents, ...rates } };
}
/** CST do IPI sem destaque que o motor reconhece (51 a 55: grupo IPINT). */
const IPI_UNTAXED_CSTS: readonly string[] = ['51', '52', '53', '54', '55'];

/**
 * ONB-T13: IPI com o cEnq (O06; Tabela 8-6 do MOC 7.0 Visão Geral) — o da linha do motor (conferido na tabela `cenq`) ou o da
 * regra de operação; faixa do CST pela regra O06-10 (rejeição 388). Sem cEnq: recusa com o que completar (nada é inventado; o
 * 999 "Tributação normal" é escolha do contador, não padrão do DZ23).
 */
function ipiView(doc: Dz23FiscalDocument, item: Dz23Item, index: number): NfeIpiView | null {
  const field = `itens[${index}].impostos.ipi`;
  const line = lineOf(item, 'ipi', field);
  const config = doc.operacao.impostos?.ipi ?? null;
  const untaxed = !line && IPI_UNTAXED_CSTS.includes(config?.cst ?? '');
  if (!line && !untaxed) return null;
  const cst = line ? line.cst ?? '50' : config!.cst!;
  const cEnq = line?.detalhe?.cEnq ?? config?.cEnq ?? null;
  if (!cEnq || !CENQ_PATTERN.test(cEnq)) {
    missing(field, `IPI (CST ${cst}) sem o código de enquadramento legal (cEnq) que a NF-e exige. O contador informa o cEnq na regra de operação `
      + `"${doc.operacao.nome}" (tabela do MOC 7.0, ex.: 999 para tributação normal) e você emite de novo.`);
  }
  const conflict = cenqCstConflict(cst, cEnq);
  if (conflict) invalidDocument(field, `${conflict} Ajuste a regra de operação e emita de novo.`);
  if (!line) return { group: 'IPINT', cEnq, cst };
  if (cst !== '50') invalidDocument(field, `IPI com valor calculado e CST ${cst}. Abra a prévia de novo.`);
  return { group: 'IPITrib', cEnq, cst, baseCents: line.baseCents, ratePpm: line.aliquotaPpm, valueCents: line.valorCents };
}

/** Dia local da emissão (`dhEmi`), que é o que as vigências das notas técnicas olham. */
const emissionDay = (doc: Dz23FiscalDocument): string => identificationOf(doc).dhEmi.slice(0, 10);

/** O Simples informa a atividade nas notas emitidas desde este dia: as de 2026 saem como sempre saíram. */
const SIMPLES_ACTIVITY_SINCE = '2027-01-01';
/** CFOP de venda de mercadoria, no estado ou para outro: produção própria e revenda. */
const OWN_PRODUCTION_SALE = /^[56](101|103|105|401|402)$/u;
const RESALE = /^(5(102|104|106|403|405)|6(102|104|106|403|404))$/u;

/**
 * `cAtivSN` (NT 2026.005 v1.01, 2.2 e 2.3): a empresa do Simples (CRT 1 e 2) diz a atividade de cada item; MEI e regime normal não.
 * Quem paga por fora só tem revenda calculada pelo motor: '01'. Na guia única, só a venda de mercadoria tem resposta certa ('01'). O
 * resto vai sem o código, que nenhuma regra de validação exige: produção própria no Amazonas (pode ser incentivada, Anexo II),
 * operação sem incidência, devolução e CFOP que não é de venda.
 */
function simplesActivityOf(doc: Dz23FiscalDocument, item: Dz23Item, cfop: string): '01' | null {
  const { crt, uf, tpRegimeIbsCbs } = doc.estabelecimento;
  if (tpRegimeIbsCbs) return '01';
  if ((crt !== '1' && crt !== '2') || doc.finalidade !== 'normal' || emissionDay(doc) < SIMPLES_ACTIVITY_SINCE || item.reforma?.cst === '410') return null;
  return RESALE.test(cfop) || (uf !== 'AM' && OWN_PRODUCTION_SALE.test(cfop)) ? '01' : null;
}

function itemView(doc: Dz23FiscalDocument, item: Dz23Item, index: number, identity: { codigo: string; unidade: string; gtin: string | null },
  omitPisCofins: boolean): NfeItemView {
  const ipi = ipiView(doc, item, index);
  if (linesOf(item, 'is').length > 0) {
    unsupported(`itens[${index}].impostos.is`, 'Imposto Seletivo: o CST e a classificação do IS ainda não vêm no documento do DZ23. Fale com o contador.');
  }
  const ncm = item.ncm;
  if (!ncm || !/^\d{8}$/u.test(ncm)) missing(`itens[${index}].ncm`, 'Falta o NCM (8 dígitos) no cadastro do produto. Complete o produto.');
  const cfop = item.cfop?.replace(/\D/gu, '') ?? '';
  if (!/^\d{4}$/u.test(cfop)) missing(`itens[${index}].cfop`, 'Falta o CFOP da regra de operação. O contador completa a regra.');
  const { icms, ufDest } = icmsView(doc, item, index);
  const pis = pisCofinsView(doc, item, index, 'pis', omitPisCofins);
  const cofins = pisCofinsView(doc, item, index, 'cofins', omitPisCofins);
  assertReformAmounts(doc, item, index);
  const approximate = doc.tributosAproximados?.itens[index];
  return {
    number: index + 1,
    itemId: item.itemId,
    code: requireText(identity.codigo, `identificacao.itens[${item.itemId}].codigo`, 'Falta o código (SKU) do produto. Complete o produto.', 60),
    gtin: identity.gtin && /^(\d{8}|\d{12,14})$/u.test(identity.gtin) ? identity.gtin : null,
    description: requireText(item.descricao, `itens[${index}].descricao`, 'Falta a descrição do item.').slice(0, 120),
    ncm,
    cest: item.cest && /^\d{7}$/u.test(item.cest) ? item.cest : null,
    cfop,
    cBenef: optionalText(doc.operacao.cBenef, 10) ?? null,
    unit: requireText(identity.unidade, `identificacao.itens[${item.itemId}].unidade`, 'Falta a unidade comercial do produto. Complete o produto.', 6),
    quantityDec: quantityDec(item.quantidade, `itens[${index}].quantidade`),
    unitCents: item.valorUnitarioCents,
    unitDec: unitPriceDec(item, `itens[${index}].valorUnitarioDec`),
    grossCents: item.valorBrutoCents,
    discountCents: item.descontoCents + item.rateio.descontoCents,
    freightCents: item.rateio.freteCents,
    insuranceCents: item.rateio.seguroCents,
    otherCents: item.rateio.outrasCents,
    approximateTaxCents: approximate ? approximate.federalCents + approximate.estadualCents + approximate.municipalCents : null,
    icms,
    ufDest,
    pis,
    cofins,
    // O MEI não informa o grupo IBSCBS (NT 2026.005 v1.01, 2.3) desde que a regra dele no catálogo passa a valer; o motor avisa pela versão.
    ibsCbs: doc.estabelecimento.crt === '4' && doc.motorCalculo ? null : ibsCbsView(item, index),
    ipi,
    totalCents: null,
    simplesActivity: simplesActivityOf(doc, item, cfop),
  };
}

/** Decreto 8.264/2014, art. 2º: os tributos federais, estaduais e municipais em separado, com a fonte. */
function approximateTaxNote(doc: Dz23FiscalDocument): string | undefined {
  const total = approximateTotalOf(doc);
  return total ? `Tributos aproximados: ${formatBRL(total.federalCents)} federais, ${formatBRL(total.stateCents)} estaduais e ${formatBRL(total.cityCents)} municipais. `
    + `Fonte: ${doc.tributosAproximados!.fonte}` : undefined;
}

function recipientView(doc: Dz23FiscalDocument, model: 'nfe' | 'nfce'): NfeRecipientView | null {
  const identification = identificationOf(doc);
  const party = identification.destinatario;
  if (!party) {
    if (model === 'nfce') return null;
    return missing('identificacao.destinatario', 'A NF-e precisa do destinatário identificado (CPF ou CNPJ). Escolha o cliente na venda e emita de novo.');
  }
  if (doc.destinatario.tipo === 'exterior' && model === 'nfe') return foreignRecipientView(party);
  if (!party.documento) {
    return missing('identificacao.destinatario.documento', 'Falta o CPF ou CNPJ do destinatário. Complete o cadastro do cliente.');
  }
  const indIEDest = model === 'nfce' ? '9' : doc.destinatario.contribuinteIcms;
  const stateRegistration = indIEDest === '1'
    ? requireText(party.inscricaoEstadual, 'identificacao.destinatario.inscricaoEstadual', 'Destinatário contribuinte do ICMS precisa da inscrição estadual. Complete o cadastro.', 14)
    : null;
  // NF-e: endereço do destinatário obrigatório (enderDest); NFC-e: só quando o cadastro tem o endereço completo.
  const address = model === 'nfe' || isComplete(party.endereco) ? addressOf(party.endereco, 'identificacao.destinatario.endereco', 'do destinatário') : null;
  return {
    documentKind: party.documento.tipo,
    document: party.documento.valor,
    name: requireText(party.nome, 'identificacao.destinatario.nome', 'Falta o nome do destinatário.').slice(0, 60),
    indIEDest,
    stateRegistration,
    municipalRegistration: optionalText(party.inscricaoMunicipal, 15) ?? null,
    email: optionalText(party.email, 60) ?? null,
    address,
  };
}

/**
 * ONB-T16: destinatário no exterior (NF-e, idDest 3) — idEstrangeiro (MOC 7.0 Anexo I, E03a: 5 a 20 de [0-9a-zA-Z.:-/ ], ou
 * vazio) = o NIF do cadastro; sem NIF, vazio SÓ quando o cadastro diz o motivo de não ter (decisão de quem cadastra, nada é
 * presumido). indIEDest 9 (não contribuinte); endereço com o país do Banco Central.
 */
function foreignRecipientView(party: NonNullable<ReturnType<typeof identificationOf>['destinatario']>): NfeRecipientView {
  const address = addressOf(party.endereco, 'identificacao.destinatario.endereco', 'do destinatário');
  const nif = optionalText(party.nif ?? null) ?? null;
  if (nif === null && !party.motivoSemNif) {
    missing('identificacao.destinatario.nif', 'Destinatário no exterior: falta o NIF (identificação fiscal do país dele) ou o motivo de não ter. Complete o '
      + 'cadastro do cliente e emita de novo.');
  }
  if (nif !== null && !NFE_FOREIGN_ID_PATTERN.test(nif)) {
    invalidDocument('identificacao.destinatario.nif', 'O NIF do destinatário não cabe no idEstrangeiro da NF-e (5 a 20 letras, dígitos, ponto, dois-pontos, '
      + 'barra, hífen ou espaço). Confira o cadastro do cliente.');
  }
  return {
    documentKind: 'estrangeiro',
    document: nif ?? '',
    name: requireText(party.nome, 'identificacao.destinatario.nome', 'Falta o nome do destinatário.').slice(0, 60),
    indIEDest: '9',
    stateRegistration: null,
    municipalRegistration: null,
    email: optionalText(party.email, 60) ?? null,
    address,
  };
}

/** Endereço nacional completo (a NFC-e só leva endereço do consumidor quando ele está completo). */
function isComplete(address: Dz23Address | null): boolean {
  return Boolean(address && address.pais === 'BR' && address.logradouro && address.numero && address.bairro && address.municipioIbge && address.uf);
}

/** Documento do DZ23 → visão normalizada da NF-e/NFC-e. Lança `FiscalTranslationError` (nunca visão incompleta). */
export function nfeViewOf(doc: Dz23FiscalDocument, model: 'nfe' | 'nfce', support: NfeEmitterSupport = {}): NfeView {
  const identification = identificationOf(doc);
  const emitter = identification.emitente;
  const crt = doc.estabelecimento.crt;
  if (!['1', '2', '3', '4'].includes(crt)) invalidDocument('estabelecimento.crt', 'CRT do perfil fiscal fora de 1 a 4. Confira o perfil fiscal.');
  if (doc.estabelecimento.tpRegimeIbsCbs) {
    if (crt !== '1' && crt !== '2') invalidDocument('estabelecimento.tpRegimeIbsCbs', 'Só empresa do Simples declara que paga CBS e IBS por fora da guia única. Confira o perfil fiscal.');
    if (doc.finalidade !== 'normal') unsupported('estabelecimento.tpRegimeIbsCbs', 'O DZ23 ainda não emite devolução nem complementar da empresa do Simples que paga CBS e IBS por fora da guia única. Fale com o contador.');
  }
  const cUF = UF_IBGE[doc.estabelecimento.uf];
  if (!cUF) invalidDocument('estabelecimento.uf', 'UF do estabelecimento fora da tabela do IBGE.');
  const references = (doc.referencias ?? []).map((entry) => entry.chaveAcesso);
  const finNFe = FINALITY[doc.finalidade];
  if (!finNFe) invalidDocument('finalidade', 'Finalidade da nota desconhecida.');
  if ((finNFe === '2' || finNFe === '4') && references.length === 0) {
    missing('referencias', 'Devolução e complementar referenciam a chave da nota original. Emita a partir da nota original.');
  }
  const recipient = recipientView(doc, model);
  const idDest: NfeView['idDest'] = model === 'nfce' ? '1'
    : doc.destinatario.tipo === 'exterior' ? '3' : doc.destinatario.uf === doc.estabelecimento.uf ? '1' : '2';
  const indPres: NfeView['indPres'] = finNFe === '2' || finNFe === '3' ? '0'
    : model === 'nfce' || identification.presenca === 'presencial' ? '1' : '9';
  const omitPisCofins = withoutPisCofins(doc, support);
  const items = doc.itens.map((item, index) => itemView(doc, item, index, itemIdentity(identification, item.itemId), omitPisCofins));

  const sum = (pick: (item: NfeItemView) => number) => items.reduce((acc, item) => acc + pick(item), 0);
  const productsCents = sum((item) => item.grossCents);
  const discountCents = sum((item) => item.discountCents);
  const freightCents = sum((item) => item.freightCents);
  const insuranceCents = sum((item) => item.insuranceCents);
  const otherCents = sum((item) => item.otherCents);
  const stBaseCents = sum((item) => item.icms.st?.baseCents ?? 0);
  const stCents = sum((item) => item.icms.st?.valueCents ?? 0);
  // vNF (W16-10): o ICMS-ST e o IPI (IPITrib.vIPI, ONB-T13) somam no total da nota.
  const ipiCents = sum((item) => (item.ipi?.group === 'IPITrib' ? item.ipi.valueCents : 0));
  const documentCents = productsCents - discountCents + freightCents + insuranceCents + otherCents + stCents + ipiCents;
  if (productsCents !== doc.totais.produtosCents) throw totalsMismatch('totais.produtosCents', productsCents, doc.totais.produtosCents);
  if (documentCents !== doc.totais.documentoCents) throw totalsMismatch('totais.documentoCents', documentCents, doc.totais.documentoCents);
  const payableCents = payableOf(doc, items, documentCents);
  const paidCents = payableCents ?? documentCents;
  const changeCents = changeOf(doc, identification, paidCents);
  const withReform = items.filter((item) => item.ibsCbs?.values);
  const notes = [optionalText(identification.informacoesAdicionais), approximateTaxNote(doc), optionalText(doc.motivoComplemento) ? `Complemento: ${doc.motivoComplemento!.trim()}` : undefined]
    .filter((entry): entry is string => entry !== undefined);
  return {
    model,
    dhEmi: identification.dhEmi,
    natOp: requireText(doc.operacao.nome, 'operacao.nome', 'Falta a natureza da operação (nome da regra de operação).').slice(0, 60),
    cUF,
    tpNF: doc.tipoOperacao === 'entrada' ? '0' : '1',
    idDest,
    cMunFG: doc.estabelecimento.municipioIbge,
    tpImp: model === 'nfce' ? '4' : '1',
    finNFe,
    indFinal: model === 'nfce' || doc.destinatario.consumidorFinal ? '1' : '0',
    indPres,
    indIntermed: indPres === '9' ? '0' : null,
    references,
    modFrete: freightCents > 0 ? '0' : '9',
    emitter: {
      cnpj: requireText(emitter.cnpj, 'identificacao.emitente.cnpj', 'Falta o CNPJ do estabelecimento emitente.'),
      name: requireText(emitter.nome, 'identificacao.emitente.nome', 'Falta o nome do estabelecimento emitente.').slice(0, 60),
      stateRegistration: requireText(emitter.inscricaoEstadual, 'identificacao.emitente.inscricaoEstadual',
        'NF-e e NFC-e exigem a inscrição estadual do estabelecimento emitente. Informe a IE em Configurações fiscais e emita de novo.', 14),
      municipalRegistration: optionalText(emitter.inscricaoMunicipal, 15) ?? null,
      crt,
      tpRegimeIbsCbs: doc.estabelecimento.tpRegimeIbsCbs ?? null,
      address: addressOf(emitter.endereco, 'identificacao.emitente.endereco', 'do estabelecimento emitente'),
    },
    recipient,
    items,
    totals: {
      productsCents, discountCents, freightCents, insuranceCents, otherCents,
      icmsBaseCents: sum((item) => item.icms.baseCents ?? 0), icmsCents: sum((item) => item.icms.valueCents ?? 0),
      fcpCents: sum((item) => item.icms.fcp?.valueCents ?? 0), icmsUfDestCents: sum((item) => item.ufDest?.icmsCents ?? 0),
      fcpUfDestCents: sum((item) => item.ufDest?.fcp?.valueCents ?? 0), stBaseCents, stCents,
      pisCents: sum((item) => item.pis?.valueCents ?? 0), cofinsCents: sum((item) => item.cofins?.valueCents ?? 0), ipiCents, documentCents, payableCents,
      // Total do IBS/CBS sempre que algum item tem o grupo (com zeros quando nenhum tem destaque).
      ibsCbs: !items.some((item) => item.ibsCbs) ? null : {
        baseCents: withReform.reduce((acc, item) => acc + item.ibsCbs!.values!.baseCents, 0),
        ibsUfCents: withReform.reduce((acc, item) => acc + item.ibsCbs!.values!.ibsUf.valueCents, 0),
        ibsMunCents: withReform.reduce((acc, item) => acc + item.ibsCbs!.values!.ibsMun.valueCents, 0),
        cbsCents: withReform.reduce((acc, item) => acc + item.ibsCbs!.values!.cbs.valueCents, 0),
      },
    },
    payments: paymentLines(doc, identification, paidCents, changeCents),
    changeCents,
    additionalInfo: notes.length > 0 ? notes.join(' | ').slice(0, 5000) : null,
  };
}

/** Nota com o grupo IBSCBS exige vNFTot, e item com valores exige vItem (VB01-05 e W60-05): homologação neste dia, produção em 26/04/2027. */
const ITEM_TOTAL_REQUIRED_SINCE = '2027-03-29';

/**
 * A nota que não cobra CBS nem IBS leva os dois totais? Simples na guia única e operação sem valores: iguais ao preço. Devolução de nota
 * que só destacava: a VB01-10 soma o destacado (a exceção é só para emissão em 2025 e 2026). Os outros casos seguem sem os dois.
 */
function needsItemTotal(doc: Dz23FiscalDocument, items: readonly NfeItemView[]): boolean {
  return emissionDay(doc) >= ITEM_TOTAL_REQUIRED_SINCE && items.some((item) => item.ibsCbs !== null)
    && (doc.finalidade === 'devolucao' || items.every((item) => !item.ibsCbs?.values));
}

/** VB01-10: produto − desconto + frete + seguro + outras + ST + IPI + CBS + IBS. */
function itemTotalOf(item: NfeItemView, reformCents: number): number {
  return item.grossCents - item.discountCents + item.freightCents + item.insuranceCents + item.otherCents + (item.icms.st?.valueCents ?? 0)
    + (item.ipi?.group === 'IPITrib' ? item.ipi.valueCents : 0) + reformCents;
}

/**
 * R27: vItem de cada item (VB01-10) e vNFTot (W60-10: soma dos vItem). Na nota que cobra CBS e IBS por fora, confere com os totais do
 * motor; na que não cobra, só quando o leiaute exige (`needsItemTotal`). MEI e 2026 ficam sem os dois.
 */
function payableOf(doc: Dz23FiscalDocument, items: NfeItemView[], documentCents: number): number | null {
  const expected = doc.totais.aPagarCents;
  if (!doc.itens.some((item) => chargedLines(item).length > 0)) {
    if (expected !== undefined && expected !== documentCents) throw totalsMismatch('totais.aPagarCents', documentCents, expected);
    if (!needsItemTotal(doc, items)) return null;
    for (const item of items) {
      const values = item.ibsCbs?.values;
      item.totalCents = itemTotalOf(item, values ? values.cbs.valueCents + values.ibsUf.valueCents + values.ibsMun.valueCents : 0);
    }
    return items.reduce((total, item) => total + item.totalCents!, 0);
  }
  let payable = 0;
  for (const [index, item] of items.entries()) {
    const source = doc.itens[index]!;
    item.totalCents = itemTotalOf(item, chargedLines(source).reduce((acc, line) => acc + line.valorCents, 0));
    if (source.totalItemCents !== undefined && source.totalItemCents !== item.totalCents) throw totalsMismatch(`itens[${index}].totalItemCents`, item.totalCents, source.totalItemCents);
    payable += item.totalCents;
  }
  if (payable !== (expected ?? documentCents)) throw totalsMismatch('totais.aPagarCents', payable, expected ?? documentCents);
  return payable;
}

function totalsMismatch(field: string, computed: number, expected: number): FiscalTranslationError {
  return new FiscalTranslationError('FISCAL_TRANSLATION_TOTALS_MISMATCH', field,
    `O total traduzido (${computed} centavos) difere do total calculado pelo motor (${expected} centavos). Abra a prévia e emita de novo.`);
}
