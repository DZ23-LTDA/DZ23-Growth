import { describe, expect, it } from 'vitest';

import {
  inspectLine,
  isAllowedPlaceholder,
  scanForSecrets,
  shouldIgnorePath,
  shouldScanFile,
} from '../scripts/check-secrets.js';

describe('versioned secrets scanner', () => {
  it('allows placeholder values', () => {
    expect(isAllowedPlaceholder('placeholder-jwt-secret-at-least-32-chars')).toBe(true);
    expect(isAllowedPlaceholder('replace-with-real-value')).toBe(true);
  });

  it('blocks private keys', () => {
    const privateKeyHeader = `-----BEGIN ${'PRIVATE KEY'}-----`;

    expect(inspectLine('file.env', privateKeyHeader, 0)).toEqual([
      expect.objectContaining({ rule: 'private-key' }),
    ]);
  });

  it('blocks hardcoded JWT-like tokens', () => {
    const token = `eyJabc${'.'}def${'.'}ghi`;
    const findings = inspectLine('file.ts', `const token = "${token}"`, 0);

    expect(findings).toEqual([
      expect.objectContaining({ rule: 'jwt-token' }),
    ]);
  });

  it('blocks known token prefixes', () => {
    const token = `ghp_${'abcdefghijklmnopqrstuvwxyz123456'}`;
    const findings = inspectLine('file.ts', `const token = "${token}"`, 0);

    expect(findings).toEqual([
      expect.objectContaining({ rule: 'known-token' }),
    ]);
  });

  it('blocks sensitive env assignments with real-looking values', () => {
    const findings = inspectLine('file.env', `PASSWORD=${'real-password-value'}`, 0);

    expect(findings).toEqual([
      expect.objectContaining({ rule: 'sensitive-assignment' }),
    ]);
  });

  it('allows sensitive env assignments with placeholders', () => {
    expect(inspectLine('file.env', 'JWT_SECRET=placeholder-jwt-secret-at-least-32-chars', 0)).toEqual([]);
  });

  it('allows non-secret JWT metadata assignments', () => {
    expect(inspectLine('file.env', 'JWT_ISSUER=dz23-auth-local', 0)).toEqual([]);
    expect(inspectLine('file.env', 'JWT_AUDIENCE=dz23-api-local', 0)).toEqual([]);
    expect(inspectLine('file.env', 'JWT_ALLOWED_ALGORITHMS=HS256', 0)).toEqual([]);
    expect(inspectLine('file.env', 'JWT_CLOCK_TOLERANCE_SECONDS=30', 0)).toEqual([]);
  });

  it('blocks URL passwords that are not placeholders', () => {
    const prefix = 'DATABASE_URL=postgresql://user:';
    const suffix = '@localhost:5432/dz23';
    const url = `${prefix}${'real-password'}${suffix}`;
    const findings = inspectLine('file.env', url, 0);

    expect(findings).toEqual([
      expect.objectContaining({ rule: 'url-password' }),
    ]);
  });

  it('ignores generated and dependency paths', () => {
    expect(shouldIgnorePath('backend/node_modules/package/index.js')).toBe(true);
    expect(shouldIgnorePath('backend/dist/api/main.js')).toBe(true);
    expect(shouldIgnorePath('backend/api/src/app.ts')).toBe(false);
  });

  it('scans only supported file types', () => {
    expect(shouldScanFile('backend/api/src/app.ts')).toBe(true);
    expect(shouldScanFile('backend/.env.example')).toBe(true);
    expect(shouldScanFile('backend/logo.png')).toBe(false);
  });

  it('finds no secrets in current versioned backend files', async () => {
    await expect(scanForSecrets()).resolves.toEqual([]);
  });
});
