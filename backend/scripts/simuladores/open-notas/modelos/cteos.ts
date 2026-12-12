/**
 * F4-D3b + F4-M1: CT-e OS (67) no simulador v2. Grupos obrigatórios do leiaute do CT-e OS (MOC CT-e 4.00 Anexo I e PL
 * CT-e 4.00, TCTeOS): `ide` com CFOP e modal 01, tomador `toma` com nome, `vPrest`, `imp/ICMS` e
 * `infCTeNorm/infServico/xDescServ`. Mesmas conferências de tributo do CT-e (MOC CT-e 4.00).
 */
import { ARITMETICA_ICMS, aritmeticaIbsCbs } from './cte.js';
import type { ModeloSimulado } from './index.js';

export const cteos: ModeloSimulado = {
  tipo: 'cteos', rota: 'cteos', mod: '67', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100',
  procRoot: 'cteOSProc', docRoot: 'CTeOS', representacao: 'DACTE OS', inutilizacao: false, recebidos: false, contingencia: [],
  leiaute: { versao: '4.00', pacote: 'PL_CTe_400' },
  conferencias: {
    obrigatorios: ['ide', 'ide.CFOP', 'toma.xNome', 'vPrest.vTPrest_cents', 'vPrest.vRec_cents', 'imp.ICMS', 'infCTeNorm.infServico.xDescServ'],
    itens: 'imp',
    somas: [],
    aritmetica: [ARITMETICA_ICMS, ...aritmeticaIbsCbs('IBSCBS.gIBSCBS')],
    iguais: [['ide.modal', '01']],
  },
};
