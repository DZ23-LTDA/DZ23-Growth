/**
 * F3-D3: cartão "Bancos conectados (Open Finance)" do registro de saúde das integrações (F1). Não toca
 * na rede: lê a situação das conexões da empresa (sem nome de banco, conta nem valor).
 *   sem conexão ativa nem com problema → nao_configurado ("Nenhum banco conectado");
 *   alguma expirada ou com erro          → degradado (quantas precisam de atenção, "Reconecte o banco");
 *   todas ativas                         → ok.
 *
 * Junções:
 *   integrations/health/index.ts: `import { bankConnectionsHealthEntry } from '../../banking/connections/connections.health.js';`
 *     e `bankConnectionsHealthEntry` em PROVIDER_HEALTH_FACTORIES (logo depois de openFinanceHealthEntry);
 *   app.ts: `deps: { ...bankConnectionsHealthDeps(app.database), ...integrationHealth.deps }` no
 *     registerIntegrationHealthRoutes (sem o leitor, o cartão diz "Nenhum banco conectado").
 */
import { and, eq, inArray } from 'drizzle-orm';

import { openFinanceIntegrationStatus } from '../open-finance/index.js';
import { finBankConnections } from './connections.repository.js';

import type { DatabaseService } from '../../database/index.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type { ProviderHealthDeps, ProviderHealthEntryFactory, ProviderHealthScope } from '../../integrations/health/registry.js';
import type { OpenFinanceEnv } from '../open-finance/index.js';
import type { BankConnectionStatus } from './connections.repository.js';

export type BankConnectionsHealthReader = (scope: ProviderHealthScope) => Promise<Array<{ status: BankConnectionStatus }>>;
export interface BankConnectionsHealthDeps { bankConnections?: BankConnectionsHealthReader }

/** Conexões que importam para a saúde (pendente e revogada não contam). */
export function postgresBankConnectionsHealthReader(database: DatabaseService): BankConnectionsHealthReader {
  return (scope) => database.withTenantScope(scope, (tx) => tx.select({ status: finBankConnections.status }).from(finBankConnections).where(and(
    eq(finBankConnections.tenantId, scope.tenantId), eq(finBankConnections.companyId, scope.companyId),
    inArray(finBankConnections.status, ['ativa', 'expirada', 'erro']),
  )));
}

/** Dependências extras do registro de saúde (o tipo do registro não conhece `bankConnections`). */
export function bankConnectionsHealthDeps(database: DatabaseService): Partial<Omit<ProviderHealthDeps, 'env'>> {
  const deps: Partial<Omit<ProviderHealthDeps, 'env'>> & BankConnectionsHealthDeps = { bankConnections: postgresBankConnectionsHealthReader(database) };
  return deps;
}

export const bankConnectionsHealthEntry: ProviderHealthEntryFactory = (deps) => {
  const reader = (deps as ProviderHealthDeps & BankConnectionsHealthDeps).bankConnections;
  return {
    id: 'open-finance-conexoes',
    name: 'Bancos conectados (Open Finance)',
    group: 'financeiro',
    async mode() {
      return openFinanceIntegrationStatus(deps.env as unknown as OpenFinanceEnv).mode;
    },
    async check(scope): Promise<ProviderHealth> {
      const checkedAt = (deps.now?.() ?? new Date()).toISOString();
      const rows = reader ? await reader(scope) : [];
      const attention = rows.filter((row) => row.status === 'expirada' || row.status === 'erro').length;
      if (rows.length === 0) return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Nenhum banco conectado pelo Open Finance nesta empresa.' };
      if (attention > 0) return { status: 'degradado', checkedAt, latencyMs: null, message: `${attention} de ${rows.length} conexão(ões) precisa(m) de atenção (autorização vencida ou erro).` };
      return { status: 'ok', checkedAt, latencyMs: null, message: `${rows.length} conexão(ões) ativa(s).` };
    },
    nextAction(_mode, health) {
      if (health?.status === 'degradado') return 'Reconecte o banco em Bancos; até lá, importe o OFX.';
      if (health?.status === 'nao_configurado') return 'Conecte um banco em Bancos para receber o extrato sozinho.';
      return null;
    },
  };
};
