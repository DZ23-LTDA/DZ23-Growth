import type { ConfigService } from '../../config/config.service.js';
import type { AppEnv } from '../../config/env.js';

/*
 * Onde a chave de acesso vale: uma lista fechada de endereços exatos, um por superfície (site e Administração Master), sem curinga
 * nem sufixo. A chave é a mesma nos dois, porque o domínio dela (`rpId`) é comum; o pedido feito num endereço só se conclui nele.
 */
export type PasskeyConfig = { rpName: string; rpId: string; origins: { site: string; admin?: string } };
const KEYS = ['NODE_ENV', 'APP_PUBLIC_URL', 'WEBAUTHN_ORIGIN', 'WEBAUTHN_ADMIN_ORIGIN', 'WEBAUTHN_RP_ID'] as const;
export type PasskeyConfigInput = Partial<Pick<AppEnv, (typeof KEYS)[number]>>;

/** `key` diz qual variável corrigir. */
export class PasskeyConfigError extends Error {
  constructor(readonly code: string, readonly key: 'WEBAUTHN_ORIGIN' | 'WEBAUTHN_ADMIN_ORIGIN' | 'WEBAUTHN_RP_ID') {
    super(code);
    this.name = 'PasskeyConfigError';
  }
}

// Endereços em que qualquer um registra um nome: a chave valeria para sites de terceiros. Os navegadores também recusam.
const SECOND_LEVEL = new Set([
  'com', 'net', 'org', 'gov', 'edu', 'mil', 'co', 'ac', 'or', 'ne', 'go', 'art', 'app', 'blog', 'dev', 'eco', 'emp', 'eng', 'far', 'flog', 'imb', 'ind', 'inf', 'jus',
  'leg', 'log', 'med', 'mp', 'ong', 'pro', 'rec', 'srv', 'tec', 'tur', 'tv', 'wiki',
]);
const SHARED_HOSTS = new Set([
  'azurewebsites.net', 'firebaseapp.com', 'fly.dev', 'github.io', 'herokuapp.com', 'lovable.app', 'netlify.app', 'ngrok.app', 'ngrok.io', 'onrender.com', 'pages.dev',
  'run.app', 'vercel.app', 'web.app', 'workers.dev',
]);

function isSharedSuffix(rpId: string): boolean {
  const labels = rpId.split('.');
  if (labels.length < 2 || SHARED_HOSTS.has(rpId)) return true;
  return labels.length === 2 && labels[1]!.length === 2 && SECOND_LEVEL.has(labels[0]!);
}

function exactOrigin(value: string, key: 'WEBAUTHN_ORIGIN' | 'WEBAUTHN_ADMIN_ORIGIN', production: boolean): URL {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Tratado abaixo, com o nome da variável.
  }
  const secure = url?.protocol === 'https:' || (!production && url?.protocol === 'http:' && url.hostname === 'localhost');
  if (!url || !secure || url.origin !== value.replace(/\/$/u, '') || url.hostname.includes('*')
    || (production && (url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || /^[\d.]+$|^\[/u.test(url.hostname)))) {
    throw new PasskeyConfigError(`${key}_INVALID`, key);
  }
  return url;
}

/** Recusa a configuração insegura ao subir, em vez de falhar na cara de quem entra. */
export function resolvePasskeyConfig(config: Pick<ConfigService, 'get'>): PasskeyConfig {
  return passkeyConfigFrom(Object.fromEntries(KEYS.map((key) => [key, config.get(key)])));
}

export function passkeyConfigFrom(input: PasskeyConfigInput): PasskeyConfig {
  const production = input.NODE_ENV === 'production';
  const site = exactOrigin(input.WEBAUTHN_ORIGIN ?? input.APP_PUBLIC_URL ?? '', 'WEBAUTHN_ORIGIN', production);
  const admin = input.WEBAUTHN_ADMIN_ORIGIN ? exactOrigin(input.WEBAUTHN_ADMIN_ORIGIN, 'WEBAUTHN_ADMIN_ORIGIN', production) : undefined;
  const rpId = (input.WEBAUTHN_RP_ID ?? site.hostname).toLowerCase();
  if (production && isSharedSuffix(rpId)) throw new PasskeyConfigError('WEBAUTHN_RP_ID_TOO_BROAD', 'WEBAUTHN_RP_ID');
  for (const [url, key] of [[site, 'WEBAUTHN_ORIGIN'], [admin, 'WEBAUTHN_ADMIN_ORIGIN']] as const) {
    if (url && url.hostname !== rpId && !url.hostname.endsWith(`.${rpId}`)) throw new PasskeyConfigError('WEBAUTHN_RP_ID_ORIGIN_MISMATCH', key);
  }
  if (admin?.origin === site.origin) throw new PasskeyConfigError('WEBAUTHN_ADMIN_ORIGIN_INVALID', 'WEBAUTHN_ADMIN_ORIGIN');
  return { rpName: 'DZ23', rpId, origins: { site: site.origin, ...(admin ? { admin: admin.origin } : {}) } };
}
