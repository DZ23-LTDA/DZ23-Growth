import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { loadChildProcessEnvironment, loadEnv } from '../api/src/config/env.js';
import { validateEnvExamples } from '../scripts/validate-env-examples.js';
import { validEnv } from './helpers/env.js';

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const fullPath = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(fullPath) : [fullPath];
  }));

  return files.flat();
}

describe('ConfigService', () => {
  it('accepts a valid environment contract', () => {
    const config = ConfigService.fromEnv(validEnv());

    expect(config.get('NODE_ENV')).toBe('test');
    expect(config.get('DATABASE_POOL_MAX')).toBe(3);
    expect(config.get('DATABASE_SSL')).toBe(false);
  });

  it('rejects missing required variables', () => {
    expect(() => ConfigService.fromEnv({})).toThrow();
  });

  it('rejects empty secrets', () => {
    expect(() => ConfigService.fromEnv(validEnv({ JWT_SECRET: '' }))).toThrow();
    expect(() => ConfigService.fromEnv(validEnv({ MINIO_SECRET_KEY: '' }))).toThrow();
  });

  it('keeps temporary legacy aliases available', () => {
    const config = ConfigService.fromEnv(validEnv());

    expect(config.get('MINIO_ENDPOINT')).toBe(config.get('MINIO_INTERNAL_ENDPOINT'));
    expect(config.get('QDRANT_URL')).toBe(config.get('QDRANT_INTERNAL_URL'));
    expect(config.get('EVOLUTION_URL')).toBe(config.get('EVOLUTION_INTERNAL_URL'));
  });

  it('accepts EVOLUTION_API_URL as the operator-facing Evolution URL alias', () => {
    const source = validEnv({
      EVOLUTION_URL: undefined,
      EVOLUTION_API_URL: 'https://evolution.dz23.com.br',
    });
    const config = ConfigService.fromEnv(source);

    expect(config.get('EVOLUTION_URL')).toBe('https://evolution.dz23.com.br');
    expect(config.get('EVOLUTION_API_URL')).toBe('https://evolution.dz23.com.br');
  });

  it('does not read process.env outside the allowed env loader', async () => {
    const sourceFiles = await filesUnder('api/src');
    const offenders: string[] = [];

    for (const file of sourceFiles.filter((item) => item.endsWith('.ts'))) {
      const contents = await readFile(file, 'utf8');
      if (contents.includes('process.env') && file.replace(/\\/gu, '/') !== 'api/src/config/env.ts') {
        offenders.push(file);
      }
    }

    expect(offenders).toEqual([]);
  }, 60000);

  it('validates all env example files', async () => {
    await expect(validateEnvExamples()).resolves.toEqual([]);
  });

  it('loadEnv uses the same validation path as ConfigService', () => {
    expect(loadEnv(validEnv()).SERVICE_NAME).toBe(ConfigService.fromEnv(validEnv()).get('SERVICE_NAME'));
  });

  it('passes only operational allowlisted values to child processes', () => {
    expect(loadChildProcessEnvironment({
      PATH: '/usr/local/bin:/usr/bin',
      LANG: 'pt_BR.UTF-8',
      JWT_SECRET: 'must-not-propagate',
      DATABASE_URL: 'postgresql://must-not-propagate',
    })).toEqual({ PATH: '/usr/local/bin:/usr/bin', LANG: 'pt_BR.UTF-8' });
  });
});
