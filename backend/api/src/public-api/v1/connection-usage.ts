/**
 * F7-FIX-K4 (achados 3 e 5): o que a API v1 faz fica na conta da MESMA conexão que prepara ações: quem gravou, na trilha, e quanto leu, no teto do dia.
 *
 * As rotas da v1 não trazem texto escrito por gente de fora (mensagem, e-mail, arquivo, nota recebida, extrato): contam linhas, e não marcam a trava
 * T7. Rota nova que traga esse texto precisa passar a fonte dele aqui.
 */
import { ensureConnection, readConnection } from '../../connection-permissions/connection-permissions.repository.js';
import { DAY_ROWS, recordRead } from '../../function-catalog/external-text-guard.js';
import { PublicApiError } from './errors.js';

import type { ConnectionScope } from '../../connection-permissions/types.js';
import type { DatabaseService } from '../../database/index.js';
import type { DeveloperApiKeyUsageKind } from '../../developer/index.js';

/** Linhas por dia (R-F7-82). O teto maior é só da chave que a pessoa criou para um sistema, e só aqui: no catálogo de funções vale sempre o menor. */
export const V1_DAY_ROWS: Readonly<Record<DeveloperApiKeyUsageKind, number>> = { ia: DAY_ROWS, sistema: 200_000 };

export interface V1ConnectionRef extends ConnectionScope { connectionId: string; usageKind: DeveloperApiKeyUsageKind }

export interface V1ConnectionUsage {
  /** O nome da conexão, para a trilha. Deixa a linha que a contagem usa pronta. */
  open(connection: V1ConnectionRef, actorId: string): Promise<string>;
  /** `false` = passou do teto do dia: nada é contado, e nada pode ser entregue. `delivered`: já gravou e vai sair; conta até encher o teto. */
  read(connection: V1ConnectionRef, rows: number, delivered?: true): Promise<boolean>;
}

export function databaseConnectionUsage(database: Pick<DatabaseService, 'withTenantScope'>): V1ConnectionUsage {
  const scopeOf = ({ tenantId, companyId }: V1ConnectionRef): ConnectionScope => ({ tenantId, companyId });
  return {
    open: (connection, actorId) => database.withTenantScope(scopeOf(connection), async (tx) => {
      const state = await readConnection(tx, connection, connection.connectionId, false);
      // Encerrada entre a conferência da credencial e aqui.
      if (!state) throw new PublicApiError('PUBLIC_API_KEY_REVOKED');
      // Credencial antiga ainda não tem linha própria: nasce com o catálogo de ações fechado.
      if (!state.configured) await ensureConnection(tx, state, actorId);
      return state.name;
    }),
    read: (connection, rows, delivered) => recordRead((work) => database.withTenantScope(scopeOf(connection), work), connection, { rows, source: null, ...(delivered ? { delivered } : {}) }, V1_DAY_ROWS[connection.usageKind]),
  };
}

/** Só para o app de teste sem banco. */
export const memoryConnectionUsage: V1ConnectionUsage = { open: async () => 'Conexão de teste', read: async () => true };
