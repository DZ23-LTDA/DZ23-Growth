/**
 * F4-D3b + F4-M5, refeito na R27-B0: NFCom (62) no simulador v2, no corpo público. Totais (G107 a G136), vNF (regra 460) e contrato do
 * assinante (G34a, rejeição 537) do MOC NFCom 1.00a.
 */
import { ehObjeto, type Conferencias, type Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

export function contas(): Conferencias['aritmetica'] {
  return [
    { grupo: 'imposto.ICMS*', base: 'vBC_cents', aliquota: 'pICMS_ppm', valor: 'vICMS_cents' },
    { grupo: 'imposto.PIS', base: 'vBC_cents', aliquota: 'pPIS_ppm', valor: 'vPIS_cents' },
    { grupo: 'imposto.COFINS', base: 'vBC_cents', aliquota: 'pCOFINS_ppm', valor: 'vCOFINS_cents' },
  ];
}

export const SOMAS_DA_CONTA: Conferencias['somas'] = [
  ['documento.total.vProd_cents', 'prod.vProd_cents'], ['documento.total.ICMSTot.vBC_cents', 'imposto.ICMS*.vBC_cents'],
  ['documento.total.ICMSTot.vICMS_cents', 'imposto.ICMS*.vICMS_cents'], ['documento.total.vPIS_cents', 'imposto.PIS.vPIS_cents'],
  ['documento.total.vCOFINS_cents', 'imposto.COFINS.vCOFINS_cents'],
];

/** Regra G34a (rejeição 537): tpFat diferente de 2 exige nContrato e dContratoIni. */
function contratoDoAssinante(corpo: Record<string, unknown>): Detalhe[] {
  const documento = ehObjeto(corpo.documento) ? corpo.documento : {};
  const assinante = ehObjeto(documento.assinante) ? documento.assinante : {};
  if (ehObjeto(documento.ide) && documento.ide.tpFat === '2') return [];
  return ['nContrato', 'dContratoIni'].filter((campo) => !assinante[campo]).map((campo) => ({ tag: `assinante/${campo}`, regra: 'MOC NFCom 1.00a, G34a (537)', recebido: null }));
}

export const nfcom: ModeloSimulado = {
  tipo: 'nfcom', rota: 'nfcom', mod: '62', prova: 'chave44', digitosProtocolo: 16, cStatAutorizado: '100', tagChave: 'chNFCom',
  procRoot: 'nfcomProc', docRoot: 'NFCom', representacao: 'DANFE-COM', servicosDeNumero: false, contingencia: true, municipioEmitente: 'emitente.enderEmit.cMun',
  // JUNCAO-R27-W1: MG, MS, MT e RS, as únicas de `data/nfcom_servicos_svrs.json` (`uf_autorizador`) no commit do contrato. SP medido no emissor de verdade: 409.
  ufsComAutorizador: ['31', '43', '50', '51'],
  leiaute: { versao: '1.00', pacote: 'PL_NFCOM_1.00 NT2026.005 RTC SN 1.01' },
  conferencias: {
    itens: 'documento.det', somas: [...SOMAS_DA_CONTA, ['documento.total.vDesc_cents', 'prod.vDesc_cents']],
    formulas: [{ total: 'documento.total.vNF_cents', mais: ['documento.total.vProd_cents'], menos: [] }], aritmetica: contas(), regrasDocumento: [contratoDoAssinante],
  },
};