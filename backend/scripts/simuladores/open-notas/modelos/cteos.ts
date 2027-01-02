/** F4-D3b + F4-M1, refeito na R27-B0: CT-e OS (67) no simulador v2, no corpo público; mesmas contas do CT-e (MOC CT-e 4.00). */
import { ARITMETICA_ICMS, aritmeticaIbsCbs } from './cte.js';
import type { ModeloSimulado } from './index.js';

export const cteos: ModeloSimulado = {
  tipo: 'cteos', rota: 'cteos', mod: '67', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chCTe',
  procRoot: 'cteOSProc', docRoot: 'CTeOS', representacao: 'DACTE OS', servicosDeNumero: false, contingencia: false, municipioEmitente: 'emitente.endereco.municipio_ibge',
  leiaute: { versao: '4.00', pacote: 'PL_CTe_400 NT 2026.005 RTC SN 1.01' },
  conferencias: {
    itens: null, somas: [], aritmetica: [ARITMETICA_ICMS, ...aritmeticaIbsCbs()],
    regrasDocumento: [(corpo) => (['6', '8'].includes(String(corpo.tipo_servico)) && !corpo.modal
      ? [{ tag: 'infModal/rodoOS', regra: 'MOC CT-e 4.00, CT-e OS de pessoas e de bagagem exige o modal (TAF ou registro estadual)', recebido: null }] : [])],
  },
};