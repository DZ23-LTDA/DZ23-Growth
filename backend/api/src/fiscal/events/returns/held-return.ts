/**
 * Devolução ou complementar que a trava de 2027 recusou.
 *
 * Devolução de nota emitida: fica GUARDADA. O dinheiro entra no financeiro na hora, a mercadoria vai para a fila de conferência do estoque e só a nota
 * fica pendente, com uma tarefa. O lançamento usa o id que a primeira nota desta devolução terá (ele sai da própria origem); quando a nota sai, o
 * financeiro reconhece o lançamento e não abate de novo.
 *
 * Complementar e devolução de compra: só a tarefa, com os itens, as quantidades e o valor.
 */
import { formatBRL } from '../../../../../shared/src/money.js';
import { deterministicUuid } from '../../../../../shared/src/deterministic-id.js';
import { generatesFinancialEffect } from '../../issuance/financial-effects.js';
import { fiscalDocumentId, fiscalReference, sha256Hex } from '../../issuance/reference.js';
import { addDays } from '../../received/manifestation-rules.js';
import { canonicalJson } from '../../tax-engine/calculation.repository.js';

import type { FiscalScope } from '../../issuance/fiscal-document.types.js';
import type { HeldReturnTask, HeldReturnView, ReturnDifferenceTask, ReturnHoldState, ReturnRequestRepository, ReturnRequestRow } from './return.types.js';
import type { ReturnPlan } from './return.service.js';

export const HELD_RETURN_TASK_ID_INFO = 'dz23:fiscal-held-return:v1';
const DIFFERENCE_TASK_ID_INFO = 'dz23:fiscal-held-return-difference:v1';
/** A tarefa volta a aparecer como vencida em uma semana: a nota da devolução tem prazo. */
const HELD_RETURN_TASK_DAYS = 7;

/** O id da primeira nota desta devolução, que serve de referência do lançamento feito antes de ela existir. */
export function heldMoneyReference(companyId: string, requestId: string): string {
  return fiscalDocumentId(companyId, fiscalReference({ companyId, originKind: 'devolucao', originId: requestId, type: 'nfe', purpose: 'devolucao', attempt: 1 }));
}

/** O mesmo pedido: a mesma nota original, os mesmos itens e as mesmas quantidades. */
export function sameReturnKey(original: { documentId: string | null }, lines: ReturnPlan['lines']): string {
  return sha256Hex(canonicalJson({ documentId: original.documentId, lines: [...lines].sort((a, b) => (a.itemId < b.itemId ? -1 : 1)) }));
}

export const heldMoneyEntered = (hold: Pick<ReturnHoldState, 'environment'>): boolean => generatesFinancialEffect(hold.environment);

/**
 * A referência com que o dinheiro desta nota de devolução está no financeiro: a da guardada, se a devolução foi guardada com lançamento e nenhuma outra
 * nota dela já foi cancelada (o cancelamento desfaz aquele lançamento); senão, a própria nota.
 */
export async function returnMoneyReference<Tx>(requests: Pick<ReturnRequestRepository<Tx>, 'findHold' | 'hasCancelledNote'>, tx: Tx, scope: FiscalScope, requestId: string,
  documentId: string): Promise<{ reference: string; hold: ReturnHoldState | null }> {
  const hold = await requests.findHold(tx, scope, requestId);
  const fromHold = hold !== null && hold.undone === null && heldMoneyEntered(hold) && !await requests.hasCancelledNote(tx, scope, requestId, documentId);
  return fromHold ? { reference: heldMoneyReference(scope.companyId, requestId), hold } : { reference: documentId, hold: null };
}

const noteNumber = (accessKey: string) => Number(accessKey.slice(25, 34));

export function heldReturnTask(scope: FiscalScope, actorId: string, plan: ReturnPlan, amountCents: number, reason: string, held?: { requestId: string; settledByHandCents: number; moneyEntered: boolean }): HeldReturnTask {
  const { kind, original, lines, complement } = plan;
  const source = { documentId: original.documentId, receivedId: original.receivedId };
  const id = deterministicUuid(HELD_RETURN_TASK_ID_INFO, [scope.tenantId, scope.companyId, kind,
    held ? held.requestId : sha256Hex(canonicalJson({ ...source, lines, complement, on: plan.issuedOn }))]);
  const number = noteNumber(original.accessKey);
  const what = kind === 'devolucao' ? 'devolução da nota' : 'complemento da nota';
  const names = new Map(original.items.map((item) => [item.itemId, item.description]));
  const wanted = kind === 'devolucao' ? lines.map((line) => `${line.quantity} x ${names.get(line.itemId) ?? 'item da nota'}`).join('; ')
    : `${names.get(complement!.itemId) ?? 'item da nota'}: ${complement!.reason}`;
  const meanwhile = held
    ? ` Já feito: ${moneyDone(amountCents, held.settledByHandCents, held.moneyEntered)} Falta: conferir a mercadoria em Estoque › Devoluções de clientes e emitir a nota, em Notas fiscais › `
      + `a nota ${number} › Devolução guardada. Não lance de novo à mão.`
    : kind === 'devolucao' ? ' Registre em Estoque a mercadoria que saiu e em Financeiro o acerto com o fornecedor: nesta devolução o DZ23 não lança nada sozinho.' : '';
  return { id, data: {
    type: 'devolucao_aguarda_liberacao', title: `Contador: ${what} ${number} espera liberação`,
    description: `${reason} Pedido: ${wanted}. Valor: ${formatBRL(amountCents)}. Decida com o contador se a nota sai por outro sistema autorizado ou espera a liberação.${meanwhile}`,
    status: 'open', priority: 'alta', source: 'fiscal', ownerId: actorId, dueDate: addDays(plan.issuedOn, HELD_RETURN_TASK_DAYS), kind, ...source, accessKey: original.accessKey, lines, complement,
    amountCents, ...(held ? { requestId: held.requestId } : {}),
  } };
}

/** A nota saiu com valor diferente do que entrou ao guardar: a diferença é da pessoa, nada é lançado sozinho. */
export function returnDifferenceTask(scope: FiscalScope, row: ReturnRequestRow, documentId: string, heldCents: number, noteCents: number): ReturnDifferenceTask {
  const difference = noteCents - heldCents;
  return { id: deterministicUuid(DIFFERENCE_TASK_ID_INFO, [scope.tenantId, scope.companyId, documentId]), data: {
    type: 'devolucao_valor_diferente', title: `Devolução da nota ${noteNumber(row.originalAccessKey)}: acerte ${formatBRL(Math.abs(difference))} com o cliente`,
    description: `A devolução entrou no financeiro com ${formatBRL(heldCents)} quando foi guardada, e a nota saiu com ${formatBRL(noteCents)}. `
      + `${difference > 0 ? 'Falta abater ou devolver ao cliente' : 'Foi abatido ou devolvido a mais'} ${formatBRL(Math.abs(difference))}. Confira com o contador e acerte em Financeiro: o DZ23 não lançou a diferença.`,
    status: 'open', priority: 'alta', source: 'fiscal', ownerId: row.createdBy, documentId, requestId: row.id, heldCents, noteCents,
  } };
}

function moneyDone(amountCents: number, settledByHandCents: number, entered: boolean): string {
  if (!entered) return 'Empresa em homologação: nada entrou no financeiro.';
  const posted = amountCents - settledByHandCents;
  return [...(posted > 0 ? [`${formatBRL(posted)} já entraram no financeiro: saíram do que o cliente devia da venda ou, se ela já estava paga, viraram crédito dele a pagar.`] : []),
    ...(settledByHandCents > 0 ? [`${formatBRL(settledByHandCents)} você informou que já tinha acertado por fora: não entraram de novo.`] : [])].join(' ');
}

export function heldReturnView(row: ReturnRequestRow, hold: ReturnHoldState): HeldReturnView {
  const entered = heldMoneyEntered(hold);
  const done = [`Pedido guardado, no valor de ${formatBRL(hold.amountCents)}.`, moneyDone(hold.amountCents, row.settledByHandCents, entered)];
  return {
    requestId: row.id, taskId: hold.taskId, heldAt: hold.createdAt, amountCents: hold.amountCents, settledByHandCents: row.settledByHandCents, waiting: hold.waiting,
    undone: hold.undone && { at: hold.undone.at, reason: hold.undone.reason },
    done: hold.undone ? ['Devolução desfeita: o que tinha entrado no financeiro e no estoque foi estornado, ou virou pendência para você.'] : done,
    missing: hold.waiting ? ['Conferir a mercadoria em Estoque › Devoluções de clientes: produto a produto, volta ou não volta à prateleira.',
      'Emitir a nota de devolução, aqui mesmo, quando a emissão for liberada. O dinheiro não entra de novo.',
      'Enquanto isso, decidir com o contador se a nota precisa sair por outro sistema autorizado.'] : [],
  };
}

export const heldReturnNotice = (kind: ReturnPlan['kind'], held?: { entered: boolean; repeated: boolean }) => {
  if (!held) return `${kind === 'devolucao' ? 'A devolução ficou guardada' : 'O complemento ficou guardado'} em Tarefas, com os itens e o valor, para decidir com o contador.`;
  return held.repeated
    ? 'Esta devolução já estava guardada, com os mesmos itens e quantidades: nada foi lançado de novo. Se são duas devoluções iguais, desfaça a guardada e peça uma só com a soma.'
    : `A devolução ficou guardada, com uma tarefa em Tarefas para decidir com o contador.${held.entered ? ' O dinheiro já entrou no financeiro.' : ''} Falta conferir a mercadoria em Estoque e emitir a nota quando for liberada.`;
};
