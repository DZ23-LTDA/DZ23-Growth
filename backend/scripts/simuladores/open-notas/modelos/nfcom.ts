/**
 * F4-D3b + F4-M5: NFCom (62) no simulador v2 — o lado do `open_notas_br`, escrito à parte do adaptador do DZ23 para o teste
 * de contrato pegar divergência. Campos de ocorrência 1-1 do leiaute que o cliente informa (MOC NFCom 1.00a Anexo I):
 * ide (mod 62, cMunFG, finNFCom, tpFat), dest (xNome, indIEDest, enderDest), assinante (iCodAssinante, tpAssinante,
 * tpServUtil, e nContrato/dContratoIni fora do cofaturamento — regra G34a, rej. 537), por item prod (cProd, xProd, cClass,
 * uMed, qFaturada, vItem, vProd) e imposto; totais (G107–G136, rej. 447–459) e vNF (G137, rej. 460).
 */
import type { Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

/** Regra G34a (rejeição 537): tpFat ≠ 2 exige nContrato e dContratoIni. */
function contratoDoAssinante(documento: Record<string, unknown>): Detalhe[] {
  const ide = documento.ide as Record<string, unknown> | undefined;
  const assinante = documento.assinante as Record<string, unknown> | undefined;
  if (!assinante || ide?.tpFat === '2') return [];
  return ['nContrato', 'dContratoIni'].filter((campo) => !assinante[campo]).map((campo) => ({ campo: `assinante.${campo}`, problema: 'obrigatório (G34a, rejeição 537)' }));
}

export const nfcom: ModeloSimulado = {
  tipo: 'nfcom', rota: 'nfcom', mod: '62', prova: 'chave44', digitosProtocolo: 16, cStatAutorizado: '100',
  procRoot: 'nfcomProc', docRoot: 'NFCom', representacao: 'DANFE-COM', inutilizacao: false, recebidos: false, contingencia: ['offline'],
  leiaute: { versao: '1.00', pacote: 'PL_NFCom_100' },
  conferencias: {
    obrigatorios: ['ide', 'ide.mod', 'ide.cMunFG', 'ide.finNFCom', 'ide.tpFat', 'dest.xNome', 'dest.indIEDest', 'dest.enderDest.cMun', 'dest.enderDest.UF',
      'assinante.iCodAssinante', 'assinante.tpAssinante', 'assinante.tpServUtil', 'det', 'total.vProd_cents', 'total.vNF_cents'],
    obrigatoriosPorItem: ['prod.cProd', 'prod.xProd', 'prod.cClass', 'prod.uMed', 'prod.qFaturada_dec', 'prod.vItem_cents', 'prod.vProd_cents', 'imposto'],
    iguais: [['ide.mod', '62']],
    itens: 'det',
    somas: [
      ['total.vProd_cents', 'prod.vProd_cents'], ['total.vDesc_cents', 'prod.vDesc_cents'], ['total.ICMSTot.vBC_cents', 'imposto.ICMS*.vBC_cents'],
      ['total.ICMSTot.vICMS_cents', 'imposto.ICMS*.vICMS_cents'], ['total.vPIS_cents', 'imposto.PIS.vPIS_cents'],
      ['total.vCOFINS_cents', 'imposto.COFINS.vCOFINS_cents'], ['total.vFUST_cents', 'imposto.FUST.vFUST_cents'],
      ['total.vFUNTTEL_cents', 'imposto.FUNTTEL.vFUNTTEL_cents'],
    ],
    formulas: [{ total: 'total.vNF_cents', mais: ['total.vProd_cents'], menos: ['total.vRetTribTot.vRetPIS_cents', 'total.vRetTribTot.vRetCofins_cents', 'total.vRetTribTot.vRetCSLL_cents', 'total.vRetTribTot.vIRRF_cents'] }],
    aritmetica: [
      { grupo: 'imposto.ICMS*', base: 'vBC_cents', aliquota: 'pICMS_ppm', valor: 'vICMS_cents' },
      { grupo: 'imposto.PIS', base: 'vBC_cents', aliquota: 'pPIS_ppm', valor: 'vPIS_cents' },
      { grupo: 'imposto.COFINS', base: 'vBC_cents', aliquota: 'pCOFINS_ppm', valor: 'vCOFINS_cents' },
    ],
    regrasDocumento: [contratoDoAssinante],
  },
};
