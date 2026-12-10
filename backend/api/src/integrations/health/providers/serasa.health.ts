/**
 * F3-F1: saúde da consulta de crédito (Serasa). A consulta é PAGA, então a verificação SÓ pede o token
 * OAuth (POST de login) — nunca a rota de relatório (`credit-services`). Sem credencial: não toca na
 * rede. Rede: `serasa` sai por `fetchPinnedPublicUrl` (só https, só endereço público); `simulador` só
 * loopback. O token recebido não é lido, guardado nem mostrado.
 */
import { creditCheckIntegrationStatus, hasSerasaCredential, SERASA_LOGIN_PATH } from '../../../credit/index.js';
import { SERASA_SIMULATOR_DEFAULT_CLIENT_ID, SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET } from '../../../credit/simulator-defaults.js';
import { fetchPinnedPublicUrl } from '../../../security/public-network-fetch.js';

import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderHealthEntryFactory } from '../registry.js';

const HEALTH_TIMEOUT_MS = 5_000;

function isLoopback(url: URL): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export const serasaHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'consulta-credito',
  name: 'Consulta de crédito (Serasa)',
  group: 'cadastros',
  async mode() {
    return creditCheckIntegrationStatus(deps.env).mode;
  },
  async check(): Promise<ProviderHealth> {
    const checkedAt = (deps.now?.() ?? new Date()).toISOString();
    const env = deps.env;
    if (env.CREDIT_PROVIDER === 'none') {
      return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Consulta de crédito desligada neste ambiente.' };
    }
    const simulator = env.CREDIT_PROVIDER === 'simulador';
    if (!simulator && !hasSerasaCredential({ SERASA_CLIENT_ID: env.SERASA_CLIENT_ID, SERASA_CLIENT_SECRET: env.SERASA_CLIENT_SECRET })) {
      return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Pronto, aguardando a credencial da Serasa.' };
    }
    let url: URL;
    try {
      url = new URL(`${new URL(env.SERASA_BASE_URL).toString().replace(/\/+$/u, '')}${SERASA_LOGIN_PATH}`);
    } catch {
      return { status: 'falha', checkedAt, latencyMs: null, message: 'O endereço da Serasa está inválido na configuração.' };
    }
    if (simulator ? !isLoopback(url) : url.protocol !== 'https:') {
      return { status: 'falha', checkedAt, latencyMs: null, message: simulator ? 'O simulador da Serasa precisa rodar em 127.0.0.1.' : 'A Serasa só é consultada por https.' };
    }
    const clientId = simulator ? (env.SERASA_CLIENT_ID ?? SERASA_SIMULATOR_DEFAULT_CLIENT_ID) : env.SERASA_CLIENT_ID!;
    const clientSecret = simulator ? (env.SERASA_CLIENT_SECRET ?? SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET) : env.SERASA_CLIENT_SECRET!;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    const started = Date.now();
    const init: RequestInit = {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      redirect: 'error',
      signal: controller.signal,
    };
    try {
      const response = simulator ? await globalThis.fetch(url, init) : await fetchPinnedPublicUrl(url, init);
      const latencyMs = Date.now() - started;
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return { status: 'ok', checkedAt, latencyMs, message: 'A Serasa aceitou a credencial (só o login; nenhuma consulta foi feita nem cobrada).' };
      if (response.status === 401 || response.status === 403) return { status: 'falha', checkedAt, latencyMs, message: 'A Serasa recusou a credencial do DZ23. Nenhuma consulta foi feita.' };
      if (response.status === 429) return { status: 'degradado', checkedAt, latencyMs, message: 'A Serasa pediu para esperar antes de novos acessos.' };
      return { status: 'falha', checkedAt, latencyMs, message: `A Serasa respondeu com erro (HTTP ${response.status}).` };
    } catch {
      return { status: 'falha', checkedAt, latencyMs: Date.now() - started, message: 'Não foi possível falar com a Serasa.' };
    } finally {
      clearTimeout(timer);
    }
  },
  nextAction(mode, health) {
    if (mode === 'sem_credencial') return 'Pronto, aguardando credencial: a credencial da Serasa ainda não foi plugada. Até lá, a consulta responde "aguardando credencial".';
    if (mode === 'desligado') return 'Desligado neste ambiente.';
    if (health?.status === 'falha') return 'Confira a credencial da Serasa; nenhuma consulta foi cobrada.';
    if (mode === 'simulador') return 'Simulador local, só para teste.';
    return null;
  },
});
