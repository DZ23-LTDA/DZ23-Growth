import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * JUNÇÃO O17, sem banco. Dados SINTÉTICOS. Confere o artefato guardado do OpenAPI (o `openapi:validate` garante que ele é o
 * mesmo que o servidor gera):
 *   - FIX-O17B (T-O16-03): o item de `attention.items` do Início (`GET /api/dashboard/summary`) declara `dueDate`, o prazo de
 *     data pura como dia (AAAA-MM-DD), opcional e anulável, fora de `required`. Sem ele no esquema de resposta o servidor
 *     descartaria o campo e a tela voltaria a mostrar o dia anterior às 21h.
 *   - `dueAt` continua declarado e obrigatório (cliente antigo não quebra).
 * Contra o artefato anterior à junção (sem `dueDate`), o primeiro teste falha (evidencias/F05/JUNCAO-O17/logs/RED-01-*).
 */
type Schema = { type?: string | string[]; nullable?: boolean; required?: string[]; properties?: Record<string, Schema>; items?: Schema; pattern?: string; format?: string; additionalProperties?: boolean };
type Operation = { responses?: Record<string, { content?: Record<string, { schema?: Schema }> }> };
const stored = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, Operation>> };

function attentionItemSchema(): Schema {
  const response = stored.paths['/api/dashboard/summary']?.get?.responses?.['200']?.content?.['application/json']?.schema;
  const item = response?.properties?.data?.properties?.attention?.properties?.items?.items;
  if (!item) throw new Error('esquema de attention.items ausente em GET /api/dashboard/summary');
  return item;
}

describe('JUNÇÃO O17 — OpenAPI', () => {
  it('FIX-O17B (T-O16-03): o item de atenção do Início declara dueDate (dia puro AAAA-MM-DD, anulável e opcional)', () => {
    const item = attentionItemSchema();
    // O gerador escreve OpenAPI 3.0: `['string', 'null']` do esquema do servidor vira `type: 'string'` + `nullable: true`.
    expect(item.properties?.dueDate).toEqual({ type: 'string', nullable: true, pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
    expect(item.required).not.toContain('dueDate');
    expect(item.additionalProperties).toBe(false);
  });

  it('FIX-O17B: dueAt continua declarado (instante, anulável) e obrigatório', () => {
    const item = attentionItemSchema();
    expect(item.properties?.dueAt).toEqual({ type: 'string', nullable: true, format: 'date-time' });
    expect(item.required).toContain('dueAt');
  });
});
