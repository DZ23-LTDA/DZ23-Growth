/**
 * F4-D3b + F4-M1: CT-e OS (modelo 67) no contrato v2 (ONB-150). Grupos obrigatórios do leiaute do CT-e OS (MOC CT-e
 * 4.00 Anexo I e PL CT-e 4.00, `cteTiposBasico_v4.00.xsd` TCTeOS): `ide` (CFOP, modal 01), tomador `toma` (com nome),
 * `vPrest`, `imp/ICMS` e `infCTeNorm/infServico/xDescServ`. O CT-e OS NÃO tem `infCarga` nem `infDoc` (o leiaute não
 * tem esses grupos): pedido com eles é recusado antes de enviar. Mesmas conferências de tributo do CT-e.
 */
import type { ProviderDocument } from '../../../fiscal-provider.port.js';
import { cteSpec } from './cte.js';
import { collect, defineModel, documentoOf, invalid, type OpenNotasV2ModelBuilder } from './spec.js';

const LEIAUTE = 'MOC CT-e 4.00 Anexo I / PL CT-e 4.00 (TCTeOS)';

const base = defineModel({
  ...cteSpec('cteos'),
  required: [
    { path: 'ide' },
    { path: 'ide.CFOP', source: LEIAUTE },
    { path: 'ide.modal', equals: '01', source: `${LEIAUTE}: modal rodoviário (único modal desta versão)` },
    { path: 'toma.xNome', source: `${LEIAUTE}: tomador do serviço` },
    { path: 'vPrest.vTPrest_cents', source: LEIAUTE },
    { path: 'vPrest.vRec_cents', source: LEIAUTE },
    { path: 'imp.ICMS', source: LEIAUTE },
    { path: 'infCTeNorm.infServico.xDescServ', source: LEIAUTE },
  ],
});

/** Grupos que não existem no CT-e OS. */
const FORBIDDEN = ['infCarga', 'infCTeNorm.infCarga', 'infCTeNorm.infDoc', 'infDoc', 'det'] as const;

export const cteosModel: OpenNotasV2ModelBuilder = Object.freeze({
  model: base.model,
  spec: base.spec,
  build(doc: ProviderDocument) {
    const documento = documentoOf(doc);
    const present = FORBIDDEN.filter((path) => collect(documento, path).length > 0);
    if (present.length > 0) {
      throw invalid('O CT-e OS não tem carga nem documentos transportados.', present.map((campo) => ({ campo, problema: 'grupo inexistente no CT-e OS', fonte: LEIAUTE })));
    }
    return base.build(doc);
  },
  assertTotals(doc: ProviderDocument) {
    base.assertTotals(doc);
  },
});
