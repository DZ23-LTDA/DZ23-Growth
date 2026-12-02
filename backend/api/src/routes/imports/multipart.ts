import { ImportError } from '../../imports/import.types.js';

/** Campos de texto aceitos no envio da planilha (o resto é recusado antes de virar propriedade). */
const UPLOAD_FIELD_NAMES: ReadonlySet<string> = new Set(['target', 'source']);

/**
 * F2-E1: leitor mínimo de multipart/form-data (RFC 7578) para o envio da planilha, sem dependência
 * nova. O corpo já chega inteiro e com teto (bodyLimit da rota); aqui há tetos de partes, de
 * cabeçalho e de campo de texto. Um arquivo só (`file`); os demais campos são texto curto.
 */
export interface MultipartFile {
  fieldName: string;
  fileName: string;
  content: Buffer;
}

export interface MultipartBody {
  fields: Record<string, string>;
  file: MultipartFile | null;
}

const MAX_PARTS = 10;
const MAX_HEADER_BYTES = 4096;
const MAX_FIELD_BYTES = 1024;
const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');

function boundaryOf(contentType: string | undefined): string {
  const match = contentType ? /boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/iu.exec(contentType) : null;
  const boundary = match?.[1] ?? match?.[2];
  if (!contentType || !/^multipart\/form-data/iu.test(contentType) || !boundary) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
  return boundary;
}

function dispositionParam(header: string, name: string): string | null {
  const match = new RegExp(`;\\s*${name}\\*?="([^"]*)"|;\\s*${name}=([^;\\s]+)`, 'iu').exec(header);
  if (!match) return null;
  return match[1] ?? match[2] ?? null;
}

export function parseMultipart(body: unknown, contentType: string | undefined): MultipartBody {
  if (!Buffer.isBuffer(body)) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
  const delimiter = Buffer.from(`--${boundaryOf(contentType)}`);
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  let file: MultipartFile | null = null;
  let at = body.indexOf(delimiter);
  if (at < 0) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
  let parts = 0;
  for (;;) {
    at += delimiter.length;
    if (body.subarray(at, at + 2).toString('latin1') === '--') break;
    if (!body.subarray(at, at + 2).equals(CRLF)) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
    at += 2;
    parts += 1;
    if (parts > MAX_PARTS) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
    const headerEnd = body.indexOf(HEADER_END, at);
    if (headerEnd < 0 || headerEnd - at > MAX_HEADER_BYTES) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
    const headers = body.subarray(at, headerEnd).toString('utf8');
    const next = body.indexOf(Buffer.concat([CRLF, delimiter]), headerEnd + 4);
    if (next < 0) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
    const content = body.subarray(headerEnd + 4, next);
    const disposition = headers.split('\r\n').find((line) => /^content-disposition:/iu.test(line)) ?? '';
    const name = dispositionParam(disposition, 'name');
    const fileName = dispositionParam(disposition, 'filename');
    if (name !== null) {
      if (fileName !== null) {
        if (file !== null || name !== 'file') throw new ImportError('IMPORT_MULTIPART_REQUIRED', 'Envie um arquivo só, no campo file.');
        file = { fieldName: name, fileName, content: Buffer.from(content) };
      } else {
        if (content.length > MAX_FIELD_BYTES) throw new ImportError('IMPORT_MULTIPART_REQUIRED');
        // CodeQL js/remote-property-injection: só os campos conhecidos do envio viram propriedade.
        if (!UPLOAD_FIELD_NAMES.has(name)) throw new ImportError('IMPORT_MULTIPART_REQUIRED', 'Campo de formulário não reconhecido.');
        fields[name] = content.toString('utf8').trim();
      }
    }
    at = next + 2;
  }
  return { fields, file };
}
