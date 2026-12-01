import { inMemoryCreditChecksStore } from '../../api/src/credit/index.js';
import { InMemoryPartiesRepository } from '../../api/src/parties/index.js';

import type { InMemoryPartiesStore } from '../../api/src/parties/index.js';
import type { CreditChecksPluginDependencies } from '../../api/src/plugins/credit-checks.js';
import type { PartiesPluginDependencies } from '../../api/src/plugins/parties.js';

/*
 * F2-B5: dependências da consulta de crédito no app de teste (helpers/app.ts → buildApp). As consultas
 * moram sobre as MESMAS pessoas da API de pessoas: com pessoas em memória, consultas em memória e sem
 * provedor (503 "aguardando credencial", nunca rede); com pessoas no Postgres (teste de integração),
 * o padrão do plugin (Postgres de `app.database`, provedor do ambiente — CREDIT_PROVIDER padrão none).
 */
export function creditChecksForTestApp(parties: PartiesPluginDependencies): CreditChecksPluginDependencies {
  const store = parties.store;
  if (store && store.repository instanceof InMemoryPartiesRepository) {
    return { store: inMemoryCreditChecksStore(store as InMemoryPartiesStore), provider: null };
  }
  return {};
}
