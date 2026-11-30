import { SessionPolicy } from './session.policy.js';

import type { AuthSessionMetadata } from './session.types.js';

export type SessionRequestMetadataInput = {
  ip?: string;
  userAgent?: string;
};

export function sessionMetadataFromRequest(input: SessionRequestMetadataInput): AuthSessionMetadata {
  const userAgent = input.userAgent?.trim();

  return new SessionPolicy().sanitizeMetadata({
    ...(input.ip?.trim() ? { ip: input.ip } : {}),
    ...(userAgent ? { userAgent, deviceName: describeDevice(userAgent) } : {}),
  });
}

function describeDevice(userAgent: string): string {
  const operatingSystem = detectOperatingSystem(userAgent);
  const browser = detectBrowser(userAgent);
  const device = detectDevice(userAgent);

  return [device, browser, operatingSystem].filter(Boolean).join(' · ');
}

function detectDevice(userAgent: string): string {
  if (/ipad|tablet/u.test(userAgent.toLowerCase())) return 'Tablet';
  if (/android|iphone|mobile/u.test(userAgent.toLowerCase())) return 'Celular';
  return 'Computador';
}

function detectBrowser(userAgent: string): string {
  if (/edg\//iu.test(userAgent)) return 'Edge';
  if (/opr\//iu.test(userAgent)) return 'Opera';
  if (/firefox\//iu.test(userAgent)) return 'Firefox';
  if (/chrome\//iu.test(userAgent)) return 'Chrome';
  if (/safari\//iu.test(userAgent)) return 'Safari';
  return 'Navegador';
}

function detectOperatingSystem(userAgent: string): string {
  if (/windows/iu.test(userAgent)) return 'Windows';
  if (/android/iu.test(userAgent)) return 'Android';
  if (/iphone|ipad|ios/iu.test(userAgent)) return 'iOS';
  if (/mac os|macintosh/iu.test(userAgent)) return 'macOS';
  if (/linux/iu.test(userAgent)) return 'Linux';
  return '';
}
