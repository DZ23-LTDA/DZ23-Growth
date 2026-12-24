import { AsyncLocalStorage } from 'node:async_hooks';

import { sql } from 'drizzle-orm';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';

/**
 * F7-C5: o mesmo `DatabaseService`, preso a uma transação já aberta.
 *
 * Os serviços de vendas, funil, cobrança e atendimento abrem a própria transação por `withTenantScope`. Com este objeto no lugar do
 * banco, o que eles abrem vira um ponto de retorno DENTRO da transação de quem aprova: a prévia, o registro e o estado da operação
 * valem juntos ou não valem. Nunca abre uma segunda conexão: o que não sabe fazer dentro da transação, recusa.
 */
type Level = { tx: DatabaseTransaction; units: string; tail: Promise<unknown> };
type AskedScope = { tenantId: string; companyId?: string | null | undefined; businessUnitId?: string; businessUnitIds?: string[] };

export function databaseInTransaction(database: DatabaseService, scope: { tenantId: string; companyId: string }, transaction: DatabaseTransaction): DatabaseService {
  const levels = new AsyncLocalStorage<Level>();
  const root: Level = { tx: transaction, units: '', tail: Promise.resolve() };

  const run = async <T>(asked: AskedScope, handler: (tx: DatabaseTransaction) => Promise<T>): Promise<T> => {
    if (asked.tenantId.trim() !== scope.tenantId || asked.companyId?.trim() !== scope.companyId) throw new Error('DATABASE_TRANSACTION_SCOPE_MISMATCH');
    const units = [...new Set(asked.businessUnitIds ?? (asked.businessUnitId ? [asked.businessUnitId] : []))].map((unit) => unit.trim()).filter(Boolean).join(',');
    const here = levels.getStore() ?? root;
    // Uma conexão só: chamadas irmãs (`Promise.all`) esperam a vez, para os pontos de retorno não se cruzarem.
    const turn = here.tail.then(() => here.tx.transaction(async (inner) => {
      const setUnits = (value: string) => inner.execute(sql`SELECT set_config('dz23.business_unit_ids', ${value}, true)`);
      if (units !== here.units) await setUnits(units);
      const result = await levels.run({ tx: inner, units, tail: Promise.resolve() }, () => handler(inner));
      if (units !== here.units) await setUnits(here.units);
      return result;
    }));
    here.tail = turn.then(() => undefined, () => undefined);
    return turn;
  };

  return new Proxy(database, {
    get(target, name) {
      if (name === 'withTenantScope' || name === 'withTenantCompanyScope') return run;
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function' || typeof name === 'symbol' || name === 'constructor') return value;
      if (name === 'poolMax') return value.bind(target);
      return () => { throw new Error('DATABASE_BOUND_TO_TRANSACTION'); };
    },
  });
}