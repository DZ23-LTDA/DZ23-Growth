import { usesReformCost } from '../../../../shared/src/acquisition-reform.js';
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { MAX_MONEY_CENTS } from '../../../../shared/src/money.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { PDF_STATEMENT_LIMITS, createPdfWorkerPool, readPdfRows } from '../../banking/statements/pdf-statement.js';
import { StatementError } from '../../banking/statements/statement-import.service.js';
import { CTE_XML_ROOTS, NFE_XML_ROOTS, NFSE_XML_ROOTS, inspectFiscalXml, tryParseFiscalXmlTree } from '../../fiscal/archive/xml-inspector.js';
import { readPayableInstallments } from '../../fiscal/received/payable-suggestion.service.js';
import { readNoteAmountDue } from '../../fiscal/received/reform-xml.js';
import { sniffAttachmentMime } from '../../finance/ledger/titles.service.js';
import { cleanExternalText, detectSuspicion } from '../safety/index.js';
import { ExtractionError } from './extraction-errors.js';
import { emptyField, fieldFrom, FIELD_NAMES, readFieldsFromText, sourceText } from './field-validators.js';

import type { PdfExtractOptions, PdfTextRow } from '../../banking/statements/pdf-statement.js';
import type { FiscalXmlTree } from '../../fiscal/archive/xml-inspector.js';
import type { SuspicionSignal } from '../safety/index.js';
import type { ExtractionErrorCode } from './extraction-errors.js';
import type { ExtractionField, FieldName } from './field-validators.js';

/**
 * F7-C4 (REQ-F7-015): leitura DENTRO do servidor, sem provedor. XML da nota pelo leitor fiscal do projeto (sem DOCTYPE nem entidade)
 * e PDF com texto pelo mesmo processo separado do extrato (prazo duro, teto de memória, nada do PDF é executado).
 * PDF escaneado não vai para lugar nenhum: a pessoa digita os dados.
 */
export type MediaType = 'application/pdf' | 'application/xml' | 'image/png' | 'image/jpeg' | 'audio/ogg' | 'audio/mpeg' | 'audio/mp4';
export type LocalMediaType = Extract<MediaType, 'application/pdf' | 'application/xml'>;
export type ReadInstallment = { dueDate: string; amountCents: number };
export type ReadMessage = 'digite_os_dados';
export type LocalReading = {
  reader: 'xml_nota' | 'pdf_texto';
  fields: ExtractionField[];
  /** Duplicatas da nota, na ordem. Vazio = a nota não traz (ou não deu para ler). */
  installments: ReadInstallment[];
  /** Só códigos, para a trilha: nada é barrado por eles. */
  suspicion: SuspicionSignal[];
  message: ReadMessage | null;
};

const MB = 1024 * 1024;
export const EXTRACTION_FILE_LIMITS: Readonly<Record<MediaType, number>> = Object.freeze({
  'application/pdf': PDF_STATEMENT_LIMITS.maxFileBytes, 'application/xml': MB,
  'image/png': 10 * MB, 'image/jpeg': 10 * MB, 'audio/ogg': 10 * MB, 'audio/mpeg': 10 * MB, 'audio/mp4': 10 * MB,
});
export const EXTRACTION_MAX_FILE_BYTES = Math.max(...Object.values(EXTRACTION_FILE_LIMITS));

/** O que o navegador pode declarar para cada tipo. `application/octet-stream` e vazio não dizem nada: valem os bytes. */
const DECLARED: Readonly<Record<string, MediaType>> = {
  'application/pdf': 'application/pdf', 'application/xml': 'application/xml', 'text/xml': 'application/xml', 'image/png': 'image/png',
  'image/jpeg': 'image/jpeg', 'image/jpg': 'image/jpeg', 'audio/ogg': 'audio/ogg', 'audio/opus': 'audio/ogg', 'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg', 'audio/mp4': 'audio/mp4', 'audio/m4a': 'audio/mp4', 'audio/x-m4a': 'audio/mp4',
};

function sniff(content: Buffer): MediaType | null {
  const image = sniffAttachmentMime(content);
  if (image) return image;
  const head = content.subarray(0, 12).toString('latin1');
  if (head.startsWith('OggS')) return 'audio/ogg';
  if (head.startsWith('ID3') || (content[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(content[1] ?? 0))) return 'audio/mpeg';
  if (head.slice(4, 8) === 'ftyp') return 'audio/mp4';
  // XML: com a declaração, ou direto na raiz de uma nota. HTML e SVG não entram.
  const text = content.subarray(0, 300).toString('utf8').replace(/^\uFEFF/u, '').trimStart();
  return /^<\?xml\s/u.test(text) || /^<(?:\w+:)?(?:nfeProc|NFe|cteProc|CTe|NFSe|CompNfse|Nfse)[\s>]/u.test(text) ? 'application/xml' : null;
}

/** O tipo pelos bytes, conferido com o declarado e com o limite dele. Recusa antes de qualquer leitura. */
export function detectMediaType(content: Buffer, declared: string | null): MediaType {
  if (content.length === 0) throw new ExtractionError('SOFIA_FILE_EMPTY');
  if (content.length > EXTRACTION_MAX_FILE_BYTES) throw new ExtractionError('SOFIA_FILE_TOO_LARGE');
  const found = sniff(content);
  if (!found) throw new ExtractionError('SOFIA_FILE_TYPE_NOT_SUPPORTED');
  const stated = declared?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (stated !== '' && stated !== 'application/octet-stream' && DECLARED[stated] !== found) throw new ExtractionError('SOFIA_FILE_TYPE_MISMATCH');
  if (content.length > EXTRACTION_FILE_LIMITS[found]) throw new ExtractionError('SOFIA_FILE_TOO_LARGE');
  return found;
}

export type LocalReadOptions = { today: string; pdf?: PdfExtractOptions };

export async function readLocally(content: Buffer, type: LocalMediaType, options: LocalReadOptions): Promise<LocalReading> {
  return type === 'application/xml' ? readInvoiceXml(content) : readTextPdf(content, options);
}

/* --------------------------------------------------------------- PDF com texto */

/** Vagas próprias: leitura da Sofia não toma a vez do extrato bancário. */
const PDF_POOL = createPdfWorkerPool({ maxConcurrent: PDF_STATEMENT_LIMITS.maxConcurrentWorkers, maxQueued: PDF_STATEMENT_LIMITS.maxQueuedReads });

const PDF_ERRORS: Readonly<Record<string, ExtractionErrorCode>> = {
  STATEMENT_PDF_ENCRYPTED: 'SOFIA_FILE_ENCRYPTED', STATEMENT_PDF_TIMEOUT: 'SOFIA_FILE_READ_TIMEOUT', STATEMENT_PDF_BUSY: 'SOFIA_READER_BUSY',
  STATEMENT_PDF_TOO_MANY_PAGES: 'SOFIA_FILE_TOO_COMPLEX', STATEMENT_TOO_MANY_LINES: 'SOFIA_FILE_TOO_COMPLEX', STATEMENT_PDF_TOO_HEAVY: 'SOFIA_FILE_TOO_COMPLEX',
};

async function readTextPdf(content: Buffer, options: LocalReadOptions): Promise<LocalReading> {
  let rows: PdfTextRow[];
  try {
    ({ rows } = await readPdfRows(content, { pool: PDF_POOL, ...options.pdf }));
  } catch (error) {
    if (!(error instanceof StatementError)) throw error;
    if (error.code === 'STATEMENT_PDF_NO_TEXT') {
      return { reader: 'pdf_texto', fields: FIELD_NAMES.map((name) => emptyField(name)), installments: [], suspicion: [], message: 'digite_os_dados' };
    }
    throw new ExtractionError(PDF_ERRORS[error.code] ?? 'SOFIA_FILE_UNREADABLE');
  }
  const fields = readFieldsFromText(linesOf(rows), { today: options.today });
  return {
    reader: 'pdf_texto', fields, installments: [], suspicion: detectSuspicion(rows.map((row) => row.cells.map((cell) => cell.text).join(' '))),
    message: fields.every((field) => field.value === null && field.candidates.length === 0) ? 'digite_os_dados' : null,
  };
}

/** Cada linha do PDF e, em tabela, "título da coluna: dado de baixo" quando o dado está debaixo do título. */
function linesOf(rows: readonly PdfTextRow[]): string[] {
  return rows.flatMap((row, index) => {
    const line = row.cells.map((cell) => cell.text).join(' ');
    const below = rows[index + 1];
    if (row.cells.length < 2 || !below || below.page !== row.page) return [line];
    const pairs = row.cells.flatMap((title) => {
      const data = /\d/u.test(title.text) ? undefined : below.cells.find((cell) => cell.x < title.right && cell.right > title.x);
      return data && /^(?:R\$\s*)?[\d.,/-]+$/u.test(data.text) ? [`${title.text}: ${data.text}`] : [];
    });
    return [line, ...pairs];
  });
}

/* ----------------------------------------------------------------- XML da nota */

type NoteFacts = { total: number | null; totalSource: string; issuedOn: string | null; number: string | null; issuer: string | null; emitter: string | null };

const cents = (text: string | null): number | null => {
  const match = text === null ? null : /^(\d{1,13})(?:\.(\d{1,2}))?$/u.exec(text);
  if (!match) return null;
  const value = BigInt(match[1]!) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  return value > 0n && value <= BigInt(MAX_MONEY_CENTS) ? Number(value) : null;
};
const day = (text: string | null): string | null => {
  const date = text?.slice(0, 10) ?? '';
  return isValidIsoDate(date) ? date : null;
};

function nfeFacts(tree: FiscalXmlTree, content: Buffer): NoteFacts {
  const note = tree.descendant(tree.root, 'infNFe');
  const ide = tree.child(note, 'ide');
  const emit = tree.child(note, 'emit');
  const issuedOn = day(tree.childText(ide, 'dhEmi') ?? tree.childText(ide, 'dEmi'));
  // De 2027 em diante o valor devido não é o vNF puro (FIX-CUSTO-2027). Sem data ou sem dar para somar: sem dado.
  const written = cents(tree.childText(tree.child(tree.child(note, 'total'), 'ICMSTot'), 'vNF'));
  const keyMonth = /^NFe\d{2}(\d{2})(\d{2})/u.exec(note?.attributes.Id ?? '');
  const date = issuedOn ?? (keyMonth ? `20${keyMonth[1]}-${keyMonth[2]}-01` : null);
  const due = date === null ? null : readNoteAmountDue(content, date);
  const reform = date !== null && usesReformCost(date);
  const total = date === null ? null : reform ? due?.cents ?? null : written;
  const totalSource = !reform ? 'Total da nota (vNF)' : due?.source === 'vnftot' ? 'Total da nota com impostos por fora (vNFTot)' : 'Total calculado: vNF mais CBS, IBS e Imposto Seletivo';
  return { total: total !== null && total > 0 ? total : null, totalSource, issuedOn, number: tree.childText(ide, 'nNF'), issuer: tree.childText(emit, 'xNome'), emitter: tree.childText(emit, 'CNPJ') };
}

function cteFacts(tree: FiscalXmlTree): NoteFacts {
  const note = tree.descendant(tree.root, 'infCte');
  const ide = tree.child(note, 'ide');
  const emit = tree.child(note, 'emit');
  return { total: cents(tree.childText(tree.child(note, 'vPrest'), 'vTPrest')), totalSource: 'Total do frete (vTPrest)', issuedOn: day(tree.childText(ide, 'dhEmi')),
    number: tree.childText(ide, 'nCT'), issuer: tree.childText(emit, 'xNome'), emitter: tree.childText(emit, 'CNPJ') };
}

/** NFS-e Nacional. Outro leiaute de NFS-e: os campos ficam sem dado e a pessoa digita. */
function nfseFacts(tree: FiscalXmlTree): NoteFacts {
  const note = tree.descendant(tree.root, 'infNFSe');
  const emit = tree.child(note, 'emit');
  return { total: cents(tree.childText(tree.child(note, 'valores'), 'vLiq')), totalSource: 'Valor líquido da nota (vLiq)', issuedOn: day(tree.childText(tree.descendant(note, 'infDPS'), 'dCompet')),
    number: tree.childText(note, 'nNFSe'), issuer: tree.childText(emit, 'xNome'), emitter: tree.childText(emit, 'CNPJ') };
}

function readInvoiceXml(content: Buffer): LocalReading {
  const tree = tryParseFiscalXmlTree(content);
  if (!tree) throw new ExtractionError('SOFIA_FILE_UNREADABLE');
  const root = tree.root.name;
  const facts = NFE_XML_ROOTS.has(root) ? nfeFacts(tree, content) : CTE_XML_ROOTS.has(root) ? cteFacts(tree) : NFSE_XML_ROOTS.has(root) ? nfseFacts(tree) : null;
  if (!facts) throw new ExtractionError('SOFIA_FILE_NOT_AN_INVOICE');
  const inspection = inspectFiscalXml(content);
  if (inspection.environment === '2') throw new ExtractionError('SOFIA_FILE_HOMOLOGATION');

  const installments = readPayableInstallments(content).installments.map(({ dueDate, amountCents }) => ({ dueDate, amountCents }));
  const sum = installments.reduce((total, item) => total + item.amountCents, 0);
  const one = (name: FieldName, value: string | number | null, source: string, proved = false): ExtractionField =>
    fieldFrom(name, value === null ? [] : [{ value, source, proved }]);
  const text = (value: string | null, max: number): string | null => (value === null ? null : cleanExternalText(value).replace(/\s+/gu, ' ').trim().slice(0, max) || null);

  let amount = one('amountCents', facts.total, facts.totalSource, installments.length > 0 && sum === facts.total);
  if (facts.total !== null && installments.length > 0 && sum !== facts.total) {
    amount = { ...emptyField('amountCents', 'soma_das_parcelas_diferente'), confidence: 'baixa',
      candidates: [{ value: facts.total, source: facts.totalSource }, { value: sum, source: 'Soma das parcelas da nota' }] };
  }
  let due = one('dueDate', installments[0]?.dueDate ?? null, 'Parcela da nota (dVenc)');
  if (installments.length > 1) {
    due = { ...emptyField('dueDate', 'varias_parcelas'), confidence: 'media',
      candidates: installments.slice(0, 120).map((item, index) => ({ value: item.dueDate, source: `Parcela ${index + 1}` })) };
  }
  const key = inspection.accessKey;
  const keyProved = key !== null && isValidAccessKey(key) && key.slice(6, 20) === facts.emitter;
  const fields: Record<FieldName, ExtractionField> = {
    amountCents: amount,
    dueDate: due,
    competenceDate: one('competenceDate', facts.issuedOn, 'Data de emissão da nota'),
    documentNumber: one('documentNumber', text(facts.number, 60), 'Número da nota'),
    issuerName: one('issuerName', facts.issuer === null ? null : sourceText(text(facts.issuer, 300) ?? '') || null, 'Emitente da nota'),
    boletoLine: emptyField('boletoLine'),
    accessKey: one('accessKey', key, 'Chave de acesso da nota', keyProved),
  };
  return { reader: 'xml_nota', fields: FIELD_NAMES.map((name) => fields[name]), installments, suspicion: detectSuspicion(tree.nodes.filter((node) => node.text.length > 20).map((node) => node.text)), message: null };
}
