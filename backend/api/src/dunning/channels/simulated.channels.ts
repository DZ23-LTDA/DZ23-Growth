/**
 * F3-E7: canais SIMULADOS em memória (testes de unidade e app de teste) e um roteador fixo. Nenhuma rede.
 * O simulador HTTP (mesmo contrato dos provedores) é `backend/scripts/simuladores/mensagens-simulador.ts`.
 */
import { randomUUID } from 'node:crypto';

import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type { ChannelResolution, DunningChannel, DunningChannelResolver, DunningSkipReason, MessageChannel, MessageChannelError, OutgoingMessage } from './channel.port.js';

export type SimulatedSentMessage = OutgoingMessage & { providerMessageId: string; scope: FinanceScope };

export class InMemoryMessageChannel implements MessageChannel {
  readonly provider = 'simulador';
  readonly sent: SimulatedSentMessage[] = [];
  /** Chamadas ao provedor (com e sem sucesso). */
  attempts = 0;
  private failures: MessageChannelError[] = [];

  constructor(readonly channel: DunningChannel) {}

  failNext(error: MessageChannelError): void {
    this.failures.push(error);
  }

  async send(scope: FinanceScope, message: OutgoingMessage): Promise<{ providerMessageId: string }> {
    this.attempts += 1;
    const failure = this.failures.shift();
    if (failure) throw failure;
    const providerMessageId = `sim-${this.channel}-${randomUUID()}`;
    this.sent.push({ ...structuredClone(message), providerMessageId, scope: { ...scope } });
    return { providerMessageId };
  }

  async healthCheck(): Promise<ProviderHealth> {
    return { status: 'ok', checkedAt: new Date().toISOString(), latencyMs: 0, message: 'Canal simulado em memória.' };
  }
}

/** Roteador fixo: por canal, o canal pronto ou o motivo de pular (ex.: `canal_sem_provedor`). */
export class StaticChannelResolver implements DunningChannelResolver {
  constructor(private readonly setup: Partial<Record<DunningChannel, MessageChannel | DunningSkipReason>>) {}

  async resolve(_scope: FinanceScope, channel: DunningChannel): Promise<ChannelResolution> {
    const entry = this.setup[channel];
    if (!entry) return { skip: 'canal_sem_provedor' };
    if (typeof entry === 'string') return { skip: entry };
    return { channel: entry };
  }
}
