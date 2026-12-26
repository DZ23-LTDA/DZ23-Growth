/**
 * Tradutor do documento interno do DZ23 (`dz23-documento-fiscal/1`, compositor da C5) para o que o adaptador v2 do
 * open_notas_br envia (`OpenNotasV2DocumentInput`: `{ calculo, dhEmi, emitente, documento, conferencia_dz23? }`, ONB-010 a
 * 015). Um tradutor por modelo: NF-e e NFC-e (`nfe.ts`), NFS-e municipal e NFS-e Nacional (`nfse.ts`); os outros modelos
 * chegam já no envelope (compositores M1, M3, M4, M5, M6). Função pura; recusa com `FiscalTranslationError`.
 */
import { readDz23Document, invalidDocument } from '../../../translation/dz23-document.js';
import { nfeViewOf } from '../../../translation/nfe-view.js';
import { nfseViewOf } from '../../../translation/nfse-view.js';
import { renderNfeForOpenNotas } from './nfe.js';
import { renderNfseForOpenNotas } from './nfse.js';

import type { NfeEmitterSupport } from '../../../translation/nfe-view.js';
import type { DocumentKind } from '../../../fiscal-provider.port.js';
import type { OpenNotasV2DocumentInput } from '../envelope.mapper.js';

export function translateDz23ToOpenNotasV2(raw: unknown, model: DocumentKind, support: NfeEmitterSupport = {}): OpenNotasV2DocumentInput {
  const doc = readDz23Document(raw, model);
  const calculo = { id: doc.calculoId!, ...(doc.motorCalculo ? { motor: doc.motorCalculo } : {}) };
  switch (doc.modelo) {
    case 'nfe':
    case 'nfce': {
      const view = nfeViewOf(doc, doc.modelo, support);
      const { emitente, documento } = renderNfeForOpenNotas(view);
      return { calculo, dhEmi: view.dhEmi, emitente, documento };
    }
    case 'nfse':
    case 'nfse_nacional': {
      const view = nfseViewOf(doc, doc.modelo);
      const { emitente, documento, conferencia_dz23 } = renderNfseForOpenNotas(view);
      return { calculo, dhEmi: view.dhEmi, emitente, documento, conferencia_dz23 };
    }
    default:
      return invalidDocument('modelo', 'Modelo sem tradutor do documento do DZ23 (só NF-e, NFC-e e NFS-e saem do compositor da C5).');
  }
}
