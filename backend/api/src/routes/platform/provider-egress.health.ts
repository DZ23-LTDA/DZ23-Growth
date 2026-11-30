import { connect as tlsConnect } from 'node:tls';

import type { ConnectionOptions, TLSSocket } from 'node:tls';

export type ProviderEgressProbeStatus = 'reachable' | 'dns_error' | 'timeout' | 'tls_error' | 'network_error';

export type ProviderEgressProbe = {
  providerIds: string[];
  hostname: string;
  port: 443;
  status: ProviderEgressProbeStatus;
  latencyMs: number;
};

export type ProviderEgressHealth = {
  status: 'healthy' | 'degraded' | 'unavailable';
  checkedAt: string;
  probes: ProviderEgressProbe[];
};

type SocketLike = Pick<TLSSocket, 'once' | 'setTimeout' | 'destroy'>;
type Connector = (options: ConnectionOptions) => SocketLike;

type ProbeTarget = {
  providerIds: string[];
  hostname: string;
};

const TARGETS: readonly ProbeTarget[] = [
  { providerIds: ['stripe'], hostname: 'api.stripe.com' },
  { providerIds: ['meta_whatsapp'], hostname: 'graph.facebook.com' },
  { providerIds: ['deepseek'], hostname: 'api.deepseek.com' },
  { providerIds: ['ollama_cloud'], hostname: 'ollama.com' },
  { providerIds: ['focus_nfe'], hostname: 'api.focusnfe.com.br' },
  { providerIds: ['resend'], hostname: 'api.resend.com' },
  { providerIds: ['google_workspace'], hostname: 'oauth2.googleapis.com' },
] as const;

export async function collectProviderEgressFor(
  providerId: string,
  options: { connector?: Connector; timeoutMs?: number; now?: () => Date } = {},
): Promise<ProviderEgressHealth> {
  const targets = TARGETS.filter((target) => target.providerIds.includes(providerId));
  if (targets.length === 0) {
    return { status: 'unavailable', checkedAt: (options.now ?? (() => new Date()))().toISOString(), probes: [] };
  }
  return collectTargets(targets, options);
}

export async function collectProviderEgressHealth(options: {
  connector?: Connector;
  timeoutMs?: number;
  now?: () => Date;
} = {}): Promise<ProviderEgressHealth> {
  return collectTargets(TARGETS, options);
}

async function collectTargets(targets: readonly ProbeTarget[], options: {
  connector?: Connector;
  timeoutMs?: number;
  now?: () => Date;
}): Promise<ProviderEgressHealth> {
  const connector = options.connector ?? ((connectionOptions) => tlsConnect(connectionOptions));
  const timeoutMs = options.timeoutMs ?? 2_500;
  const now = options.now ?? (() => new Date());
  const probes = await Promise.all(targets.map((target) => probeTarget(target, connector, timeoutMs)));
  const reachable = probes.filter((probe) => probe.status === 'reachable').length;
  return {
    status: reachable === probes.length ? 'healthy' : reachable === 0 ? 'unavailable' : 'degraded',
    checkedAt: now().toISOString(),
    probes,
  };
}

async function probeTarget(target: ProbeTarget, connector: Connector, timeoutMs: number): Promise<ProviderEgressProbe> {
  const startedAt = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status: ProviderEgressProbeStatus, socket?: SocketLike) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resolve({
        providerIds: [...target.providerIds],
        hostname: target.hostname,
        port: 443,
        status,
        latencyMs: Math.max(Math.round(performance.now() - startedAt), 0),
      });
    };

    let socket: SocketLike;
    try {
      socket = connector({
        host: target.hostname,
        port: 443,
        servername: target.hostname,
        rejectUnauthorized: true,
      });
    } catch (error) {
      finish(classifyNetworkError(error));
      return;
    }
    socket.once('secureConnect', () => finish('reachable', socket));
    socket.once('error', (error) => finish(classifyNetworkError(error), socket));
    socket.setTimeout(timeoutMs, () => finish('timeout', socket));
  });
}

function classifyNetworkError(error: unknown): ProviderEgressProbeStatus {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_error';
  if (code.startsWith('CERT_') || code.startsWith('ERR_TLS_') || code.includes('SSL')) return 'tls_error';
  return 'network_error';
}
