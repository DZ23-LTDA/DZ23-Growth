/**
 * F4-D3b: NFS-e municipal (ABRASF) no simulador v2 (ONB-130). "Prefeitura" SINTÉTICA: número + código de verificação;
 * nenhuma regra de município real.
 */
import type { ModeloSimulado } from './index.js';
import { apurarIss, conferenciasNfse } from './nfse-nacional.js';

export const nfseMunicipal: ModeloSimulado = {
  tipo: 'nfse', rota: 'nfse-municipal', mod: null, prova: 'abrasf', digitosProtocolo: null, cStatAutorizado: '100',
  procRoot: 'CompNfse', docRoot: 'Nfse', representacao: 'DANFSe municipal', inutilizacao: false, recebidos: false, contingencia: [],
  leiaute: { versao: 'ABRASF', pacote: 'SIMULADOR' }, conferencias: conferenciasNfse(true), apurar: apurarIss,
};
