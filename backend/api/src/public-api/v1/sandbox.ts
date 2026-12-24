/**
 * F7-C2 (REQ-F7-038; R-F7-13): empresa de teste. A chave `dz23_test_` só alcança empresa marcada; a de produção nunca a alcança.
 *
 * A marca é definitiva e só entra em empresa sem venda, título, nota nem movimento de estoque: quem garante é o gatilho da migração
 * 20270101000850, não esta classe. Assim nem um defeito aqui transforma empresa real em empresa de teste.
 */
import { sql } from 'drizzle-orm';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';

export interface CompanyScope {
  tenantId: string;
  companyId: string;
}

export interface CompanySandbox {
  isTest(scope: CompanyScope): Promise<boolean>;
  /** Marca a empresa. `record` grava a trilha na mesma transação. Já marcada: `changed` falso, sem trilha. */
  mark(scope: CompanyScope, record: (transaction?: DatabaseTransaction) => Promise<void>): Promise<{ changed: boolean }>;
}

const MESSAGES = {
  COMPANY_TEST_MARK_HAS_DATA: [409, 'Esta empresa já tem venda, título, nota fiscal ou movimento de estoque. Só uma empresa nova pode virar empresa de teste.'],
  COMPANY_TEST_MARK_NOT_FOUND: [404, 'Empresa não encontrada.'],
} as const;

export class CompanySandboxError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: keyof typeof MESSAGES, options?: ErrorOptions) {
    super(MESSAGES[code][1], options);
    this.name = 'CompanySandboxError';
    this.statusCode = MESSAGES[code][0];
  }
}

export class PostgresCompanySandbox implements CompanySandbox {
  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>) {}

  async isTest(scope: CompanyScope): Promise<boolean> {
    return this.database.withTenantScope(scope, async (tx) => (
      await tx.execute(sql`SELECT is_test FROM public.companies WHERE tenant_id = ${scope.tenantId} AND id::text = ${scope.companyId}`)
    ).rows[0]?.is_test === true);
  }

  async mark(scope: CompanyScope, record: (transaction?: DatabaseTransaction) => Promise<void>): Promise<{ changed: boolean }> {
    try {
      return await this.database.withTenantScope(scope, async (tx) => {
        const current = (await tx.execute(sql`SELECT is_test FROM public.companies WHERE tenant_id = ${scope.tenantId} AND id::text = ${scope.companyId} FOR UPDATE`)).rows[0];
        if (!current) throw new CompanySandboxError('COMPANY_TEST_MARK_NOT_FOUND');
        if (current.is_test === true) return { changed: false };
        await tx.execute(sql`UPDATE public.companies SET is_test = true WHERE tenant_id = ${scope.tenantId} AND id::text = ${scope.companyId}`);
        await record(tx);
        return { changed: true };
      });
    } catch (error) {
      for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
        if (cause.message.includes('COMPANY_TEST_MARK_HAS_DATA')) throw new CompanySandboxError('COMPANY_TEST_MARK_HAS_DATA', { cause: error });
      }
      throw error;
    }
  }
}

/** Para o app de teste, que não tem Postgres. */
export class InMemoryCompanySandbox implements CompanySandbox {
  private readonly marked = new Set<string>();

  async isTest({ tenantId, companyId }: CompanyScope): Promise<boolean> {
    return this.marked.has(`${tenantId}|${companyId}`);
  }

  async mark(scope: CompanyScope, record: (transaction?: DatabaseTransaction) => Promise<void>): Promise<{ changed: boolean }> {
    if (await this.isTest(scope)) return { changed: false };
    await record();
    this.marked.add(`${scope.tenantId}|${scope.companyId}`);
    return { changed: true };
  }
}
