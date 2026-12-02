import { describe, expect, it } from 'vitest';
import { parseMultipart } from '../api/src/routes/imports/multipart.js';

const CT = 'multipart/form-data; boundary=XYZ';
function body(parts: string[]): Buffer {
  return Buffer.from(parts.map((p) => `--XYZ\r\n${p}\r\n`).join('') + '--XYZ--\r\n');
}

describe('parseMultipart (CodeQL js/remote-property-injection)', () => {
  it('aceita target e source', () => {
    const parsed = parseMultipart(body([
      'Content-Disposition: form-data; name="target"\r\n\r\nclientes',
      'Content-Disposition: form-data; name="source"\r\n\r\ncontaazul',
    ]), CT);
    expect(parsed.fields).toEqual({ target: 'clientes', source: 'contaazul' });
  });
  it('recusa campo desconhecido (nada de __proto__ ou outros nomes virando propriedade)', () => {
    expect(() => parseMultipart(body(['Content-Disposition: form-data; name="__proto__"\r\n\r\nx']), CT)).toThrow();
    expect(() => parseMultipart(body(['Content-Disposition: form-data; name="admin"\r\n\r\nx']), CT)).toThrow();
  });
});
