import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { attentionSchema } from '../api/src/plugins/public-dashboard.js';

/*
 * JUNÇÃO O17, sem banco. Dados SINTÉTICOS. Confere o artefato guardado do OpenAPI (o `openapi:validate` garante que ele é o
 * mesmo que o servidor gera):
 *   - FIX-O17B (T-O16-03): o item de `attention.items` do Início (`GET /api/dashboard/summary`) declara `dueDate`, o prazo de
 *     data pura como dia (AAAA-MM-DD), opcional e anulável, fora de `required`. Sem ele no esquema de resposta o servidor
 *     descartaria o campo e a tela voltaria a mostrar o dia anterior às 21h.
 *   - `dueAt` continua declarado e obrigatório (cliente antigo não quebra).
 * Contra o artefato anterior à junção (sem `dueDate`), o primeiro teste falha (evidencias/F05/JUNCAO-O17/logs/RED-01-*).
 */
type Schema = { type?: string | string[]; description?: string; nullable?: boolean; required?: string[]; properties?: Record<string, Schema>; items?: Schema; pattern?: string; format?: string; additionalProperties?: boolean };
type Operation = { responses?: Record<string, { content?: Record<string, { schema?: Schema }> }> };
const stored = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, Operation>> };

function attentionItemSchema(): Schema {
  const response = stored.paths['/api/dashboard/summary']?.get?.responses?.['200']?.content?.['application/json']?.schema;
  const item = response?.properties?.data?.properties?.attention?.properties?.items?.items;
  if (!item) throw new Error('esquema de attention.items ausente em GET /api/dashboard/summary');
  return item;
}

/*
 * FIX-O18C (T-O17-09): o esquema do plugin (a fonte do JSON regenerado) explica o prazo de data pura. O JSON guardado é arquivo
 * de junção e é regenerado pelo coordenador (`openapi:generate`); aqui se confere só o esquema do servidor.
 */
describe('FIX-O18C — descrição de dueAt e dueDate no esquema do plugin do Início', () => {
  it('dueAt e dueDate dizem que o dia vem de dueDate e que dueAt é o início do dia no fuso da empresa', () => {
    const properties = attentionSchema.properties as Record<string, { description?: string; type?: unknown; format?: string; pattern?: string }>;
    for (const key of ['dueAt', 'dueDate']) {
      expect(properties[key]?.description, key).toContain('dueDate');
      expect(properties[key]?.description, key).toContain('início do dia');
    }
    expect(properties.dueAt?.description).toContain('fuso da empresa');
    // Só descrição: tipo, formato, `required` e `additionalProperties` não mudam.
    expect(properties.dueAt).toMatchObject({ type: ['string', 'null'], format: 'date-time' });
    expect(properties.dueDate).toMatchObject({ type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
    expect(attentionSchema.required).toContain('dueAt');
    expect(attentionSchema.required).not.toContain('dueDate');
    expect(attentionSchema.additionalProperties).toBe(false);
  });
});

describe('JUNÇÃO O17 — OpenAPI', () => {
  it('FIX-O17B (T-O16-03): o item de atenção do Início declara dueDate (dia puro AAAA-MM-DD, anulável e opcional)', () => {
    const item = attentionItemSchema();
    // O gerador escreve OpenAPI 3.0: `['string', 'null']` do esquema do servidor vira `type: 'string'` + `nullable: true`.
    // JUNÇÃO O18 (T-O17-09, TRIAGEM-O17): o campo ganhou `description`; o resto do esquema continua exatamente igual.
    const { description, ...dueDate } = item.properties?.dueDate ?? {};
    expect(dueDate).toEqual({ type: 'string', nullable: true, pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
    expect(description).toContain('dueDate');
    expect(description).toContain('início do dia');
    expect(item.required).not.toContain('dueDate');
    expect(item.additionalProperties).toBe(false);
  });

  it('FIX-O17B: dueAt continua declarado (instante, anulável) e obrigatório', () => {
    const item = attentionItemSchema();
    // JUNÇÃO O18 (T-O17-09): idem, só a `description` é nova no JSON regenerado.
    const { description, ...dueAt } = item.properties?.dueAt ?? {};
    expect(dueAt).toEqual({ type: 'string', nullable: true, format: 'date-time' });
    expect(description).toContain('dueDate');
    expect(description).toContain('fuso da empresa');
    expect(item.required).toContain('dueAt');
  });
});
