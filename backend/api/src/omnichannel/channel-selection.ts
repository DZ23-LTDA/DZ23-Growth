import { sql } from 'drizzle-orm';

import { InboxError } from '../inbox/inbox.types.js';
import { outboundReason } from './provider-reasons.js';

import type { DatabaseService } from '../database/index.js';
import type { InboxScope } from '../inbox/index.js';

/**
 * F7-B1 (REQ-F7-001 e 003; decisão 5; R-F7-01 e 38): por qual WhatsApp a empresa envia. A Meta vale com a conexão da própria
 * empresa; a Evolution, só para a instância que já estava conectada quando a migração 20270101000400 rodou.
 */
export type WhatsAppProvider = 'meta_whatsapp' | 'evolution';
export const EVOLUTION_POLICIES = ['desligado', 'existentes', 'permitido'] as const;
export type EvolutionPolicy = (typeof EVOLUTION_POLICIES)[number];

/** Padrão `existentes`. Valor desconhecido derruba a subida: engano de digitação não pode virar liberação. */
export function readEvolutionPolicy(env: Readonly<Record<string, string | undefined>>): EvolutionPolicy {
  const value = env.WHATSAPP_EVOLUTION_POLICY?.trim() || 'existentes';
  if (!(EVOLUTION_POLICIES as readonly string[]).includes(value)) throw new Error('WHATSAPP_EVOLUTION_POLICY precisa ser desligado, existentes ou permitido.');
  return value as EvolutionPolicy;
}

export function channelError(code: 'WHATSAPP_CONNECTION_REQUIRED' | 'WHATSAPP_EVOLUTION_NOT_ALLOWED'): InboxError {
  const reason = outboundReason(code)!;
  return new InboxError(code, `${reason.message} ${reason.nextStep}`, 409);
}

export type ChannelSelectionDependencies = {
  evolutionPolicy: EvolutionPolicy;
  /** A instância da empresa já existia na migração? Falha de leitura sobe: não libera. */
  isExistingEvolution: (scope: InboxScope) => Promise<boolean>;
  isMetaConnected: (scope: InboxScope) => Promise<boolean>;
};

export class WhatsAppChannelSelection {
  constructor(private readonly deps: ChannelSelectionDependencies) {}

  get evolutionPolicy(): EvolutionPolicy {
    return this.deps.evolutionPolicy;
  }

  isExistingEvolution(scope: InboxScope): Promise<boolean> {
    return this.deps.isExistingEvolution(scope);
  }

  isMetaConnected(scope: InboxScope): Promise<boolean> {
    return this.deps.isMetaConnected(scope);
  }

  /** Vale para conectar e para enviar. */
  async assertEvolutionAllowed(scope: InboxScope): Promise<void> {
    if (this.deps.evolutionPolicy === 'permitido') return;
    if (this.deps.evolutionPolicy === 'existentes' && await this.isExistingEvolution(scope)) return;
    throw channelError('WHATSAPP_EVOLUTION_NOT_ALLOWED');
  }

  async choose(scope: InboxScope, options: { requested?: WhatsAppProvider; preferred?: WhatsAppProvider }): Promise<WhatsAppProvider> {
    const chosen = options.requested ?? options.preferred;
    if (chosen) return chosen;
    if (await this.isMetaConnected(scope)) return 'meta_whatsapp';
    if (this.deps.evolutionPolicy === 'permitido' || (this.deps.evolutionPolicy === 'existentes' && await this.isExistingEvolution(scope))) return 'evolution';
    throw channelError('WHATSAPP_CONNECTION_REQUIRED');
  }
}

/** A marca que só a migração grava. */
export function postgresExistingEvolution(database: DatabaseService): ChannelSelectionDependencies['isExistingEvolution'] {
  return (scope) => database.withTenantScope(scope, async (tx) => (await tx.execute(sql`
    SELECT 1 FROM public.evolution_tenant_instances AS i
     WHERE i.tenant_id::text = ${scope.tenantId} AND i.company_id::text = ${scope.companyId} AND i.deleted_at IS NULL AND i.existing_since IS NOT NULL LIMIT 1`)).rows.length > 0);
}
