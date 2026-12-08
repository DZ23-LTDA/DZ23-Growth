import { FINANCE_DIRECTIONS } from '../../../shared/src/finance.js';
import { DrizzleFinanceLedgerRepository } from './ledger/ledger.repository.js';
import { titleVisibilities } from './ledger/title-visibility.js';

import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FinanceLedgerRepository } from './ledger/ledger.repository.js';
import type { FinanceDirection, FinanceScope, TitleFilter, TitleRow, TitleVisibility } from './ledger/ledger.types.js';

/**
 * F3-C4: leitura do razão para quem NÃO é a API de títulos (painel, busca, Sofia, ferramenta de agente,
 * automações, inteligência operacional, caixa de entrada). É o pedaço de `FinanceTitlesBackend` (B5) que
 * esses leitores usam: o repositório do razão e uma transação no escopo da empresa (RLS).
 *
 * De onde vem: o app de teste decora `app.financeReads` com o MESMO razão em memória dos títulos
 * (junção do `app.ts`); sem a decoração, Postgres (`app.database`, dz23_app no escopo da empresa).
 */
export interface FinanceReadBackend<Tx = unknown> {
  readonly ledger: FinanceLedgerRepository<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** F3-C4: razão para os leitores (painel, busca, Sofia…). Só o app de teste decora (memória); sem ela, Postgres. */
    financeReads: FinanceReadBackend<unknown>;
  }
}

export function postgresFinanceReadBackend(database: Pick<DatabaseService, 'withTenantScope'>): FinanceReadBackend<DatabaseTransaction> {
  return {
    ledger: new DrizzleFinanceLedgerRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}

/** O razão que o app usa: o decorado (app de teste) ou o do Postgres. Resolvido na hora (o banco já está no ar). */
export function financeReadBackendOf(app: FastifyInstance): FinanceReadBackend<unknown> {
  if (app.hasDecorator('financeReads')) return app.financeReads;
  return postgresFinanceReadBackend(app.database) as FinanceReadBackend<unknown>;
}

/** O backend é o do Postgres (dá para usar SQL próprio na mesma transação)? */
export function isPostgresFinanceReadBackend(backend: FinanceReadBackend<unknown>): backend is FinanceReadBackend<unknown> & { ledger: DrizzleFinanceLedgerRepository } {
  return backend.ledger instanceof DrizzleFinanceLedgerRepository;
}

/**
 * Títulos (parcelas) que o perfil vê, nas duas direções, com a MESMA visibilidade da API de títulos
 * (B5, `titleVisibilities`): direção sem `view` fica de fora; "só os seus", escopo de centro e de conta
 * aplicados pelo repositório. Junta as direções pelo vencimento e corta em `limit`.
 */
export async function listVisibleTitles<Tx>(
  backend: FinanceReadBackend<Tx>,
  tx: Tx,
  scope: FinanceScope,
  input: { actorId: string; access: EffectiveAccess; filter?: Omit<TitleFilter, 'direction' | 'page' | 'pageSize'>; directions?: readonly FinanceDirection[]; limit: number },
): Promise<TitleRow[]> {
  const visibility = titleVisibilities(input.actorId, input.access);
  const wanted = input.directions ?? FINANCE_DIRECTIONS;
  const limit = Math.max(1, Math.min(Math.trunc(input.limit), 200));
  const lists = await Promise.all(FINANCE_DIRECTIONS.filter((direction) => wanted.includes(direction)).map(async (direction) => {
    const view: TitleVisibility | null = visibility[direction];
    if (!view) return [];
    return (await backend.ledger.listTitles(tx, scope, { ...input.filter, direction, page: 1, pageSize: limit }, view)).items;
  }));
  return lists.flat()
    .sort((left, right) => (left.dueDate < right.dueDate ? -1 : left.dueDate > right.dueDate ? 1 : 0) || left.documentId.localeCompare(right.documentId) || left.number - right.number)
    .slice(0, limit);
}
