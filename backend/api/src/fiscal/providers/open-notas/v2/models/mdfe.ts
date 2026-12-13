/**
 * F4-D3b + F4-M3: MDF-e (modelo 58) no contrato v2 (ONB-170). MDF-e não tem grupo de tributo (só totais da carga). A D3b
 * deu o envelope e a contagem; a M3 completou com os grupos e campos de ocorrência 1-1 do leiaute do MDF-e rodoviário
 * (MOC MDF-e 3.00b Anexo I e PL MDF-e 3.00b NT 2025.001 v1.05, `mdfeTiposBasico_v3.00.xsd` e
 * `mdfeModalRodoviario_v3.00.xsd` — `evidencias/F04/K2/fontes/mdfe-pl-mdfe-300b-nt012025-1-04`): `ide` com tpEmit,
 * modal 1 (rodoviário — único modal desta versão), UFIni, UFFim e infMunCarrega; `infModal/rodo/veicTracao` com placa,
 * tara, condutor, tpRod e tpCar; `infDoc/infMunDescarga`; `tot` com vCarga, cUnid e qCarga.
 *
 * Conferência com fonte: a quantidade de CT-e e de NF-e informada em `tot` (qCTe, qNFe) bate com os documentos
 * relacionados por município de descarregamento (MOC MDF-e 3.00b Anexo I, regra F51, rej. 667 — `evidencias/F04/K2/fontes/
 * mdfe-moc-mdfe-anexo-i-leiaute-e-regras-valida-o-v3-00b`).
 */
import { defineModel } from './spec.js';

const SOURCE = 'MOC MDF-e 3.00b Anexo I (tot/qCTe, tot/qNFe: regra F51)';
const LEIAUTE = 'MOC MDF-e 3.00b Anexo I / PL MDF-e 3.00b (mdfeModalRodoviario)';

export const mdfeModel = defineModel({
  model: 'mdfe',
  items: null,
  source: SOURCE,
  required: [
    { path: 'ide' },
    { path: 'ide.tpEmit', source: LEIAUTE },
    { path: 'ide.modal', equals: '1', source: `${LEIAUTE}: modal rodoviário (único modal desta versão)` },
    { path: 'ide.UFIni', source: LEIAUTE },
    { path: 'ide.UFFim', source: LEIAUTE },
    { path: 'ide.infMunCarrega', source: `${LEIAUTE}: infMunCarrega 1-50` },
    { path: 'infModal' },
    { path: 'infModal.rodo.veicTracao.placa', source: LEIAUTE },
    { path: 'infModal.rodo.veicTracao.tara', source: LEIAUTE },
    { path: 'infModal.rodo.veicTracao.condutor', source: `${LEIAUTE}: condutor 1-10` },
    { path: 'infModal.rodo.veicTracao.tpRod', source: LEIAUTE },
    { path: 'infModal.rodo.veicTracao.tpCar', source: LEIAUTE },
    { path: 'infDoc' },
    { path: 'infDoc.infMunDescarga', source: `${LEIAUTE}: infMunDescarga 1-1000` },
    { path: 'tot' },
    { path: 'tot.vCarga_cents', source: LEIAUTE },
    { path: 'tot.cUnid', source: LEIAUTE },
    { path: 'tot.qCarga_dec', source: LEIAUTE },
  ],
  sums: [],
  formulas: [],
  counts: [
    { total: 'tot.qCTe', path: 'infDoc.infMunDescarga.infCTe', source: SOURCE },
    { total: 'tot.qNFe', path: 'infDoc.infMunDescarga.infNFe', source: SOURCE },
  ],
  arithmetic: [],
});
