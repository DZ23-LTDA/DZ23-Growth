/**
 * F7-FIX-K4C (A1): os pontos por onde algo sai do DZ23 (cobrança, banco, nota, e-mail, mensagem, loja). A ação de uma IA passa por eles marcada: depois
 * de sair, nenhuma falha vira "nada foi feito"; e sem a ficha ter avisado (`sendsOut`), nem sai.
 *
 * Quem marca é a porta, e não a ficha nem a rota. Porta esquecida não passa calada: a rede é vista por baixo (`audit-trail/audit-origin.ts`); só o que não
 * é HTTP (SMTP, simulador em memória) depende de estar aqui, e há teste que confere a lista. Fora de uma ação confirmada isto não faz nada.
 */
import { currentRecordGuard, withoutAuditOrigin } from '../audit-trail/audit-origin.js';

/** Antes de chamar alguém de fora, com `await`. Falha quando a ação não pode falar com ele, ou quando o pedido já não é dela. */
export const markLeaving = async (port: string): Promise<void> => { await currentRecordGuard()?.leaving(port); };

/**
 * Antes de pôr numa fila algo que outro trabalho do servidor vai mandar para fora (a mensagem do atendimento): a decisão de enviar é da ação, e a fila
 * roda fora dela. Lança quando a ação não pode. Chame na mesma transação que grava na fila.
 */
export const markQueued = (port: string): void => { currentRecordGuard()?.queueing(port); };

/** A mesma porta, com cada método marcado. `local`: os que não pedem nada a ninguém, só perguntam o que o serviço sabe fazer ou conferem um aviso; a rede deles não conta como saída. */
export function leavingPort<Port extends object>(name: string, port: Port, local: readonly (keyof Port & string)[] = []): Port {
  return new Proxy(Object.create(port) as Port, {
    get(_shell, property) {
      const value = Reflect.get(port, property, port) as unknown;
      if (typeof value !== 'function') return value;
      const call = (value as (...args: unknown[]) => unknown).bind(port);
      if (typeof property !== 'string' || (local as readonly string[]).includes(property)) return (...args: unknown[]) => withoutAuditOrigin(() => call(...args));
      // Fora de uma ação a chamada é a mesma, sem espera nenhuma.
      return (...args: unknown[]) => (currentRecordGuard() ? markLeaving(name).then(() => call(...args)) : call(...args));
    },
  });
}
