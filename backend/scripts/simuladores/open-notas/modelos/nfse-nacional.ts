/**
 * F4-D3b, refeito na R27-B0: NFS-e Nacional no simulador v2. O pedido leva o `infDPS` do leiaute
 * (serviço, ISS, retenções e IBS/CBS); da configuração fiscal do tenant (`GET /v1/me/config-fiscal`) saem o ambiente, a série e o número.
 */
import type { ModeloSimulado } from './index.js';

export const nfseNacional: ModeloSimulado = {
  tipo: 'nfse_nacional', rota: 'nfse-nacional', mod: null, prova: 'chave50', digitosProtocolo: null, cStatAutorizado: '100', tagChave: 'chNFSe',
  procRoot: 'NFSe', docRoot: 'infNFSe', representacao: 'DANFSe', servicosDeNumero: false, contingencia: false, municipioEmitente: null,
  leiaute: { versao: '1.02', pacote: 'DPS/NFS-e nacional 1.01 ou 1.02, pela data e pelo ambiente' }, conferencias: { itens: null, somas: [], aritmetica: [] },
};