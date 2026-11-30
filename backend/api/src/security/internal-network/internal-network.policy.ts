import { isIP } from 'node:net';

import type { FastifyRequest } from 'fastify';
import type { ConfigService } from '../../config/config.service.js';
import type {
  InternalNetworkPolicyConfig,
  InternalNetworkSource,
  InternalNetworkValidationResult,
} from './internal-network.types.js';

const localIps = ['127.0.0.1', '::1'];
const localCidrs = ['127.0.0.0/8', '::1/128'];

export class InternalNetworkPolicy {
  constructor(private readonly config: InternalNetworkPolicyConfig) {}

  static fromConfig(config: ConfigService): InternalNetworkPolicy {
    const allowedIps = config.get('INTERNAL_ROUTES_ALLOWED_IPS');
    const allowedCidrs = config.get('INTERNAL_ROUTES_ALLOWED_CIDRS');
    const environment = config.get('NODE_ENV');
    const explicitAllowlistConfigured = allowedIps.length > 0 || allowedCidrs.length > 0;

    return new InternalNetworkPolicy({
      environment,
      allowedIps: environment === 'production' ? allowedIps : [...new Set([...allowedIps, ...localIps])],
      allowedCidrs: environment === 'production' ? allowedCidrs : [...new Set([...allowedCidrs, ...localCidrs])],
      explicitAllowlistConfigured,
      trustProxyHeaders: config.get('INTERNAL_TRUST_PROXY_HEADERS'),
      trustedProxyCidrs: config.get('INTERNAL_TRUSTED_PROXY_CIDRS'),
    });
  }

  validateRequest(request: FastifyRequest): InternalNetworkValidationResult {
    const source = this.extractClientIp(request);
    if (!source) {
      return {
        valid: false,
        errorCode: 'INTERNAL_NETWORK_INVALID_IP',
      };
    }

    if (this.config.environment === 'production' && !this.config.explicitAllowlistConfigured) {
      return {
        valid: false,
        errorCode: 'INTERNAL_NETWORK_FORBIDDEN',
      };
    }

    if (this.isAllowedIp(source.ip) || this.isAllowedCidr(source.ip)) {
      return {
        valid: true,
        source,
      };
    }

    return {
      valid: false,
      errorCode: 'INTERNAL_NETWORK_FORBIDDEN',
    };
  }

  extractClientIp(request: FastifyRequest): InternalNetworkSource | undefined {
    const remoteIp = normalizeIp(request.raw.socket.remoteAddress ?? request.ip);
    if (!remoteIp) {
      return undefined;
    }

    const forwardedFor = firstForwardedFor(request.headers['x-forwarded-for']);
    const trustedProxy = this.isTrustedProxy(remoteIp);

    if (this.config.trustProxyHeaders && forwardedFor) {
      if (!trustedProxy) {
        return {
          ip: remoteIp,
          remoteIp,
          trustedProxy: false,
          forwardedForUsed: false,
        };
      }

      const forwardedIp = normalizeIp(forwardedFor);
      if (!forwardedIp) {
        return undefined;
      }

      return {
        ip: forwardedIp,
        remoteIp,
        trustedProxy: true,
        forwardedForUsed: true,
      };
    }

    return {
      ip: remoteIp,
      remoteIp,
      trustedProxy,
      forwardedForUsed: false,
    };
  }

  isAllowedIp(ip: string): boolean {
    return this.config.allowedIps.some((allowedIp) => normalizeIp(allowedIp) === ip);
  }

  isAllowedCidr(ip: string): boolean {
    return this.config.allowedCidrs.some((cidr) => ipInCidr(ip, cidr));
  }

  isTrustedProxy(ip: string): boolean {
    return this.config.trustedProxyCidrs.some((cidr) => ipInCidr(ip, cidr));
  }
}

function firstForwardedFor(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') {
    return undefined;
  }

  return raw.split(',')[0]?.trim();
}

function normalizeIp(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  const normalized = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;

  return isIP(normalized) ? normalized : undefined;
}

function ipInCidr(ip: string, cidr: string): boolean {
  const [range, prefixText] = cidr.split('/');
  const normalizedRange = normalizeIp(range);
  const prefix = Number(prefixText);

  if (!normalizedRange || !Number.isInteger(prefix)) {
    return false;
  }

  const family = isIP(ip);
  if (!family || family !== isIP(normalizedRange)) {
    return false;
  }

  const bits = family === 4 ? 32 : 128;
  if (prefix < 0 || prefix > bits) {
    return false;
  }

  const ipNumber = family === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
  const rangeNumber = family === 4 ? ipv4ToBigInt(normalizedRange) : ipv6ToBigInt(normalizedRange);
  const hostBits = BigInt(bits - prefix);
  const mask = prefix === 0 ? 0n : ((1n << BigInt(bits)) - 1n) ^ ((1n << hostBits) - 1n);

  return (ipNumber & mask) === (rangeNumber & mask);
}

function ipv4ToBigInt(ip: string): bigint {
  return ip.split('.').reduce((value, octet) => (value << 8n) + BigInt(Number(octet)), 0n);
}

function ipv6ToBigInt(ip: string): bigint {
  const [left, right = ''] = ip.split('::');
  const leftParts = left ? left.split(':') : [];
  const rightParts = right ? right.split(':') : [];
  const missing = 8 - leftParts.length - rightParts.length;
  const parts = [
    ...leftParts,
    ...Array.from({ length: Math.max(missing, 0) }, () => '0'),
    ...rightParts,
  ];

  return parts.reduce((value, part) => (value << 16n) + BigInt(parseInt(part || '0', 16)), 0n);
}
