import { describe, expect, it } from 'vitest';

import { assertEditable, assertTransition, canTransition, isEditable } from '../api/src/sales/index.js';
import { SALES_STATUSES, SALES_TRANSITIONS } from '../shared/src/sales.js';

import type { SalesDocumentKind, SalesDocumentStatus } from '../shared/src/sales.js';

/*
 * F2-C2: máquina de estados do documento de venda. A mesma tabela está no banco
 * (dz23_private.sales_transition_allowed); o teste estático da migração confere a igualdade.
 */
function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return (error as { code?: string }).code ?? 'SEM_CODE';
  }
  return 'NO_ERROR';
}

const allowed: Array<[SalesDocumentKind, SalesDocumentStatus, SalesDocumentStatus]> = [
  ['orcamento', 'rascunho', 'enviado'],
  ['orcamento', 'rascunho', 'aprovado'],
  ['orcamento', 'enviado', 'aprovado'],
  ['orcamento', 'enviado', 'recusado'],
  ['orcamento', 'aprovado', 'convertido'],
  ['orcamento', 'enviado', 'convertido'],
  ['orcamento', 'aprovado', 'expirado'],
  ['orcamento', 'recusado', 'rascunho'],
  ['orcamento', 'expirado', 'rascunho'],
  ['pedido', 'aberto', 'faturado'],
  ['pedido', 'aberto', 'cancelado'],
  ['venda', 'confirmada', 'cancelada'],
];

const forbidden: Array<[SalesDocumentKind, string, string]> = [
  ['orcamento', 'convertido', 'aprovado'],
  ['orcamento', 'convertido', 'rascunho'],
  ['orcamento', 'recusado', 'convertido'],
  ['orcamento', 'expirado', 'aprovado'],
  ['orcamento', 'rascunho', 'rascunho'],
  ['orcamento', 'rascunho', 'cancelada'],
  ['pedido', 'faturado', 'aberto'],
  ['pedido', 'cancelado', 'aberto'],
  ['pedido', 'faturado', 'cancelado'],
  ['venda', 'cancelada', 'confirmada'],
  ['venda', 'confirmada', 'confirmada'],
  ['venda', 'confirmada', 'faturado'],
  ['pedido', 'aberto', 'inexistente'],
];

describe('transições de estado', () => {
  it.each(allowed)('%s: %s → %s permitido', (kind, from, to) => {
    expect(canTransition(kind, from, to)).toBe(true);
    expect(() => assertTransition(kind, from, to)).not.toThrow();
  });

  it.each(forbidden)('%s: %s → %s proibido (SALES_TRANSITION_INVALID)', (kind, from, to) => {
    expect(canTransition(kind, from, to)).toBe(false);
    expect(codeOf(() => assertTransition(kind, from, to))).toBe('SALES_TRANSITION_INVALID');
  });

  it('toda transição liga dois estados do mesmo tipo; venda cancelada, pedido faturado e orçamento convertido são finais', () => {
    for (const kind of Object.keys(SALES_TRANSITIONS) as SalesDocumentKind[]) {
      for (const [from, to] of SALES_TRANSITIONS[kind]) {
        expect((SALES_STATUSES[kind] as readonly string[]).includes(from), `${kind}:${from}`).toBe(true);
        expect((SALES_STATUSES[kind] as readonly string[]).includes(to), `${kind}:${to}`).toBe(true);
      }
    }
    for (const [kind, final] of [['venda', 'cancelada'], ['pedido', 'faturado'], ['pedido', 'cancelado'], ['orcamento', 'convertido']] as const) {
      for (const to of SALES_STATUSES[kind]) expect(canTransition(kind, final, to), `${kind}:${final}→${to}`).toBe(false);
    }
  });
});

describe('edição', () => {
  it('orçamento rascunho/enviado/aprovado e pedido aberto são editáveis; o resto não', () => {
    expect(['rascunho', 'enviado', 'aprovado', 'recusado', 'expirado', 'convertido'].map((status) => isEditable('orcamento', status)))
      .toEqual([true, true, true, false, false, false]);
    expect(['aberto', 'faturado', 'cancelado'].map((status) => isEditable('pedido', status))).toEqual([true, false, false]);
    expect(['confirmada', 'cancelada'].map((status) => isEditable('venda', status))).toEqual([false, false]);
    expect(() => assertEditable({ kind: 'orcamento', status: 'aprovado' }, ['items', 'discount'])).not.toThrow();
    expect(codeOf(() => assertEditable({ kind: 'orcamento', status: 'convertido' }, ['notes']))).toBe('SALE_LOCKED');
    expect(codeOf(() => assertEditable({ kind: 'pedido', status: 'faturado' }, ['items']))).toBe('SALE_LOCKED');
  });

  it('venda confirmada só muda observações e observações internas (SALE_LOCKED no resto; F2-FIX16: vendedor também)', () => {
    const sale = { kind: 'venda', status: 'confirmada' } as const;
    expect(() => assertEditable(sale, ['notes', 'internalNotes'])).not.toThrow();
    expect(codeOf(() => assertEditable(sale, ['notes', 'salespersonId']))).toBe('SALE_LOCKED');
    expect(codeOf(() => assertEditable(sale, ['notes', 'items']))).toBe('SALE_LOCKED');
    expect(codeOf(() => assertEditable(sale, ['partyId']))).toBe('SALE_LOCKED');
    expect(codeOf(() => assertEditable(sale))).toBe('SALE_LOCKED');
    expect(codeOf(() => assertEditable({ kind: 'venda', status: 'cancelada' }, ['notes']))).toBe('SALE_LOCKED');
  });
});
