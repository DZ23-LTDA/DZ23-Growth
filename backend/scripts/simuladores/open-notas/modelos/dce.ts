/** F4-D3b + F4-M4, refeito na R27-B0: DC-e (99) no simulador v2, no corpo público: `vDC` = soma dos `vProd` (Manual DC-e, W16-20). */
import type { ModeloSimulado } from './index.js';

export const dce: ModeloSimulado = {
  tipo: 'dce', rota: 'dce', mod: '99', prova: 'chave44', digitosProtocolo: 16, cStatAutorizado: '100', tagChave: 'chDCe',
  procRoot: 'dceProc', docRoot: 'DCe', representacao: 'DACE', servicosDeNumero: false, contingencia: true, municipioEmitente: 'documento.emit.enderEmit.cMun',
  leiaute: { versao: '1.00', pacote: 'PL_DCe_v1.00a NT2024.001 v1.00' },
  conferencias: { itens: 'documento.det', somas: [['documento.total.vDC_cents', 'prod.vProd_cents']], aritmetica: [] },
};