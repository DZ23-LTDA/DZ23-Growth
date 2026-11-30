import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  formatProductionImageCheckResult,
  runProductionImageCheck,
} from '../scripts/check-production-image.js';

describe('production image check', () => {
  it('passes for the current built production artifact set', async () => {
    const result = await runProductionImageCheck({
      env: {
        IMAGE_SIZE_BYTES: String(180 * 1024 * 1024),
      },
      now: new Date('2026-07-02T12:00:00.000Z'),
    });

    expect(result.ok).toBe(true);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: 'OK', code: 'ENTRYPOINT_PRESENT' }),
      expect.objectContaining({ level: 'OK', code: 'DOCKER_NON_ROOT_USER' }),
      expect.objectContaining({ level: 'OK', code: 'DOCKER_BUILD_SHA_ARG' }),
      expect.objectContaining({ level: 'OK', code: 'DOCKER_BUILD_SHA_ENV' }),
      expect.objectContaining({ level: 'OK', code: 'DOCKER_VERIFIER_NODE_22' }),
      expect.objectContaining({ level: 'OK', code: 'DOCKER_VERIFIER_OPTIONAL_DEPS' }),
      expect.objectContaining({ level: 'OK', code: 'DOCKER_VERIFIER_NON_ROOT_USER' }),
      expect.objectContaining({ level: 'OK', code: 'DOCKER_VERIFIER_ENTRYPOINT' }),
      expect.objectContaining({ level: 'OK', code: 'INTERNAL_SOFIA_ROUTES_PRODUCTION_ALLOWLISTED' }),
      expect.objectContaining({ level: 'OK', code: 'IMAGE_SIZE_OK' }),
    ]));
  });

  it('reports a blocker when dist is missing', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'dz23-production-image-'));
    await mkdir(resolve(fixture, 'api', 'src', 'database', 'migration', 'scripts'), { recursive: true });
    await mkdir(resolve(fixture, 'api', 'src', 'plugins'), { recursive: true });
    await mkdir(resolve(fixture, 'api', 'src', 'routes'), { recursive: true });

    const packageJson = await readFile(resolve(process.cwd(), 'package.json'), 'utf8');
    const dockerfile = await readFile(resolve(process.cwd(), 'Dockerfile'), 'utf8');
    const dockerignore = await readFile(resolve(process.cwd(), '.dockerignore'), 'utf8');
    const productionEnv = await readFile(resolve(process.cwd(), '.env.production.example'), 'utf8');
    const internalRoutes = await readFile(resolve(process.cwd(), 'api', 'src', 'plugins', 'internal-routes.ts'), 'utf8');
    const systemRoutes = await readFile(resolve(process.cwd(), 'api', 'src', 'routes', 'system.ts'), 'utf8');

    await writeFile(resolve(fixture, 'package.json'), packageJson);
    await writeFile(resolve(fixture, 'Dockerfile'), dockerfile);
    await writeFile(resolve(fixture, '.dockerignore'), dockerignore);
    await writeFile(resolve(fixture, '.env.production.example'), productionEnv);
    await writeFile(resolve(fixture, 'api', 'src', 'plugins', 'internal-routes.ts'), internalRoutes);
    await writeFile(resolve(fixture, 'api', 'src', 'routes', 'system.ts'), systemRoutes);
    await writeFile(resolve(fixture, 'api', 'src', 'database', 'migration', 'scripts', '0001_fixture.sql'), '-- fixture');

    const result = await runProductionImageCheck({ cwd: fixture });

    expect(result.ok).toBe(false);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        level: 'BLOCKER',
        code: 'DIST_MISSING',
      }),
    ]));
  });

  it('allows production runtime checks without Dockerfile metadata', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'dz23-production-image-runtime-'));
    await mkdir(resolve(fixture, 'dist', 'api', 'src'), { recursive: true });
    await mkdir(resolve(fixture, 'docs'), { recursive: true });
    await mkdir(resolve(fixture, 'api', 'src', 'database', 'migration', 'scripts'), { recursive: true });
    await mkdir(resolve(fixture, 'api', 'src', 'plugins'), { recursive: true });
    await mkdir(resolve(fixture, 'api', 'src', 'routes'), { recursive: true });

    const packageJson = await readFile(resolve(process.cwd(), 'package.json'), 'utf8');
    const productionEnv = await readFile(resolve(process.cwd(), '.env.production.example'), 'utf8');
    const internalRoutes = await readFile(resolve(process.cwd(), 'api', 'src', 'plugins', 'internal-routes.ts'), 'utf8');
    const systemRoutes = await readFile(resolve(process.cwd(), 'api', 'src', 'routes', 'system.ts'), 'utf8');

    await writeFile(resolve(fixture, 'package.json'), packageJson);
    await writeFile(resolve(fixture, '.env.production.example'), productionEnv);
    await writeFile(resolve(fixture, 'dist', 'api', 'src', 'main.js'), 'export {};');
    await writeFile(resolve(fixture, 'api', 'src', 'plugins', 'internal-routes.ts'), internalRoutes);
    await writeFile(resolve(fixture, 'api', 'src', 'routes', 'system.ts'), systemRoutes);
    await writeFile(resolve(fixture, 'api', 'src', 'database', 'migration', 'scripts', '20260702000000_fixture.sql'), '-- fixture');

    const result = await runProductionImageCheck({ cwd: fixture });

    expect(result.ok).toBe(true);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        level: 'OK',
        code: 'DOCKERFILE_RUNTIME_OPTIONAL',
      }),
    ]));
  });

  it('does not print secret values in formatted output', async () => {
    const secret = 'NeverPrintProductionImageSecret';
    const result = await runProductionImageCheck({
      env: {
        IMAGE_SIZE_BYTES: String(180 * 1024 * 1024),
        JWT_SECRET: secret,
      },
    });

    expect(formatProductionImageCheckResult(result)).not.toContain(secret);
  });
});
