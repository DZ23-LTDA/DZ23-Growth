/**
 * F3-FUSO: o fuso de negócio da empresa (`public.companies.timezone`, nome IANA, padrão `America/Sao_Paulo`).
 *
 * - `readCompanyTimeZone(tx, scope)`: lê na transação de quem chama (dz23_app, RLS da empresa). Sem linha visível
 *   (empresa de outro escopo), vale o padrão. Valor que o Node não conhece → `BUSINESS_TIME_ZONE_INVALID` (falha
 *   fechada: não troca em silêncio o "hoje" de uma empresa pelo de São Paulo).
 * - `companyTimeZoneSql(scope)`: o mesmo como subconsulta SQL, para filtros de dia (`AT TIME ZONE`) no banco.
 * - `businessTimeZoneOf(source, tx, scope)`: para serviços cujo repositório sabe (ou não) ler o fuso — repositório em
 *   memória sem fuso gravado → padrão.
 *
 * A data de negócio vem SEMPRE de `businessToday`/`businessDateOf` (backend/shared/src/business-date.ts).
 */
import { sql } from 'drizzle-orm';

import { BusinessDateError, DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../shared/src/business-date.js';

import type { SQL } from 'drizzle-orm';

export { DEFAULT_BUSINESS_TIME_ZONE };

export type BusinessTimeZoneScope = { tenantId: string; companyId: string };

/** O mínimo de uma transação do Drizzle usado aqui. */
export type BusinessTimeZoneClient = { execute(query: SQL): Promise<{ rows: unknown[] }> };

/** Quem sabe dizer o fuso da empresa na transação (repositórios do financeiro, da régua, das cobranças). */
export interface BusinessTimeZoneSource<Tx = unknown> {
  businessTimeZone?(tx: Tx, scope: BusinessTimeZoneScope): Promise<string>;
}

/** Confere o nome lido do banco ou da memória (o CHECK do banco já garante a forma). */
export function checkedTimeZone(value: unknown): string {
  if (value === null || value === undefined) return DEFAULT_BUSINESS_TIME_ZONE;
  if (!isBusinessTimeZone(value)) throw new BusinessDateError('BUSINESS_TIME_ZONE_INVALID');
  return value;
}

export async function readCompanyTimeZone(tx: BusinessTimeZoneClient, scope: BusinessTimeZoneScope): Promise<string> {
  const result = await tx.execute(sql`
    SELECT company.timezone FROM public.companies AS company
     WHERE company.tenant_id = ${scope.tenantId} AND company.id::text = ${scope.companyId}
     LIMIT 1`);
  return checkedTimeZone((result.rows[0] as { timezone?: unknown } | undefined)?.timezone);
}

/** Subconsulta com o fuso da empresa (padrão se não houver linha visível), para `... AT TIME ZONE (<isto>)`. */
export function companyTimeZoneSql(scope: BusinessTimeZoneScope): SQL {
  return sql`COALESCE((SELECT company.timezone FROM public.companies AS company
     WHERE company.tenant_id = ${scope.tenantId} AND company.id::text = ${scope.companyId}), ${DEFAULT_BUSINESS_TIME_ZONE})`;
}

export async function businessTimeZoneOf<Tx>(source: BusinessTimeZoneSource<Tx> | undefined, tx: Tx, scope: BusinessTimeZoneScope): Promise<string> {
  if (!source?.businessTimeZone) return DEFAULT_BUSINESS_TIME_ZONE;
  return checkedTimeZone(await source.businessTimeZone(tx, scope));
}

/** Fusos em memória (testes e app sem banco): por empresa, padrão America/Sao_Paulo. */
export class InMemoryBusinessTimeZones {
  private readonly zones = new Map<string, string>();

  set(scope: BusinessTimeZoneScope, timeZone: string): void {
    this.zones.set(`${scope.tenantId}\u0000${scope.companyId}`, checkedTimeZone(timeZone));
  }

  get(scope: BusinessTimeZoneScope): string {
    return this.zones.get(`${scope.tenantId}\u0000${scope.companyId}`) ?? DEFAULT_BUSINESS_TIME_ZONE;
  }
}
