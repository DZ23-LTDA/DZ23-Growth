/**
 * F4-D3b + F4-M1, refeito na R27-B0: CT-e (57) no simulador v2, no corpo público (nomes por extenso, dinheiro e alíquota em texto
 * decimal). Contas do MOC CT-e 4.00 Anexo I (ICMS = base × alíquota) e da NT CT-e 2025.001 v1.14b (IBS/CBS); CT-e rodoviário exige o
 * RNTRC do emitente (`app/cte/gerador.py` do commit do contrato).
 */
import type { Conferencias, Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

type Aritmetica = Conferencias['aritmetica'][number];

export function aritmeticaIbsCbs(grupo = 'ibscbs.valores'): Aritmetica[] {
  return ['ibs_uf', 'ibs_mun', 'cbs'].map((parte) => ({
    grupo, base: 'base', aliquota: `${parte}.aliquota`, valor: `${parte}.valor`, pularSe: [`${parte}.percentual_diferimento`, `${parte}.percentual_reducao`],
  }));
}

export const ARITMETICA_ICMS: Aritmetica = { grupo: 'icms', base: 'base', aliquota: 'aliquota', valor: 'valor' };

export function regraRntrc(corpo: Record<string, unknown>): Detalhe[] {
  return corpo.modal === '01' && !corpo.rntrc ? [{ tag: 'rodo/RNTRC', regra: 'CT-e rodoviário exige RNTRC do emitente', recebido: null }] : [];
}

export const cte: ModeloSimulado = {
  tipo: 'cte', rota: 'cte', mod: '57', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chCTe',
  procRoot: 'cteProc', docRoot: 'CTe', representacao: 'DACTE', servicosDeNumero: false, contingencia: false, municipioEmitente: 'emitente.endereco.municipio_ibge',
  leiaute: { versao: '4.00', pacote: 'PL_CTe_400 NT 2026.005 RTC SN 1.01' },
  conferencias: {
    exigidos: [['carga', 'MOC CT-e 4.00, infCarga 1-1 no CT-e normal']], itens: null, somas: [], aritmetica: [ARITMETICA_ICMS, ...aritmeticaIbsCbs()], regrasDocumento: [regraRntrc],
  },
};