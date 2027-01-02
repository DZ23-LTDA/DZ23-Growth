/**
 * Devolução ou complementar que a trava de 2027 recusou: o pedido vira uma tarefa para o contador, com os itens, as quantidades e o valor.
 * A nota não sai; a mercadoria e o dinheiro que já voltaram são lançados nas telas de Estoque e Financeiro, e a tarefa diz isso.
 */
import { formatBRL } from '../../../../../shared/src/money.js';
import { deterministicUuid } from '../../../../../shared/src/deterministic-id.js';
import { sha256Hex } from '../../issuance/reference.js';
import { canonicalJson } from '../../tax-engine/calculation.repository.js';

import type { FiscalScope } from '../../issuance/fiscal-document.types.js';
import type { HeldReturnTask } from './return.types.js';
import type { ReturnPlan } from './return.service.js';

export const HELD_RETURN_TASK_ID_INFO = 'dz23:fiscal-held-return:v1';

/** O mesmo pedido no mesmo dia é a mesma tarefa. */
export function heldReturnTask(scope: FiscalScope, actorId: string, plan: ReturnPlan, amountCents: number, reason: string): HeldReturnTask {
  const { kind, original, lines, complement } = plan;
  const source = { documentId: original.documentId, receivedId: original.receivedId };
  const id = deterministicUuid(HELD_RETURN_TASK_ID_INFO, [scope.tenantId, scope.companyId, kind, sha256Hex(canonicalJson({ ...source, lines, complement, on: plan.issuedOn }))]);
  const number = Number(original.accessKey.slice(25, 34));
  const what = kind === 'devolucao' ? 'devolução da nota' : 'complemento da nota';
  const names = new Map(original.items.map((item) => [item.itemId, item.description]));
  const wanted = kind === 'devolucao' ? lines.map((line) => `${line.quantity} x ${names.get(line.itemId) ?? 'item da nota'}`).join('; ')
    : `${names.get(complement!.itemId) ?? 'item da nota'}: ${complement!.reason}`;
  const meanwhile = kind === 'devolucao'
    ? ' Se a mercadoria já voltou ou saiu, registre em Estoque. Se o dinheiro já foi devolvido ou recebido, registre em Financeiro. Escreva nesta tarefa o que lançou: '
      + 'quando a nota sair, o DZ23 pergunta sobre o estoque e abate o valor da conta, e o que já foi lançado não pode entrar de novo.'
    : '';
  return { id, data: {
    type: 'devolucao_aguarda_liberacao', title: `Contador: ${what} ${number} espera liberação`,
    description: `${reason} Pedido: ${wanted}. Valor: ${formatBRL(amountCents)}. Decida com o contador se a nota sai por outro sistema autorizado ou espera a liberação.${meanwhile}`,
    status: 'open', priority: 'alta', source: 'fiscal', ownerId: actorId, kind, ...source, accessKey: original.accessKey, lines, complement, amountCents,
  } };
}

export const heldReturnNotice = (kind: ReturnPlan['kind']) => `${kind === 'devolucao' ? 'A devolução ficou guardada' : 'O complemento ficou guardado'} em Tarefas, com os itens e o valor, `
  + `para decidir com o contador.${kind === 'devolucao' ? ' A tarefa explica como registrar agora o estoque e o dinheiro.' : ''}`;
