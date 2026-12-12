/**
 * F4-D3b + F4-M1: CT-e (modelo 57) no contrato v2 (ONB-140). A D3b deu o envelope; a M1 completou com os grupos
 * obrigatórios do leiaute (MOC CT-e 4.00 Anexo I e PL CT-e 4.00, `cteTiposBasico_v4.00.xsd` TCTe —
 * `evidencias/F04/K2/fontes/cte-schemas-nt-2026-004-v1.01`): `ide` (CFOP, tpCTe 0, modal 01 rodoviário — único modal
 * desta versão), tomador (`ide/toma3` ou `ide/toma4`), `vPrest` (vTPrest, vRec), `imp/ICMS` e `infCTeNorm` com
 * `infCarga` (proPred, infQ) e o modal (`infModal/rodo`; o RNTRC é credencial do emissor, ONB-073).
 *
 * Conferências com fonte: ICMS da prestação valor = base × alíquota (MOC CT-e 4.00 Anexo I, "Valor do imposto não
 * corresponde à base de cálculo X alíquota" — `evidencias/F04/K2/fontes/cte-moc-4.00-anexo1-leiaute`) e IBS/CBS no grupo
 * gIBSCBS (NT CT-e 2025.001 v1.14b, `cte-nt-2025-001-v1.14b-rtc`). O Anexo I tolera R$ 0,10 em somatórios; o contrato do
 * DZ23 (ONB-013) exige soma exata.
 */
import type { DocumentKind } from '../../../fiscal-provider.port.js';
import { defineModel, ibsCbsArithmetic, type ModelSpec, type RequiredRule } from './spec.js';

const LEIAUTE = 'MOC CT-e 4.00 Anexo I / PL CT-e 4.00 (TCTe)';

const CTE_REQUIRED: readonly RequiredRule[] = [
  { path: 'ide' },
  { path: 'ide.CFOP', source: LEIAUTE },
  { path: 'ide.tpCTe', equals: '0', source: `${LEIAUTE}: CT-e normal (complementar e substituto ainda não emitidos pelo DZ23)` },
  { path: 'ide.modal', equals: '01', source: `${LEIAUTE}: modal rodoviário (único modal desta versão)` },
  { path: 'ide.toma*', source: `${LEIAUTE}: tomador em toma3 ou toma4` },
  { path: 'vPrest.vTPrest_cents', source: LEIAUTE },
  { path: 'vPrest.vRec_cents', source: LEIAUTE },
  { path: 'imp.ICMS', source: LEIAUTE },
  { path: 'infCTeNorm.infCarga.proPred', source: LEIAUTE },
  { path: 'infCTeNorm.infCarga.infQ', source: LEIAUTE },
  { path: 'infCTeNorm.infModal.rodo', source: `${LEIAUTE} (cteModalRodoviario_v4.00.xsd)` },
];

export function cteSpec(model: Extract<DocumentKind, 'cte' | 'cteos' | 'cte_simplificado'>): ModelSpec {
  return {
    model,
    // O "item" do CT-e para tributo é a própria prestação: o grupo `imp` fica no documento.
    items: 'imp',
    source: 'MOC CT-e 4.00 Anexo I (imp/ICMS, vPrest) e NT CT-e 2025.001 v1.14b (gIBSCBS)',
    required: model === 'cte' ? CTE_REQUIRED : [
      { path: 'ide' },
      { path: 'vPrest.vTPrest_cents' },
      { path: 'imp' },
      ...(model === 'cte_simplificado' ? [{ path: 'ide.tpCTe', equals: '5', source: 'NT CT-e 2024.002 v1.05: CT-e Simplificado é tpCTe 5' }] : []),
    ],
    sums: [],
    formulas: [],
    counts: [],
    arithmetic: [
      { group: 'ICMS.*', base: ['vBC_cents'], rate: 'pICMS_ppm', value: 'vICMS_cents' },
      ...ibsCbsArithmetic('IBSCBS.gIBSCBS'),
    ],
  };
}

export const cteModel = defineModel(cteSpec('cte'));
