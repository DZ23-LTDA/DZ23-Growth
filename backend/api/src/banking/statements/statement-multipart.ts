import { StatementError } from './statement-import.service.js';

/**
 * F3-D1: leitor mínimo de multipart/form-data (RFC 7578) para o envio do extrato, sem dependência
 * nova (mesmo desenho do leitor da importação de planilhas da F2-E1, com os campos do extrato). O
 * corpo já chega inteiro e com teto (bodyLimit da rota); aqui há tetos de partes, de cabeçalho e de
 * campo de texto. Um arquivo só (`file`); os campos de texto aceitos são `format` e `csvMapping`.
 */
export interface StatementMultipartFile {
  fileName: string;
  contentType: string | null;
  content: Buffer;
}

export interface StatementMultipartBody {
  fields: { format?: string; csvMapping?: string };
  file: StatementMultipartFile | null;
}

const FIELD_NAMES: ReadonlySet<string> = new Set(['format', 'csvMapping']);
const MAX_PARTS = 5;
const MAX_HEADER_BYTES = 4096;
const MAX_FIELD_BYTES = 4096;
const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');

const malformed = (message?: string) => new StatementError('STATEMENT_MULTIPART_REQUIRED', message);

function boundaryOf(contentType: string | undefined): string {
  const match = contentType ? /boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/iu.exec(contentType) : null;
  const boundary = match?.[1] ?? match?.[2];
  if (!contentType || !/^multipart\/form-data/iu.test(contentType) || !boundary) throw malformed();
  return boundary;
}

function dispositionParam(header: string, name: string): string | null {
  const match = new RegExp(`;\\s*${name}\\*?="([^"]*)"|;\\s*${name}=([^;\\s]+)`, 'iu').exec(header);
  if (!match) return null;
  return match[1] ?? match[2] ?? null;
}

export function parseStatementMultipart(body: unknown, contentType: string | undefined): StatementMultipartBody {
  if (!Buffer.isBuffer(body)) throw malformed();
  const delimiter = Buffer.from(`--${boundaryOf(contentType)}`);
  const fields: { format?: string; csvMapping?: string } = {};
  let file: StatementMultipartFile | null = null;
  let at = body.indexOf(delimiter);
  if (at < 0) throw malformed();
  let parts = 0;
  for (;;) {
    at += delimiter.length;
    if (body.subarray(at, at + 2).toString('latin1') === '--') break;
    if (!body.subarray(at, at + 2).equals(CRLF)) throw malformed();
    at += 2;
    parts += 1;
    if (parts > MAX_PARTS) throw malformed();
    const headerEnd = body.indexOf(HEADER_END, at);
    if (headerEnd < 0 || headerEnd - at > MAX_HEADER_BYTES) throw malformed();
    const headers = body.subarray(at, headerEnd).toString('utf8').split('\r\n');
    const next = body.indexOf(Buffer.concat([CRLF, delimiter]), headerEnd + 4);
    if (next < 0) throw malformed();
    const content = body.subarray(headerEnd + 4, next);
    const disposition = headers.find((line) => /^content-disposition:/iu.test(line)) ?? '';
    const partType = headers.find((line) => /^content-type:/iu.test(line))?.replace(/^content-type:\s*/iu, '').trim().toLowerCase() ?? null;
    const name = dispositionParam(disposition, 'name');
    const fileName = dispositionParam(disposition, 'filename');
    if (name !== null) {
      if (fileName !== null) {
        if (file !== null || name !== 'file') throw malformed('Envie um arquivo só, no campo file.');
        file = { fileName, contentType: partType, content: Buffer.from(content) };
      } else {
        if (content.length > MAX_FIELD_BYTES) throw malformed();
        // Só os campos conhecidos viram propriedade (CodeQL js/remote-property-injection).
        if (!FIELD_NAMES.has(name)) throw malformed('Campo de formulário não reconhecido. Envie só file, format e csvMapping.');
        const value = content.toString('utf8').trim();
        if (name === 'format') fields.format = value;
        else fields.csvMapping = value;
      }
    }
    at = next + 2;
  }
  return { fields, file };
}
