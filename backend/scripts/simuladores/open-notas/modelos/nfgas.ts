/**
 * F4-D3b + F4-M6, refeito na R27-B0: NFGas (76) no simulador v2, no corpo público. Medidor (G180 e G181, rejeições 520 e 521), classe
 * 99 (522) e fatura do faturamento normal (campo 383) do MOC NFGas 1.00g.
 */
import { ehObjeto, pegar, type Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';
import { SOMAS_DA_CONTA, contas } from './nfcom.js';

function regras(corpo: Record<string, unknown>): Detalhe[] {
  const documento = ehObjeto(corpo.documento) ? corpo.documento : {};
  const problemas: Detalhe[] = [];
  pegar(documento, 'gMed').filter(ehObjeto).forEach((medidor, indice) => {
    if (medidor.tpEqp === '1' && !medidor.tpMedidor) problemas.push({ tag: `gMed[${indice + 1}]/tpMedidor`, regra: 'MOC NFGas 1.00g, G180 (520)', recebido: null });
    if (medidor.tpEqp === '2' && medidor.tpMedidor) problemas.push({ tag: `gMed[${indice + 1}]/tpMedidor`, regra: 'MOC NFGas 1.00g, G181 (521)', recebido: String(medidor.tpMedidor) });
  });
  if (ehObjeto(documento.instalacao) && documento.instalacao.tpClasse === '99' && !documento.instalacao.xClasse) problemas.push({ tag: 'instalacao/xClasse', regra: 'MOC NFGas 1.00g (522)', recebido: null });
  if (ehObjeto(documento.ide) && documento.ide.tpFat !== '2' && !documento.gFat) problemas.push({ tag: 'gFat', regra: 'MOC NFGas 1.00g, campo 383', recebido: null });
  const fatura = documento.gFat;
  if (ehObjeto(fatura) && !fatura.codDebAuto && !(fatura.codBanco && fatura.codAgencia)) problemas.push({ tag: 'gFat', regra: 'MOC NFGas 1.00g: codDebAuto ou o par codBanco e codAgencia', recebido: null });
  if (ehObjeto(documento.ide) && ['1', '2'].includes(String(documento.ide.tpFat)) && !documento.gAgencia) problemas.push({ tag: 'gAgencia', regra: 'G169 (rejeição 271)', recebido: null });
  return problemas;
}

export const nfgas: ModeloSimulado = {
  tipo: 'nfgas', rota: 'nfgas', mod: '76', prova: 'chave44', digitosProtocolo: 16, cStatAutorizado: '100', tagChave: 'chNFGas',
  procRoot: 'nfgasProc', docRoot: 'NFGas', representacao: 'DANFGas', servicosDeNumero: false, contingencia: true, municipioEmitente: 'emitente.enderEmit.cMun',
  leiaute: { versao: '1.00', pacote: 'PL_NFGas NT2026.004 RTC 1.02' },
  conferencias: { itens: 'documento.det', somas: SOMAS_DA_CONTA, aritmetica: contas(), regrasDocumento: [regras] },
};