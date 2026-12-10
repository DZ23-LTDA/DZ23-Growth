import { parentPort, workerData } from 'node:worker_threads';

import { getDocumentProxy } from 'unpdf';

/**
 * F3-FIX10 (auditoria lote 13): a leitura do PDF (pdf.js, via `unpdf`) roda AQUI, num worker_thread, nunca no event loop
 * da API. Quem chama (pdf-statement.ts) mata o worker no prazo duro e limita a memória dele (`resourceLimits`).
 *
 * Este arquivo é autocontido de propósito (só `unpdf` e `node:worker_threads`): roda tanto compilado (dist/*.js) quanto
 * direto do .ts nos testes (Node remove os tipos), sem depender de outros módulos do projeto.
 *
 * Resposta para o pai: `{ ok: true, pageCount, pages: [[str, x, y, width], ...][] }` ou `{ ok: false, code }`.
 * Nenhum texto do extrato vai para log: verbosidade 0 e nenhuma escrita no console.
 */
export const PDF_DOCUMENT_OPTIONS = Object.freeze({
  verbosity: 0,
  /** Nada do PDF vira código: sem `eval`/`new Function` no pdf.js (explícito, mesmo o pacote não tendo eval). */
  isEvalSupported: false,
  enableXfa: false,
  isImageDecoderSupported: false,
  disableFontFace: true,
  useSystemFonts: false,
  stopAtErrors: true,
  disableAutoFetch: true,
  disableStream: true,
});

export interface PdfWorkerInput {
  dz23PdfWorker: true;
  content: Uint8Array;
  maxPages: number;
  maxTextItems: number;
}

export type PdfWorkerPiece = [str: string, x: number, y: number, width: number];

export type PdfWorkerOutput =
  | { ok: true; pageCount: number; pages: PdfWorkerPiece[][] }
  | { ok: false; code: 'STATEMENT_PDF_ENCRYPTED' | 'STATEMENT_PDF_INVALID' | 'STATEMENT_PDF_TOO_MANY_PAGES' | 'STATEMENT_TOO_MANY_LINES' };

type TextItem = { str?: unknown; transform?: unknown; width?: unknown };

class WorkerFailure extends Error {
  readonly code: Extract<PdfWorkerOutput, { ok: false }>['code'];

  constructor(code: Extract<PdfWorkerOutput, { ok: false }>['code']) {
    super(code);
    this.code = code;
  }
}

function openFailure(error: unknown): WorkerFailure {
  if (error instanceof WorkerFailure) return error;
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  return new WorkerFailure(name === 'PasswordException' ? 'STATEMENT_PDF_ENCRYPTED' : 'STATEMENT_PDF_INVALID');
}

export async function readPdfPieces(input: PdfWorkerInput): Promise<PdfWorkerOutput> {
  let document: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    document = await getDocumentProxy(input.content, { ...PDF_DOCUMENT_OPTIONS });
  } catch (error) {
    return { ok: false, code: openFailure(error).code };
  }
  try {
    if (document.numPages > input.maxPages) throw new WorkerFailure('STATEMENT_PDF_TOO_MANY_PAGES');
    const pages: PdfWorkerPiece[][] = [];
    let items = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      let pageItems: TextItem[];
      try {
        const page = await document.getPage(pageNumber);
        const text = await page.getTextContent();
        pageItems = text.items as TextItem[];
        page.cleanup();
      } catch (error) {
        throw openFailure(error);
      }
      items += pageItems.length;
      if (items > input.maxTextItems) throw new WorkerFailure('STATEMENT_TOO_MANY_LINES');
      pages.push(pageItems.flatMap((item): PdfWorkerPiece[] => {
        const transform = Array.isArray(item.transform) ? item.transform as unknown[] : [];
        const str = typeof item.str === 'string' ? item.str : '';
        return [[str, Number(transform[4]), Number(transform[5]), Number(item.width)]];
      }));
    }
    return { ok: true, pageCount: document.numPages, pages };
  } catch (error) {
    return { ok: false, code: openFailure(error).code };
  } finally {
    await document.loadingTask.destroy().catch(() => undefined);
  }
}

const input = workerData as Partial<PdfWorkerInput> | null | undefined;
if (parentPort && input?.dz23PdfWorker === true) {
  const port = parentPort;
  void readPdfPieces(input as PdfWorkerInput).then((output) => port.postMessage(output));
}
