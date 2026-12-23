/**
 * F3-F1: saúde das integrações. ARQUIVO DE JUNÇÃO a partir daqui: cada tarefa que traz um provedor
 * novo entrega ao coordenador UMA linha (import da fábrica + item em `PROVIDER_HEALTH_FACTORIES`).
 * A ordem da lista é a ordem dos cartões na tela.
 *
 * As entradas precisam do ambiente e das conexões da empresa, então a lista é de FÁBRICAS
 * (`(deps) => ProviderHealthEntry`); `createProviderHealthEntries(deps)` monta as entradas.
 */
import { bankConnectionsHealthEntry } from '../../banking/connections/connections.health.js';
import { bcbSgsHealthEntry } from './providers/bcb-sgs.health.js';
import { financeWorkerHealthEntry } from './providers/finance-worker.health.js';
import { fiscalIssuerHealthEntry, focusReserveHealthEntry } from '../../fiscal/providers/fiscal-health.js';
import { emailHealthEntry, whatsappHealthEntry } from './providers/messaging.health.js';
import { dunningSmsHealthEntry } from '../../dunning/channels/sms.channel.js';
import { openFinanceHealthEntry } from './providers/open-finance.health.js';
import { partnerHealthEntry } from './providers/partner.health.js';
import { pixBcbHealthEntry } from './providers/pix-bcb.health.js';
import { serasaHealthEntry } from './providers/serasa.health.js';
import { stripeCardHealthEntry } from './providers/stripe-card.health.js';
import { tefHealthEntry } from '../../pos/tef/tef.health.js';
import { integrationsWorkerHealthEntry } from '../../scheduler/integrations-worker.runtime.js';
import { operationsWorkerHealthEntry } from '../../scheduler/operations-jobs.js';
import { reportsWorkerHealthEntry } from '../../scheduler/reports-jobs.js';

import type { ProviderHealthDeps, ProviderHealthEntry, ProviderHealthEntryFactory } from './registry.js';

export * from './registry.js';
export { FINANCE_WORKER_DEGRADED_AFTER, FINANCE_WORKER_HEALTH_PREFIX, postgresFinanceWorkerHealthSink } from './providers/finance-worker.health.js';

export const PROVIDER_HEALTH_FACTORIES: readonly ProviderHealthEntryFactory[] = Object.freeze([
  openFinanceHealthEntry,
  bankConnectionsHealthEntry,
  pixBcbHealthEntry,
  partnerHealthEntry,
  stripeCardHealthEntry,
  emailHealthEntry,
  // F3-E7: o SMS da régua (SMS_PROVIDER none|simulador|zenvia) substitui o cartão provisório da F1.
  dunningSmsHealthEntry(),
  whatsappHealthEntry,
  bcbSgsHealthEntry,
  serasaHealthEntry,
  financeWorkerHealthEntry,
  // F4-D5 (DEC-69): emissor fiscal principal e a reserva Focus (desligada por padrão).
  fiscalIssuerHealthEntry,
  focusReserveHealthEntry,
  // F7-B5: rotinas do worker:integracoes (pedidos das lojas e limpeza das entregas de webhook).
  integrationsWorkerHealthEntry,
  // F5-D4: maquininha (TEF) do caixa — "pronto, aguardando credencial" sem provedor (PEND-82); simulador só fora de produção.
  tefHealthEntry,
  // F5-B3: rotinas do worker de operações (alertas de validade, conferência do estoque, reconsulta da maquininha, limpeza de
  // fotos da OS e reservas expiradas da B4).
  operationsWorkerHealthEntry,
  // F6-D2: rotinas do worker:relatorios (exportações pendentes e limpeza das exportações vencidas).
  reportsWorkerHealthEntry,
]);

export function createProviderHealthEntries(deps: ProviderHealthDeps): ProviderHealthEntry[] {
  return PROVIDER_HEALTH_FACTORIES.map((factory) => factory(deps));
}
