/**
 * F4-M6 (REQ-F4-113): monta o documento da NFGas (modelo 76) para o adaptador v2 do `open_notas_br` (envelope ONB-010 a
 * 015). O mesmo envelope vai à ponte Focus (`focus/models/nfgas.ts` traduz estas tags — reúso, sem segundo construtor).
 *
 * Fonte de cada grupo e tag: MOC NFGas 1.00g Anexo I (`evidencias/F04/K2/fontes/nfgas-moc-nfgas-anexo-i-…-v1-00g`): ide
 * (campos 4–21), emit (26–41), dest (42–62), instalacao (63–73), gMed (88–96), det (97–343; o contrato v2 leva
 * `det[].prod` e `det[].imposto` sem o grupo de escolha gNormal, que o emissor monta), total (344–382), gFat (383–391).
 * Nomes = tag oficial + sufixo de unidade (ONB-012).
 * - O IMPOSTO vem SÓ do cálculo da M6 (`UtilityTaxSuccess`); o grupo IBSCBS do item e o IBSCBSTot do total são 1-1 no
 *   leiaute com a NT 2026.004: sem IBS/CBS calculado o builder recusa (nunca grupo vazio).
 * - Medidor: G180 (rej. 520) tpEqp 1 exige tpMedidor; G181 (rej. 521) tpEqp 2 não informa; classe 99 exige xClasse (522).
 * - Quantidade faturada = consumo medido (atual − anterior) corrigido pelo fator (indOrigemQtd 2 = medido); a venda do
 *   ciclo tem de faturar exatamente isso (NFGAS_QUANTITY_MISMATCH) — o DZ23 não ajusta a cobrança por conta própria.
 * - gFat é obrigatório no faturamento normal (tpFat 1): competência, vencimento, próxima leitura e a linha digitável.
 * - O que é do emissor fica fora: série, número, cNF, cDV, tpAmb, tpEmis, nSiteAutoriz, nomes de município, QR Code.
 * Função pura: sem relógio, sem rede.
 */
import { multiplyQuantity } from '../../../../shared/src/money.js';
import { UF_IBGE } from '../providers/translation/dz23-document.js';
import { chargedReformCents, utilityIbsCbsTotals } from '../tax-engine/utility/utility-tax.js';
import { assertGasUnit } from './gas-readings.service.js';
import { GasError, normalizeDec } from './nfgas.types.js';

import type { ProviderDocument } from '../providers/fiscal-provider.port.js';
import type { Dz23Address } from '../providers/translation/dz23-document.js';
import type { UtilityTaxSuccess } from '../tax-engine/utility/utility-tax.js';
import type { GasConsumerUnit, GasMeter, NfgasEnrichment } from './nfgas.types.js';

export const NFGAS_PROCESS_VERSION = 'DZ23-F4-M6';

type Out = Record<string, unknown>;

export interface NfgasDocumentInput {
  calculationId: string;
  dhEmi: string;
  emitter: { cnpj: string; ie: string | null; name: string; address: Dz23Address | null };
  recipient: { document: { tipo: 'cnpj' | 'cpf'; valor: string } | null; name: string; ie: string | null; address: Dz23Address | null };
  /** Município do fato gerador (instalação da unidade consumidora). */
  cMunFG: string;
  contractNumber: string;
  unit: Pick<GasConsumerUnit, 'unitCode' | 'installationType' | 'consumptionClass' | 'classDescription' | 'cClass'>;
  meter: GasMeter;
  reading: NonNullable<NfgasEnrichment['reading']>;
  billing: NfgasEnrichment['billing'];
  item: { itemId: string; code: string; description: string; origin: number | null; quantityDec: string; unitCents: number; discountCents: number };
  taxes: UtilityTaxSuccess;
}

const invalid = (field: string, problem: string, source = 'MOC NFGas 1.00g Anexo I') =>
  new GasError('GAS_INVALID', `A NFGas não pode ser montada: ${field} ${problem} (${source}). Corrija e emita de novo; nada foi enviado.`, { field });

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

export function buildNfgasDocument(input: NfgasDocumentInput): ProviderDocument {
  // Medidor e instalação primeiro (G180/G181/522): o mesmo conferido no cadastro e no banco.
  assertGasUnit({ ...input.unit, serviceAddressCityIbge: input.cMunFG, meter: input.meter });
  const { emitter, recipient, reading, billing, item, taxes } = input;
  if (!/^[0-9A-Z]{12}[0-9]{2}$/u.test(emitter.cnpj ?? '')) throw invalid('emit.CNPJ', 'deve ter 14 posições');
  if (!emitter.ie || !/^[0-9]{2,14}$/u.test(digits(emitter.ie))) throw invalid('emit.IE', 'é obrigatória (2 a 14 dígitos) — complete o estabelecimento');
  if (!recipient.document) throw invalid('dest.CNPJ/CPF', 'o consumidor precisa de CPF ou CNPJ no cadastro');
  if (!billing.barcode) throw new GasError('NFGAS_BILLING_CODE_MISSING');
  if (item.origin === null || !Number.isInteger(item.origin) || item.origin < 0 || item.origin > 8) {
    throw invalid('det.imposto.orig', 'a origem da mercadoria (0 a 8) é obrigatória — complete o cadastro do item');
  }
  const tax = taxes.items.find((entry) => entry.itemId === item.itemId);
  if (!tax) throw invalid('det.imposto', 'sem o cálculo do item');
  if (!tax.ibsCbs) throw invalid('det.imposto.IBSCBS', 'é obrigatório no leiaute da NFGas com a NT 2026.004 e não foi calculado (regime sem IBS/CBS no período). Fale com o contador',
    'MOC NFGas 1.00g Anexo I, campo 227, e NT NFGas 2026.004 v1.02');
  const quantity = normalizeDec(item.quantityDec, 'quantidade faturada');
  const factor = reading.correctionFactorDec;
  const vProd = multiplyQuantity(item.unitCents, quantity) - item.discountCents;
  if (vProd <= 0) throw invalid('det.prod.vProd', 'deve ser maior que zero');

  const gMed: Out = { nMed: '01', idEqp: input.meter.serial, dMedAnt: reading.previousReadOn, vMedAnt_dec: reading.previousDec, dMedAtu: reading.readOn,
    vMedAtu_dec: reading.currentDec, tpEqp: input.meter.equipmentType };
  if (input.meter.meterType) gMed.tpMedidor = input.meter.meterType;

  const prod: Out = {
    indOrigemQtd: '2',
    gMedicao: { nMed: '01', gMedida: { uMed: '1', vMed_dec: reading.consumptionDec } },
    cProd: fit(item.code, 60), xProd: fit(item.description, 120), cClass: input.unit.cClass,
  };
  if (taxes.cfop) prod.CFOP = taxes.cfop;
  prod.uMed = '1';
  prod.qFaturada_dec = quantity;
  prod.vItem_cents = item.unitCents;
  if (factor !== null) prod.fatorPTZ_dec = factor;
  prod.vProd_cents = vProd;
  const imposto: Out = { orig: String(item.origin), ...tax.icms, IBSCBS: tax.ibsCbs };
  if (tax.pis) imposto.PIS = tax.pis;
  if (tax.cofins) imposto.COFINS = tax.cofins;

  const icms = Object.values(tax.icms)[0] as Out;
  const num = (group: Out | null, key: string) => (group && typeof group[key] === 'number' ? group[key] as number : 0);
  const total: Out = {
    vProd_cents: vProd,
    ICMSTot: { vBC_cents: num(icms, 'vBC_cents'), vICMS_cents: num(icms, 'vICMS_cents'), vICMSDeson_cents: 0, vFCP_cents: 0, vBCST_cents: 0, vST_cents: 0, vFCPST_cents: 0 },
    vRetTribTot: { vRetPIS_cents: 0, vRetCofins_cents: 0, vRetCSLL_cents: 0, vIRRF_cents: 0 },
    vCOFINS_cents: num(tax.cofins, 'vCOFINS_cents'),
    vPIS_cents: num(tax.pis, 'vPIS_cents'),
    vTxReg_cents: 0,
    vNF_cents: vProd,
    IBSCBSTot: utilityIbsCbsTotals(taxes.items) ?? { vBCIBSCBS_cents: 0, gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: 0 },
      gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: 0 }, vIBS_cents: 0 }, gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: 0 } },
    vTotDFe_cents: vProd + chargedReformCents(taxes.items),
  };

  const instalacao: Out = { idInstalacao: input.unit.unitCode, tpInstalacao: input.unit.installationType, nContrato: fit(input.contractNumber, 20),
    tpClasse: input.unit.consumptionClass };
  if (input.unit.classDescription) instalacao.xClasse = fit(input.unit.classDescription, 200);

  // ide/cUF (obrigatório): código IBGE da UF do EMITENTE — a chave de acesso começa por ele. Sem UF no endereço, o
  // enderEmit abaixo recusa com a mensagem de endereço incompleto.
  const emitterUf = emitter.address?.uf;
  const cUF = emitterUf ? UF_IBGE[emitterUf] : undefined;
  if (emitterUf && !cUF) throw invalid('ide.cUF', 'a UF do endereço do emitente está fora da tabela do IBGE — corrija o estabelecimento');

  const dest: Out = { xNome: fit(recipient.name, 60), [recipient.document.tipo === 'cnpj' ? 'CNPJ' : 'CPF']: recipient.document.valor };
  if (recipient.ie && digits(recipient.ie).length >= 2) dest.IE = digits(recipient.ie);
  dest.enderDest = addressOf(recipient.address, 'dest.enderDest');

  return {
    calculo: { id: input.calculationId },
    dhEmi: input.dhEmi,
    emitente: { CNPJ: emitter.cnpj, IE: digits(emitter.ie), xNome: fit(emitter.name, 60), enderEmit: addressOf(emitter.address, 'emit.enderEmit') },
    documento: {
      ide: { cUF, mod: '76', cMunFG: input.cMunFG, finNFGas: '0', tpFat: '1', verProc: NFGAS_PROCESS_VERSION },
      dest,
      instalacao,
      gMed: [gMed],
      det: [{ nItem: '1', prod, imposto }],
      total,
      gFat: { CompetFat: billing.competence.replace('-', ''), dVencFat: billing.dueDate, dProxLeitura: reading.nextReadOn, codBarras: digits(billing.barcode) },
    },
  };
}
