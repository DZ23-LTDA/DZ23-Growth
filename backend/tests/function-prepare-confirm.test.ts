import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { ACTION_CARDS } from '../api/src/function-catalog/entries/index.js';
import { actionCall, dispatchProblem } from '../api/src/function-catalog/dispatcher.js';
import { KEYED_ROUTES } from '../api/src/function-catalog/keyed-routes.js';
import { changesBetween, emptyOutput, messageIn, viewOf } from '../api/src/function-catalog/outcome.service.js';
import { APROVAR, BAIXAR, CADASTRAR, COM_CHAVE, CONVERTER, PAGAR, PERFIL } from './helpers/f7-fichas-acao.js';

import type { ConnectionOperation, OperationPreview } from '../api/src/function-catalog/connection-operation.repository.js';

/** F7-K4: o que não precisa de banco. Preparar, confirmar e executar de verdade está em `f7-confirmacao-conexao.integration.test.ts` e `f7-confirmacao-nota`. */
const ID = '11111111-1111-4111-8111-111111111111';
const preview: OperationPreview = { summary: 'Vender.', amountCents: 5_000, effects: ['Entra em Vendas.'], reversible: true, undoNote: null, recipients: [] };
const operation = (over: Partial<ConnectionOperation>): ConnectionOperation => ({
  id: ID, tenantId: 't', companyId: 'e', connectionId: ID, functionKey: 'vendas.prova', requestedBy: 'ana', requestId: 'r', status: 'pending_approval', input: {}, preview, previewHash: 'a'.repeat(64),
  output: null, needsScreen: false, touchReason: null, approvedBy: null, expiresAt: new Date('2026-12-24T12:10:00Z'), expired: false, abandoned: false, ...over,
} as ConnectionOperation);
const view = (over: Partial<ConnectionOperation>) => viewOf(operation(over), { title: 'Vender' }, { base: 'https://app.exemplo.test/', touchMessage: 'O valor passou do limite.' });

describe('F7-K4: em que pé está o pedido', () => {
  it('cada situação diz a verdade; o link só aparece quando falta o toque', () => {
    const cases: [Partial<ConnectionOperation>, string][] = [
      [{}, 'aguardando'], [{ needsScreen: true }, 'precisa_toque'], [{ expired: true }, 'expirado'], [{ needsScreen: true, expired: true }, 'expirado'], [{ status: 'running' }, 'em_andamento'],
      [{ status: 'running', abandoned: true }, 'incerto'], [{ status: 'uncertain' }, 'incerto'], [{ status: 'completed' }, 'concluida'], [{ status: 'failed' }, 'falhou'], [{ status: 'expired' }, 'expirado'], [{ status: 'cancelled' }, 'cancelado'],
    ];
    for (const [over, situacao] of cases) {
      const found = view(over);
      expect(found.situacao, JSON.stringify(over)).toBe(situacao);
      expect(found.link, JSON.stringify(over)).toBe(situacao === 'precisa_toque' ? `https://app.exemplo.test/confirmar/${ID}` : undefined);
    }
    expect(view({ needsScreen: true }).mensagem).toContain('O valor passou do limite.');
    expect(view({ status: 'uncertain' }).mensagem).toContain('repetir pode fazer duas vezes');
  });

  it('o resultado só sai quando existe', () => {
    const output = emptyOutput(null, { status: 200, data: { id: ID }, foreignText: true });
    expect(view({ status: 'completed', output }).resultado).toEqual({ status: 200, dados: { id: ID }, textoDeFora: true });
    expect(view({ output }).resultado).toBeUndefined();
  });

  it('conta o que mudou em frases', () => {
    expect(changesBetween(preview, { ...preview, amountCents: 6_050, recipients: ['"Ana" (email)'] })).toEqual(['O valor era R$ 50,00 e agora é R$ 60,50.', 'O destinatário mudou.']);
    expect(changesBetween({ ...preview, amountCents: null }, preview)).toEqual(['O valor era sem valor e agora é R$ 50,00.']);
    expect(changesBetween(preview, preview)).toEqual(['O registro foi alterado depois da prévia.']);
    expect([messageIn({ error: { message: 'Sem estoque.' } }), messageIn({ message: 'x' }), messageIn(null), messageIn({ error: {} })]).toEqual(['Sem estoque.', 'x', null, null]);
  });
});

describe('F7-K4: nada abre nesta tarefa', () => {
  it('o catálogo não tem ação e só uma rota provou a chave de repetição', () => {
    expect(ACTION_CARDS).toEqual([]);
    expect(KEYED_ROUTES).toEqual({ 'POST /api/parties': 'idempotencyKey' });
  });

  it('dinheiro para fora, acesso e aprovação não são despachados, com qualquer chave', () => {
    for (const card of [PAGAR, APROVAR, PERFIL]) {
      const forged = { ...card, retry: { kind: 'chave', field: 'idempotencyKey' } as const };
      expect(dispatchProblem(forged, ROUTE_ACCESS_INVENTORY, { [card.route]: 'idempotencyKey' }), card.key).toBe('só termina com a pessoa na tela.');
    }
    // Uma ficha que esquecesse de dizer que é aprovação ou acesso também não passa: quem recusa é a rota.
    for (const { exception: _exception, ...card } of [APROVAR, PERFIL]) expect(dispatchProblem({ ...card, risk: 'alto', retry: { kind: 'chave', field: 'idempotencyKey' } }, ROUTE_ACCESS_INVENTORY, { [card.route]: 'idempotencyKey' }), card.key).not.toBeNull();
    for (const card of [CONVERTER, BAIXAR, CADASTRAR]) expect(dispatchProblem(card, ROUTE_ACCESS_INVENTORY, COM_CHAVE), card.key).toBeNull();
  });

  it('o preparo monta o mesmo pedido do despacho: chave do servidor, lista e campo desconhecido recusados', () => {
    const call = actionCall(CONVERTER, { params: { id: ID }, body: { to: 'venda', idempotencyKey: 'da-IA' } }, 'numero-do-servidor');
    expect(JSON.parse(call.payload!)).toEqual({ to: 'venda', idempotencyKey: 'numero-do-servidor' });
    expect(() => actionCall(BAIXAR, { params: { id: ID }, body: { extra: 1 } }, ID)).toThrow();
    // F7-FIX-K4: a ficha da prova passou a contar (parcelas dividem UM orçamento); a recusa vale para a ficha que diz 'um'.
    expect(() => actionCall({ ...CONVERTER, countItems: 'um' }, { params: { id: ID }, body: { to: 'venda', installments: [{}, {}] } }, ID)).toThrow('um registro por vez');
    expect(() => actionCall(CONVERTER, { params: { id: '../../users' } }, ID)).toThrow();
  });

  it('só a rota de confirmação da pessoa usa o serviço: canal, Sofia, automação e a API de hoje não chegam nele', () => {
    const root = fileURLToPath(new URL('../api/src/', import.meta.url));
    const users = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts')).filter((file) => /connectionOperations|function-catalog\/(?:confirm|prepare)\.service|\.\/(?:confirm|prepare)\.service/u.test(readFileSync(join(root, file), 'utf8')));
    expect(users.map((file) => relative(root, join(root, file)).replaceAll('\\', '/')).sort()).toEqual(['function-catalog/confirm.service.ts', 'plugins/connection-operations.ts']);
  });
});
