/**
 * F3-F1: saúde dos canais de mensagem da régua de cobrança (e-mail, SMS, WhatsApp). E-mail e WhatsApp
 * são conexões da empresa (`integration_connections`: resend/smtp, meta_whatsapp/evolution); a
 * verificação lê o estado da última verificação da conexão, sem rede e sem mandar mensagem. SMS ainda
 * não tem provedor (chega com a régua, E7): fica desligado.
 */
import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderConnectionState, ProviderHealthDeps, ProviderHealthEntry, ProviderHealthEntryFactory, ProviderHealthScope, ProviderMode } from '../registry.js';

function isoOf(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

async function firstConnection(deps: ProviderHealthDeps, scope: ProviderHealthScope, providers: readonly string[]): Promise<ProviderConnectionState | null> {
  if (!deps.connections) return null;
  let fallback: ProviderConnectionState | null = null;
  for (const providerId of providers) {
    const found = await deps.connections.find(scope, providerId);
    if (found?.status === 'connected') return found;
    fallback ??= found;
  }
  return fallback;
}

function connectionChannel(id: string, name: string, providers: readonly string[], label: string): ProviderHealthEntryFactory {
  return (deps): ProviderHealthEntry => ({
    id,
    name,
    group: 'mensagens',
    async mode(scope): Promise<ProviderMode> {
      const connection = await firstConnection(deps, scope, providers);
      return connection && connection.status !== 'pending_verification' ? 'real' : 'sem_credencial';
    },
    async check(scope): Promise<ProviderHealth> {
      const checkedAt = (deps.now?.() ?? new Date()).toISOString();
      const connection = await firstConnection(deps, scope, providers);
      if (!connection) return { status: 'nao_configurado', checkedAt, latencyMs: null, message: `Nenhum ${label} conectado nesta empresa.` };
      if (connection.status === 'pending_verification') return { status: 'nao_configurado', checkedAt, latencyMs: null, message: `O ${label} foi salvo, mas ainda não foi verificado.` };
      if (connection.status === 'error') return { status: 'falha', checkedAt, latencyMs: null, message: `O último teste do ${label} falhou (${isoOf(connection.lastTestedAt).slice(0, 10)}).` };
      return { status: 'ok', checkedAt, latencyMs: null, message: `O ${label} está conectado; último teste com sucesso em ${isoOf(connection.lastTestedAt).slice(0, 10)}.` };
    },
    nextAction(mode, health) {
      if (mode === 'sem_credencial') return `Conecte o ${label} da empresa em Integrações para a régua de cobrança usar este canal.`;
      if (health?.status === 'falha') return `Revise a conexão do ${label} em Integrações e faça um novo teste.`;
      return null;
    },
  });
}

export const emailHealthEntry = connectionChannel('email', 'E-mail', ['resend', 'smtp'], 'e-mail');
export const whatsappHealthEntry = connectionChannel('whatsapp', 'WhatsApp', ['meta_whatsapp', 'evolution'], 'WhatsApp');

export const smsHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'sms',
  name: 'SMS',
  group: 'mensagens',
  async mode(): Promise<ProviderMode> {
    return 'desligado';
  },
  async check(): Promise<ProviderHealth> {
    return { status: 'nao_configurado', checkedAt: (deps.now?.() ?? new Date()).toISOString(), latencyMs: null, message: 'SMS ainda não tem provedor ligado.' };
  },
  nextAction() {
    return 'O SMS chega com a régua de cobrança; até lá, use e-mail ou WhatsApp.';
  },
});
