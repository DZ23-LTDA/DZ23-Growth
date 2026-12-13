/**
 * F4-D3b: NFC-e (65) no simulador v2 — mesmas conferências da NF-e (MOC 7.0 Anexo I vale para 55 e 65), sem o
 * destinatário obrigatório (consumidor não identificado) e com `ide.mod` 65.
 */
import type { ModeloSimulado } from './index.js';
import { conferenciasNfe } from './nfe.js';

export const nfce: ModeloSimulado = {
  tipo: 'nfce', rota: 'nfce', mod: '65', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100',
  procRoot: 'nfeProc', docRoot: 'NFe', representacao: 'DANFCE', inutilizacao: true, recebidos: false, contingencia: ['offline'],
  leiaute: { versao: '4.00', pacote: 'PL_010i' }, conferencias: conferenciasNfe('nfce'),
};
