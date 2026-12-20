import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F5-J1 (extra, na linha da FIX-R1 F-07): `GET /api/sales/reports/summary.csv` (F2) devolve um arquivo `text/csv` e o OpenAPI guardado
 * dizia JSON. O 200 passa a ser `text/csv` (texto), sem corpo JSON; o resto da rota (parâmetros, 400/401/403/422) não muda.
 */
const CSV = '/api/sales/reports/summary.csv';
const JSON_SUMMARY = '/api/sales/reports/summary';

type Operation = { responses: Record<string, { content?: Record<string, { schema: { type?: string } }> }> };
const openapi = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as {
  paths: Record<string, { get: Operation }>;
};

describe('F5-J1: OpenAPI do relatório de vendas em CSV', () => {
  it('o 200 do summary.csv é text/csv (texto), não JSON', () => {
    const ok = openapi.paths[CSV]!.get.responses['200']!;
    expect(Object.keys(ok.content ?? {})).toEqual(['text/csv']);
    expect(ok.content!['text/csv']!.schema.type).toBe('string');
  });

  it('o resumo em JSON continua JSON e os erros do CSV continuam documentados', () => {
    expect(Object.keys(openapi.paths[JSON_SUMMARY]!.get.responses['200']!.content ?? {})).toEqual(['application/json']);
    expect(Object.keys(openapi.paths[CSV]!.get.responses)).toEqual(expect.arrayContaining(['200', '400', '401', '403', '422']));
  });
});
