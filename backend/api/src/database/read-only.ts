/**
 * F7-FIX-SEG-2 (SEG2-2): enquanto uma CONSULTA do catálogo roda pelo despacho interno, o banco não aceita gravação.
 *
 * O despacho abre `runReadOnly` em volta da rota. O pool (`pool/context-pool.ts`) lê isto em cada conexão que entrega:
 *
 *   estrito   a transação abre como somente leitura: INSERT, UPDATE e DELETE falham no próprio Postgres, e a leitura não trava linha;
 *   trilha    só para as consultas de `function-catalog/audited-reads.ts`, em que registrar a leitura é obrigatório: antes de gravar, o banco diz em
 *             que tabelas a transação mexeu; se houver outra além de `TRAIL_TABLES`, tudo é desfeito. `writingOnlyTo` usa a mesma conferência com
 *             outra lista.
 *
 * Vale também para o cliente que alguém guardou na subida e para o trabalho que a rota deixou para depois da resposta. A tela não passa por aqui.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type ReadOnlyMode = 'estrito' | 'trilha';

export interface ReadOnlyReport {
  /** Os comandos que tentaram gravar: só o começo do texto, sem valores. */
  readonly blocked: readonly string[];
}

/** Os registros obrigatórios de quem leu ou levou: o que as consultas de `function-catalog/audited-reads.ts` podem gravar. */
export const TRAIL_TABLES: ReadonlySet<string> = new Set(['public.audit_trail', 'public.report_exports']);

const current = new AsyncLocalStorage<{ mode: ReadOnlyMode; blocked: string[]; tables: ReadonlySet<string> }>();

/** O código do Postgres para gravação em transação somente leitura. */
export const READ_ONLY_VIOLATION = '25006';

export async function runReadOnly<T>(mode: ReadOnlyMode, work: (report: ReadOnlyReport) => Promise<T>): Promise<T> {
  const store = { mode, blocked: [] as string[], tables: TRAIL_TABLES };
  return current.run(store, () => work(store));
}

/**
 * Manutenção do servidor no meio de uma consulta despachada (o acesso ao Google renovado, a chamada registrada): grava só em `tables`, e o pool
 * confere antes de gravar, como no modo `trilha`. Fora de uma consulta despachada não muda nada: a tela grava como sempre.
 */
export function writingOnlyTo<T>(tables: ReadonlySet<string>, work: () => T): T {
  const store = current.getStore();
  return store ? current.run({ mode: 'trilha', blocked: store.blocked, tables }, work) : work();
}

/** As tabelas que a transação de agora pode gravar no modo `trilha`. */
export function writableTables(): ReadonlySet<string> {
  return current.getStore()?.tables ?? TRAIL_TABLES;
}

export function readOnlyMode(): ReadOnlyMode | null {
  return current.getStore()?.mode ?? null;
}

/** Um serviço que grava por conveniência (o padrão que falta, o registro de uma recusa) pergunta aqui antes, para a consulta responder sem gravar. */
export function isDatabaseReadOnly(): boolean {
  return current.getStore() !== undefined;
}

export function reportBlockedWrite(statement: string): void {
  current.getStore()?.blocked.push(statement.replace(/\s+/gu, ' ').trim().slice(0, 120));
}

/** Trabalho do servidor, e não do pedido (a fila de envio): não herda o somente leitura de quem o acordou. */
export function outsideReadOnly<T>(work: () => T): T {
  return current.exit(work);
}

/** A consulta precisa de um cadastro padrão que ainda não existe, e consulta não cria nada. A tela cria na primeira vez que abre. */
export class ReadOnlyPreparationError extends Error {
  readonly code = 'FUNCTION_NEEDS_SCREEN';
  readonly statusCode = 409;
  readonly expose = true;

  constructor() {
    super('Esta consulta precisa de um cadastro que o DZ23 ainda não criou para esta empresa. Abra a tela uma vez e peça de novo.');
    this.name = 'ReadOnlyPreparationError';
  }
}

/** Logo antes de criar os padrões de uma empresa. */
export function assertCanPrepare(): void {
  if (isDatabaseReadOnly()) throw new ReadOnlyPreparationError();
}
