/**
 * F4-D3b + F4-M1, refeito na R27-B0: CT-e Simplificado (57, tpCTe 5; NT CT-e 2024.002 v1.05) no simulador v2, no corpo público:
 * `entregas[]` com valor e IBS/CBS de cada uma, total = soma das entregas e ICMS do documento.
 */
import { conferir } from '../envelope.js';
import { ARITMETICA_ICMS, aritmeticaIbsCbs, regraRntrc } from './cte.js';
import type { ModeloSimulado } from './index.js';

export const cteSimplificado: ModeloSimulado = {
  tipo: 'cte_simplificado', rota: 'cte-simplificado', mod: '57', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chCTe',
  procRoot: 'cteSimpProc', docRoot: 'CTeSimp', representacao: 'DACTE simplificado', servicosDeNumero: false, contingencia: false,
  municipioEmitente: 'emitente.endereco.municipio_ibge', leiaute: { versao: '4.00', pacote: 'PL_CTe_400 NT 2026.005 RTC SN 1.01' },
  conferencias: {
    itens: 'entregas', somas: [['valor_total', 'valor'], ['valor_receber', 'valor_receber']], aritmetica: aritmeticaIbsCbs(), regrasDocumento: [regraRntrc, (corpo) => {
      // O ICMS é do documento, não da entrega: a mesma conta do CT-e.
      conferir({ icms: corpo.icms }, { itens: null, somas: [], aritmetica: [ARITMETICA_ICMS] });
      return [];
    }],
  },
};
