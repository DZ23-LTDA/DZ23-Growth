/**
 * F4-D3b + F4-M3, refeito na R27-B0: MDF-e (58) no simulador v2, no corpo público. Regras do MOC MDF-e 3.00b conferidas pelo emissor
 * (`app/mdfe` do commit do contrato): F26 (ao menos uma chave por descarga), F108 (RNTRC do prestador em viagem interestadual), F54
 * (produto predominante do prestador) e F91 (seguro do prestador).
 */
import { ehObjeto, pegar, type Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

function regras(corpo: Record<string, unknown>): Detalhe[] {
  const problemas: Detalhe[] = [];
  const lista = (valor: unknown) => (Array.isArray(valor) ? valor.length : 0);
  pegar(corpo, 'descargas').filter(ehObjeto).forEach((descarga, indice) => {
    if (lista(descarga.chaves_nfe) + lista(descarga.chaves_cte) === 0) problemas.push({ tag: `infMunDescarga[${indice + 1}]`, regra: 'MOC MDF-e 3.00b, F26: ao menos um CT-e ou NF-e por município de descarga', recebido: 0 });
  });
  if (corpo.tipo_emitente !== '2') {
    if (corpo.uf_inicio !== corpo.uf_fim && !pegar(corpo, 'modal_rodoviario.antt.rntrc')[0]) problemas.push({ tag: 'infANTT/RNTRC', regra: 'MOC MDF-e 3.00b, F108 (688): operação interestadual exige o RNTRC do emitente', recebido: null });
    if (!corpo.produto_predominante) problemas.push({ tag: 'prodPred', regra: 'MOC MDF-e 3.00b, F54: produto predominante do prestador', recebido: null });
    if (lista(corpo.seguros) === 0) problemas.push({ tag: 'seg', regra: 'MOC MDF-e 3.00b, F91: seguro da carga do prestador', recebido: null });
  }
  return problemas;
}

export const mdfe: ModeloSimulado = {
  tipo: 'mdfe', rota: 'mdfe', mod: '58', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chMDFe',
  procRoot: 'mdfeProc', docRoot: 'MDFe', representacao: 'DAMDFE', servicosDeNumero: false, contingencia: true, municipioEmitente: 'emitente.municipio_ibge',
  leiaute: { versao: '3.00', pacote: 'MDF-e 3.00b' }, conferencias: { itens: null, somas: [], aritmetica: [], regrasDocumento: [regras] },
};