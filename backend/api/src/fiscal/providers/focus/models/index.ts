/**
 * F4-FOCUS-PONTE: tradutores "envelope do contrato v2 → corpo da Focus NFe" por modelo. NF-e, NFC-e e NFS-e municipal
 * seguem no formato próprio da Focus (`focus-payload.mapper.ts`, D2); os demais modelos chegam no envelope que os
 * compositores do DZ23 montam para o `open_notas_br` e são traduzidos aqui, sem mudar compositor nenhum.
 */
import { translateCte, translateCteOs, translateCteSimplificado } from './cte.js';
import { translateDce } from './dce.js';
import { translateMdfe } from './mdfe.js';
import { translateNfcom } from './nfcom.js';
import { translateNfgas } from './nfgas.js';
import { translateNfseNacional } from './nfse-nacional.js';

import type { DocumentKind } from '../../fiscal-provider.port.js';
import type { FocusEnvelopeTranslator } from '../focus-envelope.js';

export const FOCUS_ENVELOPE_TRANSLATORS: Readonly<Partial<Record<DocumentKind, FocusEnvelopeTranslator>>> = Object.freeze({
  nfse_nacional: translateNfseNacional,
  cte: translateCte,
  cteos: translateCteOs,
  cte_simplificado: translateCteSimplificado,
  mdfe: translateMdfe,
  dce: translateDce,
  nfcom: translateNfcom,
  nfgas: translateNfgas,
});
