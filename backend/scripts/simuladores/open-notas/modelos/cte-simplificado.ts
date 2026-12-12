/**
 * F4-D3b + F4-M1: CT-e Simplificado (57, tpCTe 5 — NT CT-e 2024.002 v1.05; PL CT-e 4.00 TCTeSimp) no simulador v2.
 * Leiaute próprio: `toma` (0–4), `infCarga` com vCarga, entregas em `det` (vPrest, vRec, NF-e e IBSCBS de cada uma) e
 * `total` (vTPrest, vTRec); não há `vPrest` no documento. Conferências: total = Σ det (soma exata, ONB-013), ICMS do `imp`
 * = base × alíquota (MOC CT-e 4.00 Anexo I) e IBS/CBS por entrega (NT CT-e 2025.001 v1.14b).
 *
 * `itens: '*'` = cada grupo do documento é um "item" (o `imp` do ICMS e cada `det` da entrega): as somas pegam só quem tem
 * `vPrest_cents`/`vRec_cents` (as entregas) e as contas de tributo só os grupos que as têm.
 */
import { ARITMETICA_ICMS, aritmeticaIbsCbs } from './cte.js';
import type { ModeloSimulado } from './index.js';

export const cteSimplificado: ModeloSimulado = {
  tipo: 'cte_simplificado', rota: 'cte-simplificado', mod: '57', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100',
  procRoot: 'cteProc', docRoot: 'CTe', representacao: 'DACTE simplificado', inutilizacao: false, recebidos: false, contingencia: ['svc', 'epec'],
  leiaute: { versao: '4.00', pacote: 'PL_CTe_400' },
  conferencias: {
    obrigatorios: ['ide', 'toma.toma', 'infCarga.vCarga_cents', 'infCarga.proPred', 'infCarga.infQ', 'det', 'det.vPrest_cents', 'det.vRec_cents',
      'det.infNFe', 'imp.ICMS', 'total.vTPrest_cents', 'total.vTRec_cents'],
    itens: '*',
    somas: [['total.vTPrest_cents', 'vPrest_cents'], ['total.vTRec_cents', 'vRec_cents']],
    aritmetica: [ARITMETICA_ICMS, ...aritmeticaIbsCbs('IBSCBS.gIBSCBS')],
    iguais: [['ide.tpCTe', '5'], ['ide.modal', '01']],
  },
};
