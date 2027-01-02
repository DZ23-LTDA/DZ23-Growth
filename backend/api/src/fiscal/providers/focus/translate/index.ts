/**
 * Tradutor do documento interno do DZ23 (`dz23-documento-fiscal/1`, compositor da C5) para o corpo da API v2 da Focus NFe
 * (ponte, DEC-69): NF-e e NFC-e (`nfe.ts`) e NFS-e municipal (`nfse.ts`) no formato próprio da Focus, via `toFocusPayload`
 * (o único ponto de conversão de centavos para decimal). A NFS-e Nacional pela Focus recusa (número da DPS: ver `nfse.ts`).
 * Os outros modelos chegam no envelope do contrato e seguem os tradutores de `focus/models/*`. Recusa com
 * `FiscalTranslationError` — nunca corpo incompleto.
 */
import { invalidDocument, readDz23Document, unsupported } from '../../translation/dz23-document.js';
import { nfeViewOf } from '../../translation/nfe-view.js';
import { nfseViewOf } from '../../translation/nfse-view.js';
import { toFocusPayload } from '../focus-payload.mapper.js';
import { focusNfeInputOf } from './nfe.js';
import { focusNfseInputOf, refuseFocusNfseNacional } from './nfse.js';

import type { DocumentKind } from '../../fiscal-provider.port.js';
import type { FocusTranslationContext } from '../focus-envelope.js';

export async function translateDz23ToFocus(raw: unknown, model: DocumentKind, ctx: FocusTranslationContext): Promise<Record<string, unknown>> {
  const doc = readDz23Document(raw, model);
  // R27: vItem, vNFTot e a nota sem PIS e COFINS não estão ligados na ponte da Focus.
  if (doc.totais.aPagarCents !== undefined || doc.tributosExtintos !== undefined) {
    unsupported('totais.aPagarCents', 'A Focus ainda não leva a nota com CBS e IBS cobrados e sem PIS e COFINS. Emita pelo emissor fiscal.');
  }
  switch (doc.modelo) {
    case 'nfe':
    case 'nfce':
      return toFocusPayload(await focusNfeInputOf(nfeViewOf(doc, doc.modelo), ctx));
    case 'nfse':
      return toFocusPayload(focusNfseInputOf(nfseViewOf(doc, doc.modelo)));
    case 'nfse_nacional':
      return refuseFocusNfseNacional();
    default:
      return invalidDocument('modelo', 'Modelo sem tradutor do documento do DZ23 (só NF-e, NFC-e e NFS-e saem do compositor da C5).');
  }
}

/** CNPJ do emitente do documento do DZ23 (para a conferência com a conexão), ou `null`. */
export function dz23EmitterCnpj(raw: unknown): string | null {
  const identification = (raw as { identificacao?: { emitente?: { cnpj?: unknown } } } | null)?.identificacao;
  const cnpj = identification?.emitente?.cnpj;
  return typeof cnpj === 'string' ? cnpj.toUpperCase() : null;
}
