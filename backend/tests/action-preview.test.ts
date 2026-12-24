import { describe, expect, it } from 'vitest';

import { actionPreviewHash } from '../api/src/agent-executions/action-preview.js';

import type { ActionPreview } from '../api/src/agent-executions/action-preview.js';

/* F7-C5: o resumo da prévia. O que a pessoa viu e o que executa são a mesma coisa, ou a aprovação não vale. Dados SINTETICOS. */
const operation = { id: 'op-1', toolName: 'quotes.create', payloadHash: 'a'.repeat(64) };
const preview: ActionPreview = { resumo: 'Criar um orçamento', valorCents: 9980, destinatario: 'Cliente SINTETICO', efeitos: ['um', 'dois'], reversivel: true, registros: [{ tipo: 'cliente', id: 'c1', nome: 'Cliente SINTETICO' }] };

describe('F7-C5: resumo da prévia', () => {
  it('a mesma prévia dá o mesmo resumo, em qualquer ordem de chaves', () => {
    const shuffled = Object.fromEntries(Object.entries(preview).reverse()) as ActionPreview;
    expect(actionPreviewHash(operation, shuffled)).toBe(actionPreviewHash(operation, preview));
    expect(actionPreviewHash(operation, preview)).toMatch(/^[0-9a-f]{64}$/u);
  });

  it.each<[string, Partial<ActionPreview>]>([
    ['um centavo', { valorCents: 9981 }], ['sem valor', { valorCents: null }], ['destinatário', { destinatario: 'Outro SINTETICO' }], ['efeito', { efeitos: ['um'] }], ['ordem dos efeitos', { efeitos: ['dois', 'um'] }],
    ['registro', { registros: [{ tipo: 'cliente', id: 'c2', nome: 'Cliente SINTETICO' }] }], ['dá para desfazer', { reversivel: false }], ['resumo', { resumo: 'Outro' }],
  ])('mudou %s: outro resumo', (_name, change) => {
    expect(actionPreviewHash(operation, { ...preview, ...change })).not.toBe(actionPreviewHash(operation, preview));
  });

  it('a prévia de um pedido não serve para outro pedido, outra ferramenta nem outro conteúdo', () => {
    for (const change of [{ id: 'op-2' }, { toolName: 'charges.create' }, { payloadHash: 'b'.repeat(64) }]) {
      expect(actionPreviewHash({ ...operation, ...change }, preview)).not.toBe(actionPreviewHash(operation, preview));
    }
  });

  it('valor que não é centavo inteiro não vira prévia', () => {
    for (const valorCents of [10.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) expect(() => actionPreviewHash(operation, { ...preview, valorCents })).toThrow('ACTION_PREVIEW_AMOUNT_INVALID');
  });
});
