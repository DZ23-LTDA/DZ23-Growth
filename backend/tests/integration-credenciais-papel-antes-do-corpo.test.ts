import { afterEach, describe, expect, it } from 'vitest';

import { accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { HttpMethod } from './helpers/access-members.js';

/*
 * FIX-O8 (item 13, achado da matriz de acesso): nas rotas irmãs da credencial da Focus, o papel (dono/administrador) é
 * conferido ANTES do corpo — quem não pode gravar recebe 403, nunca o 400 da validação do corpo (que vazaria o formato
 * esperado e serviria de oráculo). Dono com corpo errado continua recebendo 400. Dados SINTETICOS.
 */
const ROUTES: Array<{ method: HttpMethod; url: string; bad: Record<string, unknown> }> = [
  { method: 'PUT', url: '/api/integration-connections/resend/credentials', bad: { credentials: { apiKey: 'x' } } },
  { method: 'PUT', url: '/api/integration-connections/smtp/credentials', bad: { credentials: { host: '' } } },
  { method: 'PUT', url: '/api/integration-connections/ollama_cloud/credentials', bad: { credentials: { model: '' } } },
  { method: 'POST', url: '/api/integration-connections/resend/emails', bad: { to: 'nao-e-email' } },
  { method: 'POST', url: '/api/integration-connections/smtp/emails', bad: { to: 'nao-e-email', campoQueNaoExiste: true } },
  { method: 'PUT', url: '/api/integration-connections/deepseek', bad: { apiKey: 'x' } },
];

const fixtures: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!();
});

async function app() {
  const context = await buildTestApp({}, accessTestMemberData() as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  fixtures.push(() => context.close());
  return context.app;
}

describe('FIX-O8 item 13: credenciais de integração — papel antes do corpo', () => {
  it('quem não é dono/administrador recebe 403 com corpo inválido (não 400)', async () => {
    const server = await app();
    const problems: string[] = [];
    for (const route of ROUTES) {
      const response = await sendAs(server, 'vendedor-1', { method: route.method, url: route.url, payload: route.bad });
      if (response.statusCode !== 403 || errorCode(response.body) !== 'INTEGRATION_MANAGEMENT_FORBIDDEN') {
        problems.push(`${route.method} ${route.url} → ${response.statusCode} ${errorCode(response.body) ?? ''}`);
      }
    }
    const test = await sendAs(server, 'vendedor-1', { method: 'POST', url: '/api/integration-connections/smtp/test', payload: { campoQueNaoExiste: true } });
    if (test.statusCode !== 403) problems.push(`POST /api/integration-connections/smtp/test → ${test.statusCode}`);
    expect(problems).toEqual([]);
  });

  it('dono com corpo inválido continua recebendo 400 (o corpo é validado depois do papel)', async () => {
    const server = await app();
    for (const route of ROUTES) {
      const response = await sendAs(server, 'dono-1', { method: route.method, url: route.url, payload: route.bad });
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(400);
    }
  });

  it('sem sessão continua 401 antes de tudo', async () => {
    const server = await app();
    for (const route of ROUTES) {
      const response = await server.inject({ method: route.method, url: route.url, payload: route.bad });
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(401);
    }
  });
});
