import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

import { frontendApiPublicEndpoints } from '../api/src/contracts/frontend-api.contracts.js';
import { buildTestApp } from './helpers/app.js';

// DEC-54: o app de celular não faz parte da v1. As rotas de autenticação dele
// (login, Google, Apple, renovação e saída com refresh token no corpo) saíram da
// API. Este teste prova que elas respondem 404 e que nenhum contrato as anuncia.
const removedRoutes = [
  '/api/mobile/auth/login',
  '/api/mobile/auth/google',
  '/api/mobile/auth/apple',
  '/api/mobile/auth/refresh',
  '/api/mobile/auth/logout',
] as const;

describe('DEC-54: rotas de autenticação do app de celular removidas', () => {
  it.each(removedRoutes)('POST %s responde 404 ROUTE_NOT_FOUND', async (url) => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method: 'POST',
        url,
        payload: { email: 'pessoa@example.test', password: 'senha-de-teste-longa', sessionId: 'sessao-1', refreshToken: 'r'.repeat(64) },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ success: false, error: { code: 'ROUTE_NOT_FOUND' } });
    } finally {
      await context.close();
    }
  });

  it('nenhum contrato público ou OpenAPI anuncia rota /api/mobile/auth', async () => {
    expect(frontendApiPublicEndpoints.filter((endpoint) => endpoint.path.startsWith('/api/mobile/auth'))).toEqual([]);
    for (const file of ['docs/openapi/dz23-frontend-api.openapi.json', 'docs/openapi/dz23-api-1.0.openapi.json']) {
      const raw = await readFile(join(process.cwd(), file), 'utf8');
      const paths = Object.keys((JSON.parse(raw) as { paths: Record<string, unknown> }).paths);
      expect(paths.filter((path) => path.startsWith('/api/mobile/auth'))).toEqual([]);
    }
  });
});

// F0-E1 (DEC-54, auditoria Qwen da B8): sem app de celular, o registro de token de push do app
// (/api/mobile/push-tokens/current), a tabela mobile_push_tokens e a tabela/esquema de identidade
// Apple saem também. O push do navegador (/api/push/*) continua.
describe('DEC-54: push do app de celular e identidade Apple removidos', () => {
  it.each(['PUT', 'DELETE'] as const)('%s /api/mobile/push-tokens/current responde 404 ROUTE_NOT_FOUND', async (method) => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({
        method,
        url: '/api/mobile/push-tokens/current',
        payload: { token: 'ExponentPushToken[abc123]', platform: 'android' },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ success: false, error: { code: 'ROUTE_NOT_FOUND' } });
    } finally {
      await context.close();
    }
  });

  it('nenhum contrato público ou OpenAPI anuncia rota /api/mobile', async () => {
    expect(frontendApiPublicEndpoints.filter((endpoint) => endpoint.path.startsWith('/api/mobile'))).toEqual([]);
    for (const file of ['docs/openapi/dz23-frontend-api.openapi.json', 'docs/openapi/dz23-api-1.0.openapi.json']) {
      const raw = await readFile(join(process.cwd(), file), 'utf8');
      const paths = Object.keys((JSON.parse(raw) as { paths: Record<string, unknown> }).paths);
      expect(paths.filter((path) => path.startsWith('/api/mobile'))).toEqual([]);
    }
  });

  it('a pasta api/src/auth/apple não existe e nenhum código ativo usa as tabelas removidas', () => {
    expect(existsSync(join(process.cwd(), 'api/src/auth/apple'))).toBe(false);
    // F0-D9b: exceção por CAMINHO exato (relativo a backend/), não por pedaço do nome: um arquivo
    // novo chamado e1-mobile-tables-qualquer.ts em api/src não escapa da varredura. Este teste e os
    // testes da remoção (E1) e da trava dela (E1b) citam as tabelas de propósito.
    const excecoes = new Set([
      'tests/mobile-auth-removed.test.ts',
      'tests/e1-mobile-tables-migration.test.ts',
      'tests/e1-mobile-tables.integration.test.ts',
      'tests/e1b-migration-row-guards.integration.test.ts',
    ]);
    for (const caminho of excecoes) {
      expect(existsSync(join(process.cwd(), caminho)), `exceção aponta para arquivo inexistente: ${caminho}`).toBe(true);
    }
    const hits: string[] = [];
    const walk = (dir: string): void => {
      // withFileTypes: o tipo vem da própria listagem, sem stat-then-read (CodeQL js/file-system-race).
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const name = entry.name;
        const full = join(dir, name);
        if (entry.isDirectory()) {
          if (name === 'node_modules' || name === 'dist') continue;
          walk(full);
        } else if (/\.(ts|mts|mjs|js)$/u.test(name) && !excecoes.has(relative(process.cwd(), full).split(sep).join('/'))) {
          const text = readFileSync(full, 'utf8');
          if (/apple_auth_identities|mobile_push_tokens|appleAuthIdentities|mobilePushTokens|push-tokens/u.test(text)) hits.push(full);
        }
      }
    };
    for (const root of ['api/src', 'scripts', 'tests']) walk(join(process.cwd(), root));
    expect(hits).toEqual([]);
  });
});
