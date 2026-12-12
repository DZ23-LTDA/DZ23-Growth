/**
 * F4-D3b + F4-M1: CT-e (57) no simulador v2 — o lado do `open_notas_br`, implementado à parte do adaptador do DZ23 para
 * o teste de contrato pegar divergência. Grupos obrigatórios do leiaute (MOC CT-e 4.00 Anexo I e PL CT-e 4.00, TCTe):
 * `ide` com CFOP, tpCTe 0 e modal 01 (rodoviário), tomador em `ide/toma3` ou `ide/toma4`, `vPrest` (vTPrest, vRec),
 * `imp/ICMS`, `infCTeNorm/infCarga` (proPred, infQ) e `infCTeNorm/infModal/rodo`. Conferência com fonte: ICMS da
 * prestação = base × alíquota (MOC CT-e 4.00 Anexo I) e IBS/CBS (NT CT-e 2025.001 v1.14b).
 */
import type { Conferencias } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

type Aritmetica = Conferencias['aritmetica'][number];

/** IBS/CBS do grupo gIBSCBS dentro de `prefixo` (diferimento e redução não são conferidos aritmeticamente). */
export function aritmeticaIbsCbs(prefixo: string): Aritmetica[] {
  const ibs = (sub: string, aliquota: string, valor: string): Aritmetica => ({
    grupo: prefixo, base: 'vBC_cents', aliquota: `${sub}.${aliquota}`, valor: `${sub}.${valor}`, pularSe: [`${sub}.gDif`, `${sub}.gRed`, 'gRed'],
  });
  return [ibs('gIBSUF', 'pIBSUF_ppm', 'vIBSUF_cents'), ibs('gIBSMun', 'pIBSMun_ppm', 'vIBSMun_cents'), ibs('gCBS', 'pCBS_ppm', 'vCBS_cents')];
}

export const ARITMETICA_ICMS: Aritmetica = { grupo: 'ICMS.*', base: 'vBC_cents', aliquota: 'pICMS_ppm', valor: 'vICMS_cents' };

/** Conferências do CT-e 57 (normal, rodoviário). */
export function conferenciasCte(): Conferencias {
  return {
    obrigatorios: ['ide', 'ide.CFOP', 'ide.toma*', 'vPrest.vTPrest_cents', 'vPrest.vRec_cents', 'imp.ICMS', 'infCTeNorm.infCarga.proPred',
      'infCTeNorm.infCarga.infQ', 'infCTeNorm.infModal.rodo'],
    itens: 'imp',
    somas: [],
    aritmetica: [ARITMETICA_ICMS, ...aritmeticaIbsCbs('IBSCBS.gIBSCBS')],
    iguais: [['ide.tpCTe', '0'], ['ide.modal', '01']],
  };
}

export const cte: ModeloSimulado = {
  tipo: 'cte', rota: 'cte', mod: '57', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100',
  procRoot: 'cteProc', docRoot: 'CTe', representacao: 'DACTE', inutilizacao: false, recebidos: true, contingencia: ['svc', 'epec'],
  leiaute: { versao: '4.00', pacote: 'PL_CTe_400' }, conferencias: conferenciasCte(),
};
