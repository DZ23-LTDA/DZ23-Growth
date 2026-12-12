/**
 * F4-D3b + F4-M1: CT-e Simplificado (modelo 57, `tpCTe` 5 — NT CT-e 2024.002 v1.05, `evidencias/F04/K2/fontes/
 * cte-nt-2024-002-v1.05-simplificado`; PL CT-e 4.00 TCTeSimp) no contrato v2 (ONB-160). Leiaute próprio: tomador no grupo
 * `toma` (0–4), carga `infCarga` com `vCarga`, várias entregas em `det` (1–999, cada uma com vPrest, vRec, NF-e e o seu
 * IBSCBS) e os totais em `total` (vTPrest, vTRec) — não há `vPrest` no documento.
 *
 * Conferências: `total/vTPrest` = Σ `det/vPrest` e `total/vTRec` = Σ `det/vRec` (ONB-013, soma exata); ICMS da prestação
 * = base × alíquota no `imp` (MOC CT-e 4.00 Anexo I, aplicado ao simplificado pela NT 2024.002 G042); IBS/CBS de cada
 * entrega (NT CT-e 2025.001 v1.14b).
 */
import {
  arithmeticProblems,
  defineModel,
  documentoOf,
  ibsCbsArithmetic,
  totalProblems,
  type ModelSpec,
  type OpenNotasV2ModelBuilder,
} from './spec.js';
import { OpenNotasV2Error } from '../errors-v2.js';
import type { ProviderDocument } from '../../../fiscal-provider.port.js';

const LEIAUTE = 'NT CT-e 2024.002 v1.05 / PL CT-e 4.00 (TCTeSimp)';

/** ICMS no `imp` do documento. */
const SPEC: ModelSpec = {
  model: 'cte_simplificado',
  items: 'imp',
  source: `${LEIAUTE}; MOC CT-e 4.00 Anexo I (imp/ICMS); NT CT-e 2025.001 v1.14b (gIBSCBS)`,
  required: [
    { path: 'ide' },
    { path: 'ide.tpCTe', equals: '5', source: 'NT CT-e 2024.002 v1.05: CT-e Simplificado é tpCTe 5' },
    { path: 'ide.modal', equals: '01', source: `${LEIAUTE}: modal rodoviário (único modal desta versão)` },
    { path: 'toma.toma', source: `${LEIAUTE}: tomador do serviço` },
    { path: 'infCarga.vCarga_cents', source: LEIAUTE },
    { path: 'infCarga.proPred', source: LEIAUTE },
    { path: 'infCarga.infQ', source: LEIAUTE },
    { path: 'det', source: `${LEIAUTE}: det 1–999` },
    { path: 'det.vPrest_cents', source: LEIAUTE },
    { path: 'det.vRec_cents', source: LEIAUTE },
    { path: 'det.infNFe', source: LEIAUTE },
    { path: 'imp.ICMS', source: LEIAUTE },
    { path: 'total.vTPrest_cents', source: LEIAUTE },
    { path: 'total.vTRec_cents', source: LEIAUTE },
  ],
  sums: [],
  formulas: [],
  counts: [],
  arithmetic: [{ group: 'ICMS.*', base: ['vBC_cents'], rate: 'pICMS_ppm', value: 'vICMS_cents' }],
};

/** Por entrega: somas dos totais e IBS/CBS de cada `det`. */
const DELIVERIES: ModelSpec = {
  ...SPEC,
  items: 'det',
  required: [],
  sums: [{ total: 'total.vTPrest_cents', item: 'vPrest_cents' }, { total: 'total.vTRec_cents', item: 'vRec_cents' }],
  arithmetic: ibsCbsArithmetic('IBSCBS.gIBSCBS'),
};

const base = defineModel(SPEC);

export const cteSimplificadoModel: OpenNotasV2ModelBuilder = Object.freeze({
  model: base.model,
  spec: base.spec,
  build: (doc: ProviderDocument) => base.build(doc),
  assertTotals(doc: ProviderDocument) {
    base.assertTotals(doc);
    const documento = documentoOf(doc);
    const totals = totalProblems(documento, DELIVERIES);
    if (totals.length > 0) throw new OpenNotasV2Error('TOTAL_DIVERGENTE', { details: totals });
    const arithmetic = arithmeticProblems(documento, DELIVERIES);
    if (arithmetic.length > 0) throw new OpenNotasV2Error('TRIBUTO_INCONSISTENTE', { details: arithmetic });
  },
});
