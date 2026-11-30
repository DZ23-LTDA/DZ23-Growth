import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

const route = {
  id: 'route-1',
  provider: 'meta_whatsapp' as const,
  channelKey: 'phone-1',
  displayName: 'DZ23 Oficial',
  tenantId: 'tenant_1',
  companyId: 'company-1',
  project: 'dz23',
  qdrantCollection: 'dz23_tenant_1_sofia',
  autoReplyEnabled: true,
  businessHours: { timezone: 'America/Sao_Paulo' },
  status: 'active' as const,
  createdAt: '2026-07-04T00:00:00.000Z',
  updatedAt: '2026-07-04T00:00:00.000Z',
};

const evolutionRoute = {
  id: 'route-2',
  provider: 'evolution' as const,
  channelKey: 'loja-teste-instance',
  displayName: 'Loja Teste',
  tenantId: 'tenant_loja',
  companyId: 'company-loja',
  project: 'dz23',
  qdrantCollection: 'dz23_tenant_loja_sofia',
  autoReplyEnabled: true,
  status: 'active' as const,
  createdAt: '2026-07-04T00:00:00.000Z',
  updatedAt: '2026-07-04T00:00:00.000Z',
};

describe('Internal Sofia orchestrator endpoints', () => {
  it('does not register Sofia orchestrator endpoints in production', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'production,test,development',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/route',
      payload: { provider: 'meta_whatsapp', channelKey: 'phone-1' },
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('requires the internal service token', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/route',
      payload: { provider: 'meta_whatsapp', channelKey: 'phone-1' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'INTERNAL_SERVICE_AUTH_REQUIRED' });
    await context.close();
  });

  it('resolves a configured route without leaking secrets', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        sofiaOrchestratorFallbackData: { routes: [route] },
      },
    );
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/route',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: { provider: 'meta_whatsapp', channelKey: 'phone-1' },
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        found: true,
        route: {
          tenantId: 'tenant_1',
          companyId: 'company-1',
          channelKey: 'phone-1',
          displayName: 'DZ23 Oficial',
          project: 'dz23',
          qdrantCollection: 'dz23_tenant_1_sofia',
          autoReplyEnabled: true,
        },
      },
    });
    expect(serialized).not.toContain(internalServiceToken);
    expect(serialized).not.toContain('authorization');
    await context.close();
  });

  it('routes Meta and Evolution channels independently for the same contact', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        sofiaOrchestratorFallbackData: { routes: [route, evolutionRoute] },
      },
    );
    const meta = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/route',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: { provider: 'meta_whatsapp', channelKey: 'phone-1' },
    });
    const evolution = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/route',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: { provider: 'evolution', channelKey: 'loja-teste-instance' },
    });

    expect(meta.statusCode).toBe(200);
    expect(meta.json()).toMatchObject({
      data: {
        found: true,
        route: {
          provider: 'meta_whatsapp',
          tenantId: 'tenant_1',
          project: 'dz23',
        },
      },
    });
    expect(evolution.statusCode).toBe(200);
    expect(evolution.json()).toMatchObject({
      data: {
        found: true,
        route: {
          provider: 'evolution',
          tenantId: 'tenant_loja',
          project: 'dz23',
        },
      },
    });
    await context.close();
  });

  it('returns a controlled not found route for unknown Evolution instances so the caller can queue it', async () => {
    const context = await buildTestApp(
      {
        NODE_ENV: 'test',
        INTERNAL_ROUTES_ENABLED: 'true',
      },
      {
        sofiaOrchestratorFallbackData: { routes: [route, evolutionRoute] },
      },
    );
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/route',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: { provider: 'evolution', channelKey: 'unknown-instance' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ data: { found: false } });
    await context.close();
  });

  it('logs an inbound message and deduplicates subsequent checks', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const payload = {
      tenantId: 'tenant_1',
      companyId: 'company-1',
      project: 'dz23',
      contactWaId: '5561999999999',
      direction: 'in',
      messageId: 'wamid-1',
      messageType: 'text',
      intent: 'sales',
      confidence: 0.91,
      provider: 'meta_whatsapp',
      rawEventHash: 'hash-1',
    };
    const first = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/log',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload,
    });
    const second = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/log',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: { ...payload, checkOnly: true },
    });

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ data: { duplicate: false, log: { messageId: 'wamid-1' } } });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ data: { duplicate: true } });
    await context.close();
  });

  it('queues sensitive messages for human review idempotently', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const payload = {
      tenantId: 'tenant_1',
      companyId: 'company-1',
      project: 'dz23',
      contactWaId: '5561999999999',
      contactName: 'Cliente',
      messageId: 'wamid-cancel',
      messageText: 'Quero cancelar minha assinatura.',
      reason: 'sensitive_intent',
      intent: 'cancelamento',
      confidence: 0.95,
    };
    const first = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/queue',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload,
    });
    const second = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/queue',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload,
    });

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      data: {
        queued: true,
        item: {
          messageId: 'wamid-cancel',
          reason: 'sensitive_intent',
          status: 'pending',
        },
      },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.item.id).toBe(first.json().data.item.id);
    await context.close();
  });

  it('accepts unknown channel errors into the human queue without crashing', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/sofia/queue',
      headers: { 'x-internal-service-token': internalServiceToken },
      payload: {
        tenantId: 'tenant_1',
        project: 'unknown',
        contactWaId: '5561999999999',
        messageId: 'unknown-evolution-message',
        reason: 'error',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: {
        queued: true,
        item: {
          messageId: 'unknown-evolution-message',
          reason: 'error',
        },
      },
    });
    await context.close();
  });
});
