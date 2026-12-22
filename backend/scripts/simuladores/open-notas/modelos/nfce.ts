/**
 * F4-D3b, refeito na R27-B0: NFC-e (65) no simulador v2 — as contas da NF-e no corpo público, com o consumidor não identificado
 * aceito e o PIS/COFINS facultativo (MOC 7.0, Q01 e S01 são do modelo 55).
 */
import type { ModeloSimulado } from './index.js';
import { conferenciasNfe } from './nfe.js';

export const nfce: ModeloSimulado = {
  tipo: 'nfce', rota: 'nfce', mod: '65', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chNFe',
  procRoot: 'nfeProc', docRoot: 'NFe', representacao: 'DANFCE', servicosDeNumero: true, contingencia: true, municipioEmitente: 'emitente.codigo_municipio',
  leiaute: { versao: '4.00', pacote: 'PL_010i' }, conferencias: conferenciasNfe('nfce'),
};