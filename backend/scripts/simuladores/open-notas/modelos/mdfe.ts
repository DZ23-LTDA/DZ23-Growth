/**
 * F4-D3b + F4-M3: MDF-e (58) no simulador v2 — o lado do `open_notas_br`, implementado à parte do adaptador do DZ23 para
 * o teste de contrato pegar divergência. Sem tributo. Grupos e campos de ocorrência 1-1 do leiaute do MDF-e rodoviário
 * (MOC MDF-e 3.00b Anexo I; PL MDF-e 3.00b, `mdfeModalRodoviario_v3.00.xsd`): `ide` (tpEmit, modal 1, UFIni, UFFim,
 * infMunCarrega), `infModal/rodo/veicTracao` (placa, tara, condutor, tpRod, tpCar), `infDoc/infMunDescarga` e `tot`
 * (vCarga, cUnid, qCarga). Conferência com fonte: qCTe/qNFe = documentos relacionados (Anexo I, regra F51).
 * Encerramento (110112) e inclusão de condutor (110114) em `eventos.ts`.
 */
import type { ModeloSimulado } from './index.js';

export const mdfe: ModeloSimulado = {
  tipo: 'mdfe', rota: 'mdfe', mod: '58', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100',
  procRoot: 'mdfeProc', docRoot: 'MDFe', representacao: 'DAMDFE', inutilizacao: false, recebidos: false, contingencia: ['offline'],
  leiaute: { versao: '3.00', pacote: 'PL_MDFe_300b' },
  conferencias: {
    obrigatorios: ['ide', 'ide.tpEmit', 'ide.modal', 'ide.UFIni', 'ide.UFFim', 'ide.infMunCarrega', 'infModal', 'infModal.rodo.veicTracao.placa',
      'infModal.rodo.veicTracao.tara', 'infModal.rodo.veicTracao.condutor', 'infModal.rodo.veicTracao.tpRod', 'infModal.rodo.veicTracao.tpCar', 'infDoc',
      'infDoc.infMunDescarga', 'tot', 'tot.vCarga_cents', 'tot.cUnid', 'tot.qCarga_dec'],
    itens: null, somas: [], aritmetica: [],
    contagens: [['tot.qCTe', 'infDoc.infMunDescarga.infCTe'], ['tot.qNFe', 'infDoc.infMunDescarga.infNFe']],
    iguais: [['ide.modal', '1']],
  },
};
