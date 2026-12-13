/**
 * F4-M5 (REQ-F4-112): monta o documento da NFCom (modelo 62) para o adaptador v2 do `open_notas_br` (envelope ONB-010 a
 * 015: `{ calculo: { id }, dhEmi, emitente, documento }`). O mesmo envelope vai à ponte Focus (`focus/models/nfcom.ts`
 * traduz estas tags — reúso, sem segundo construtor).
 *
 * Fonte de cada grupo e tag: MOC NFCom 1.00a Anexo I (`evidencias/F04/K2/fontes/nfcom-moc-nfcom-anexo-i-…-v1-00a`):
 * ide (campos 4–23), emit (24–41), dest (42–60), assinante (61–73), det/prod (87–104), det/imposto (105–178), total
 * (201–219), gFat (225–247). Nomes = tag oficial + sufixo de unidade (ONB-012): dinheiro `_cents`, alíquota `_ppm`,
 * quantidade `_dec`.
 * - O IMPOSTO vem SÓ do cálculo (`UtilityTaxSuccess`, motor da M5): o builder nunca lê alíquota, base ou valor de tributo da
 *   origem. FUST/FUNTTEL não saem (o cálculo recusa antes: PEND-55).
 * - O que é do emissor fica fora: série, número, cNF, cDV, tpAmb, tpEmis, nSiteAutoriz (ONB-023), nomes de município (ONB-T05),
 *   QR Code, assinatura e o CSRT do responsável técnico (segredo).
 * - Regras conferidas de novo antes de enviar: G87 (item pré-pago → indPrePago = 1; mistura com pós-pago recusa, campo 19 —
 *   "somente se a nota for referente a um serviço exclusivamente pré-pago"), G34a (tpFat ≠ 2 exige nContrato e
 *   dContratoIni), G136/G107–G122 (totais = soma dos itens), regra 460 (vNF = vProd − retenções) e G86 (vProd = vItem ×
 *   qFaturada − vDesc).
 * Função pura: sem relógio (o `dhEmi` vem pronto do compositor), sem rede.
 */
import { multiplyQuantity } from '../../../../shared/src/money.js';
import { UF_IBGE } from '../providers/translation/dz23-document.js';
import { chargedReformCents, utilityIbsCbsTotals } from '../tax-engine/utility/utility-tax.js';
import { TelecomError, ufOfCity } from './nfcom.types.js';

import type { ProviderDocument } from '../providers/fiscal-provider.port.js';
import type { Dz23Address } from '../providers/translation/dz23-document.js';
import type { UtilityItemTaxes, UtilityTaxSuccess } from '../tax-engine/utility/utility-tax.js';
import type { NfcomEnrichment, NfcomUnit } from './nfcom.types.js';

export const NFCOM_LAYOUT_VERSION = '1.00';
export const NFCOM_PROCESS_VERSION = 'DZ23-F4-M5';

type Out = Record<string, unknown>;

export interface NfcomDocumentItem {
  itemId: string;
  /** cProd (1–60): código do serviço no catálogo. */
  code: string;
  /** xProd (1–120). */
  description: string;
  cClass: string;
  unit: NfcomUnit;
  prepaid: boolean;
  /** Quantidade faturada em texto decimal (até 4 casas). */
  quantityDec: string;
  /** vItem em centavos. */
  unitCents: number;
  discountCents: number;
}

export interface NfcomDocumentInput {
  calculationId: string;
  /** Data e hora de emissão com fuso do estabelecimento (ISO 8601). */
  dhEmi: string;
  emitter: { cnpj: string; ie: string | null; crt: '1' | '2' | '3' | '4'; name: string; address: Dz23Address | null };
  recipient: { document: { tipo: 'cnpj' | 'cpf'; valor: string } | null; name: string; ie: string | null; indIEDest: '1' | '2' | '9'; address: Dz23Address | null };
  /** Município do fato gerador (instalação do assinante). */
  cMunFG: string;
  subscriber: NfcomEnrichment['subscriber'];
  contract: NfcomEnrichment['contract'];
  billing: NfcomEnrichment['billing'];
  items: NfcomDocumentItem[];
  taxes: UtilityTaxSuccess;
}

const invalid = (field: string, problem: string, source = 'MOC NFCom 1.00a Anexo I') =>
  new TelecomError('NFCOM_INVALID', `A NFCom não pode ser montada: ${field} ${problem} (${source}). Corrija e emita de novo; nada foi enviado.`, { field });

const digits = (value: string | null | undefined) => (value ?? '').replace(/\D/gu, '');
const fit = (value: string, max: number) => value.replace(/\s+/gu, ' ').trim().slice(0, max);

function addressOf(address: Dz23Address | null, field: string): Out {
  if (!address || !address.logradouro || !address.numero || !address.bairro || !address.municipioIbge || !address.uf) {
    throw invalid(field, 'precisa de logradouro, número, bairro, município (IBGE) e UF');
  }
  const out: Out = { xLgr: fit(address.logradouro, 60), nro: fit(address.numero, 60) };
  if (address.complemento && address.complemento.trim() !== '') out.xCpl = fit(address.complemento, 60);
  out.xBairro = fit(address.bairro, 60);
  out.cMun = address.municipioIbge;
  const cep = digits(address.cep);
  if (cep.length !== 8) throw invalid(`${field}.CEP`, 'deve ter 8 dígitos');
  out.CEP = cep;
  out.UF = address.uf;
  return out;
}

function quantityOf(value: string, field: string): string {
  const match = /^(\d{1,11})(?:\.(\d{1,4}))?$/u.exec(value ?? '');
  if (!match) throw invalid(field, 'deve ter até 11 inteiros e 4 casas (campo 98)');
  return `${BigInt(match[1]!).toString()}.${(match[2] ?? '').padEnd(4, '0')}`;
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const icmsOf = (taxes: UtilityItemTaxes) => Object.values(taxes.icms)[0] as Out;

export function buildNfcomDocument(input: NfcomDocumentInput): ProviderDocument {
  const { emitter, recipient, subscriber, contract, billing, taxes } = input;
  if (!/^[0-9A-Z]{12}[0-9]{2}$/u.test(emitter.cnpj ?? '')) throw invalid('emit.CNPJ', 'deve ter 14 posições');
  if (!emitter.ie || !/^[0-9]{2,14}$/u.test(digits(emitter.ie))) throw invalid('emit.IE', 'é obrigatória (2 a 14 dígitos) — complete o estabelecimento');
  if (emitter.crt === '4') throw invalid('emit.CRT', 'MEI não existe no leiaute da NFCom (1, 2 ou 3)');
  if (!recipient.document) throw invalid('dest.CNPJ/CPF', 'o assinante precisa de CPF ou CNPJ no cadastro');
  if (input.items.length === 0 || input.items.length > 990) throw invalid('det', 'deve ter de 1 a 990 itens');
  if (!contract.number || !contract.startDate) throw invalid('assinante.nContrato/dContratoIni', 'são obrigatórios no faturamento normal', 'MOC NFCom 1.00a Anexo I, regra G34a');

  const prepaid = input.items.filter((item) => item.prepaid).length;
  if (prepaid > 0 && prepaid < input.items.length) throw new TelecomError('NFCOM_PREPAID_MIXED');
  const byId = new Map(taxes.items.map((entry) => [entry.itemId, entry]));

  const det = input.items.map((item, index) => {
    const tax = byId.get(item.itemId);
    if (!tax) throw invalid(`det[${index}].imposto`, 'sem o cálculo do item');
    const quantity = quantityOf(item.quantityDec, `det[${index}].prod.qFaturada`);
    const gross = multiplyQuantity(item.unitCents, quantity);
    const vProd = gross - item.discountCents;
    if (vProd <= 0) throw invalid(`det[${index}].prod.vProd`, 'deve ser maior que zero');
    const icms = icmsOf(tax);
    if (typeof icms.vBC_cents === 'number' && icms.vBC_cents > vProd) throw invalid(`det[${index}].imposto`, 'base do ICMS maior que o valor do item');
    const prod: Out = { cProd: fit(item.code, 60), xProd: fit(item.description, 120), cClass: item.cClass };
    if (taxes.cfop) prod.CFOP = taxes.cfop;
    prod.uMed = item.unit;
    prod.qFaturada_dec = quantity;
    prod.vItem_cents = item.unitCents;
    if (item.discountCents > 0) prod.vDesc_cents = item.discountCents;
    prod.vProd_cents = vProd;
    const imposto: Out = { ...tax.icms };
    if (tax.pis) imposto.PIS = tax.pis;
    if (tax.cofins) imposto.COFINS = tax.cofins;
    if (tax.ibsCbs) imposto.IBSCBS = tax.ibsCbs;
    return { nItem: String(index + 1), prod, imposto, value: vProd, tax };
  });

  const vProd = sum(det.map((entry) => entry.value));
  const icmsValues = det.map((entry) => icmsOf(entry.tax));
  const num = (group: Out, key: string) => (typeof group[key] === 'number' ? group[key] as number : 0);
  const ibsCbsTotals = utilityIbsCbsTotals(taxes.items);
  const total: Out = {
    vProd_cents: vProd,
    ICMSTot: { vBC_cents: sum(icmsValues.map((group) => num(group, 'vBC_cents'))), vICMS_cents: sum(icmsValues.map((group) => num(group, 'vICMS_cents'))),
      vICMSDeson_cents: 0, vFCP_cents: 0 },
    vCOFINS_cents: sum(det.map((entry) => num(entry.tax.cofins ?? {}, 'vCOFINS_cents'))),
    vPIS_cents: sum(det.map((entry) => num(entry.tax.pis ?? {}, 'vPIS_cents'))),
    vFUNTTEL_cents: 0,
    vFUST_cents: 0,
    vRetTribTot: { vRetPIS_cents: 0, vRetCofins_cents: 0, vRetCSLL_cents: 0, vIRRF_cents: 0 },
    vDesc_cents: sum(input.items.map((item) => item.discountCents)),
    vOutro_cents: 0,
    vNF_cents: vProd,
  };
  if (ibsCbsTotals) {
    total.IBSCBSTot = ibsCbsTotals;
    total.vTotDFe_cents = vProd + chargedReformCents(taxes.items);
  }

  // ide/cUF (obrigatório): código IBGE da UF do EMITENTE — a chave de acesso começa por ele. Sem UF no endereço, o
  // enderEmit abaixo recusa com a mensagem de endereço incompleto.
  const emitterUf = emitter.address?.uf;
  const cUF = emitterUf ? UF_IBGE[emitterUf] : undefined;
  if (emitterUf && !cUF) throw invalid('ide.cUF', 'a UF do endereço do emitente está fora da tabela do IBGE — corrija o estabelecimento');
  const ide: Out = { cUF, mod: '62', cMunFG: input.cMunFG, finNFCom: '0', tpFat: '0', verProc: NFCOM_PROCESS_VERSION };
  if (prepaid > 0) ide.indPrePago = '1';

  const assinante: Out = {
    iCodAssinante: subscriber.subscriberCode, tpAssinante: subscriber.subscriberType, tpServUtil: subscriber.serviceType,
    nContrato: fit(contract.number, 20), dContratoIni: contract.startDate,
  };
  if (subscriber.mainTerminal && subscriber.mainTerminalUf) {
    const code = UF_IBGE[subscriber.mainTerminalUf];
    if (!code) throw invalid('assinante.cUFPrinc', 'UF de habilitação do terminal fora da tabela do IBGE');
    assinante.NroTermPrinc = subscriber.mainTerminal;
    assinante.cUFPrinc = code;
  }

  const dest: Out = { xNome: fit(recipient.name, 60), [recipient.document.tipo === 'cnpj' ? 'CNPJ' : 'CPF']: recipient.document.valor, indIEDest: recipient.indIEDest };
  if (recipient.indIEDest === '1') {
    if (!recipient.ie) throw invalid('dest.IE', 'é obrigatória para contribuinte do ICMS (indIEDest 1)');
    dest.IE = digits(recipient.ie);
  }
  dest.enderDest = addressOf(recipient.address, 'dest.enderDest');
  if (ufOfCity(input.cMunFG) === null) throw invalid('ide.cMunFG', 'deve ser um município IBGE válido');

  const documento: Out = {
    ide,
    dest,
    assinante,
    det: det.map(({ nItem, prod, imposto }) => ({ nItem, prod, imposto })),
    total,
  };
  if (billing.barcode) {
    // gFat (CG 0-1): competência, vencimento, período de uso e a linha digitável da cobrança da competência (F3).
    documento.gFat = {
      CompetFat: billing.competence.replace('-', ''), dVencFat: billing.dueDate, dPerUsoIni: billing.periodStart, dPerUsoFim: billing.periodEnd,
      codBarras: digits(billing.barcode),
    };
  }
  return {
    calculo: { id: input.calculationId },
    dhEmi: input.dhEmi,
    emitente: {
      CNPJ: emitter.cnpj, IE: digits(emitter.ie), CRT: emitter.crt, xNome: fit(emitter.name, 60),
      enderEmit: addressOf(emitter.address, 'emit.enderEmit'),
    },
    documento,
  };
}
