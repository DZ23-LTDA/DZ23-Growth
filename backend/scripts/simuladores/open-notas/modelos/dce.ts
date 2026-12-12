/**
 * F4-D3b + F4-M4: DC-e (99) no simulador v2 — declaração sem tributo (Manual DC-e 1.00 Anexo I e NT 2024.001 v1.40).
 * Obrigatórios e soma iguais aos do modelo do adaptador (`models/dce.ts`): `vDC` = soma dos `vProd` (W16-20).
 */
import type { ModeloSimulado } from './index.js';

export const dce: ModeloSimulado = {
  tipo: 'dce', rota: 'dce', mod: '99', prova: 'chave44', digitosProtocolo: 16, cStatAutorizado: '100',
  procRoot: 'dceProc', docRoot: 'DCe', representacao: 'DACE', inutilizacao: false, recebidos: false, contingencia: ['offline'],
  leiaute: { versao: '1.00', pacote: 'PL_DCe_100a' },
  conferencias: {
    obrigatorios: ['ide', 'dest', 'det', 'total.vDC_cents', 'transp.modTrans'],
    itens: 'det',
    somas: [['total.vDC_cents', 'prod.vProd_cents']],
    aritmetica: [],
  },
};
