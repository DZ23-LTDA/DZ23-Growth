/**
 * F4-D3b, refeito na R27-B0: NFS-e Nacional no simulador v2. O pedido público só leva valor, descrição, competência e tomador; código do
 * serviço, alíquota do ISS e regime saem da configuração fiscal do tenant (`GET /v1/me/config-fiscal`), como no emissor.
 */
import type { ModeloSimulado } from './index.js';

export const nfseNacional: ModeloSimulado = {
  tipo: 'nfse_nacional', rota: 'nfse-nacional', mod: null, prova: 'chave50', digitosProtocolo: null, cStatAutorizado: '100', tagChave: 'chNFSe',
  procRoot: 'NFSe', docRoot: 'infNFSe', representacao: 'DANFSe', servicosDeNumero: false, contingencia: false, municipioEmitente: null,
  leiaute: { versao: '1.02', pacote: 'DPS/NFS-e nacional 1.01 ou 1.02, pela data e pelo ambiente' }, conferencias: { itens: null, somas: [], aritmetica: [] },
};