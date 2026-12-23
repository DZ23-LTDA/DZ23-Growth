import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  deliverDeveloperWebhook,
  DeveloperWebhookDeliveryError,
} from '../api/src/developer/index.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';

const now = new Date('2026-07-25T20:00:00.000Z');

describe('developer webhook delivery', () => {
  const publicHost = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) as never;

  it('performs a real signed HTTPS request and returns the provider result', async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const body = String(init?.body);
      const expected = createHmac('sha256', 'whsec_test').update(`${now.toISOString()}.${body}`).digest('hex');
      expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
      expect(new Headers(init?.headers).get('x-dz23-signature')).toBe(`sha256=${expected}`);
      expect(new Headers(init?.headers).get('x-dz23-event')).toBe('contact.created');
      return new Response(' { "accepted": true }\n', { status: 202 });
    });
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23',
      secret: 'whsec_test',
      event: 'contact.created',
      payload: { id: 'event-1' },
      timeoutMs: 1_000,
      deliveryId: 'delivery-1',
      fetcher: fetcher as typeof fetch,
      resolveHost: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) as never,
      now: () => now,
    });

    expect(fetcher).toHaveBeenCalledOnce();
    // F7-B5: os ids para quem recebe descartar repetido.
    const sent = new Headers(fetcher.mock.calls[0]![1]?.headers);
    expect([sent.get('x-dz23-event-id'), sent.get('x-dz23-delivery-id'), sent.get('x-dz23-timestamp')]).toEqual(['event-1', 'delivery-1', now.toISOString()]);
    expect(result).toMatchObject({ ok: true, status: 202, responseSnippet: '{ "accepted": true }' });
  });

  it.each(['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.2', '::1'])(
    'blocks private destination %s before fetch',
    async (address) => {
      const fetcher = vi.fn();
      await expect(deliverDeveloperWebhook({
        url: `https://${address.includes(':') ? `[${address}]` : address}/hook`,
        secret: 'whsec_test',
        event: 'contact.created',
        payload: {},
        timeoutMs: 1_000,
        fetcher: fetcher as typeof fetch,
      })).rejects.toBeInstanceOf(DeveloperWebhookDeliveryError);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  // F0-B6: IPv4 embutido em IPv6 e faixas de tradução (mesma regra de ip-address-policy.ts).
  it.each([
    ['100.64.1.1', 4], ['::ffff:a00:1', 6], ['::ffff:0:a00:1', 6], ['::a00:1', 6],
    ['64:ff9b::a00:1', 6], ['2002:c0a8:101::1', 6], ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 6],
  ] as const)('blocks a public hostname resolving to %s', async (address, family) => {
    const fetcher = vi.fn();
    await expect(deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23',
      secret: 'whsec_test',
      event: 'contact.created',
      payload: {},
      timeoutMs: 1_000,
      fetcher: fetcher as typeof fetch,
      resolveHost: vi.fn(async () => [{ address, family }]) as never,
    })).rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_DESTINATION_BLOCKED' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('blocks a public hostname when DNS resolves to a private address', async () => {
    await expect(deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23',
      secret: 'whsec_test',
      event: 'contact.created',
      payload: {},
      timeoutMs: 1_000,
      fetcher: vi.fn() as typeof fetch,
      resolveHost: vi.fn(async () => [{ address: '172.16.0.2', family: 4 }]) as never,
    })).rejects.toMatchObject({ code: 'DEVELOPER_WEBHOOK_DESTINATION_BLOCKED' });
  });

  it('reports provider failures without fabricating acceptance or leaking the error', async () => {
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23',
      secret: 'whsec_test',
      event: 'contact.created',
      payload: {},
      timeoutMs: 1_000,
      fetcher: vi.fn(async () => { throw new Error('secret internal network detail'); }) as typeof fetch,
      resolveHost: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) as never,
    });

    expect(result).toMatchObject({ ok: false, status: 0, responseSnippet: 'delivery_failed' });
    expect(JSON.stringify(result)).not.toContain('internal network detail');
  });

  it('fails fast and cancels when Content-Length exceeds the response limit', async () => {
    let cancelled = false;
    const responseBody = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23', secret: 'whsec_test', event: 'contact.created', payload: {}, timeoutMs: 1_000,
      fetcher: vi.fn(async () => new Response(responseBody, { headers: { 'content-length': '9000' } })) as typeof fetch,
      resolveHost: publicHost,
    });
    expect(result).toMatchObject({ ok: true, status: 200, responseSnippet: 'response_body_too_large' });
    expect(cancelled).toBe(true);
  });

  it.each([undefined, '1'])('cancels an oversized stream with Content-Length %s', async (contentLength) => {
    let cancelled = false;
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8 * 1024));
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() { cancelled = true; },
    });
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23', secret: 'whsec_test', event: 'contact.created', payload: {}, timeoutMs: 1_000,
      fetcher: vi.fn(async () => new Response(responseBody, { headers: contentLength ? { 'content-length': contentLength } : undefined })) as typeof fetch,
      resolveHost: publicHost,
    });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(result.responseSnippet).toContain('response_body_truncated');
    expect(cancelled).toBe(true);
  });

  it('decodes split UTF-8 and keeps snippet sanitization', async () => {
    const bytes = new TextEncoder().encode('aceito ✅\ncom\tcontrole');
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 8));
        controller.enqueue(bytes.slice(8));
        controller.close();
      },
    });
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23', secret: 'whsec_test', event: 'contact.created', payload: {}, timeoutMs: 1_000,
      fetcher: vi.fn(async () => new Response(responseBody, { status: 202 })) as typeof fetch,
      resolveHost: publicHost,
    });
    expect(result).toMatchObject({ ok: true, status: 202, responseSnippet: 'aceito ✅ com controle' });
  });

  it('reports timeout while consuming the response body', async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
      },
    })));
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23', secret: 'whsec_test', event: 'contact.created', payload: {}, timeoutMs: 5,
      fetcher: fetcher as typeof fetch, resolveHost: publicHost,
    });
    expect(result).toMatchObject({ ok: false, status: 0, responseSnippet: 'delivery_timeout' });
  });

  it('bounds a streamed provider response before sanitizing the snippet', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(5_000).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23', secret: 'whsec_test', event: 'contact.created', payload: {}, timeoutMs: 1_000,
      fetcher: vi.fn(async () => new Response(body, { status: 202 })) as typeof fetch,
      resolveHost: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) as never,
    });

    expect(result).toMatchObject({ ok: true, status: 202 });
    expect(result.responseSnippet).toHaveLength(500);
    expect(cancelled).toBe(true);
  });

  it('does not read a response body whose declared size exceeds the limit', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([65]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23', secret: 'whsec_test', event: 'contact.created', payload: {}, timeoutMs: 1_000,
      fetcher: vi.fn(async () => new Response(body, { status: 202, headers: { 'content-length': '65536' } })) as typeof fetch,
      resolveHost: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) as never,
    });

    expect(result.responseSnippet).toBe('response_body_too_large');
    expect(cancelled).toBe(true);
  });

  it('accepts a response body exactly at the bounded limit without marking it truncated', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8 * 1024).fill(65));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await deliverDeveloperWebhook({
      url: 'https://hooks.example.com/dz23', secret: 'whsec_test', event: 'contact.created', payload: {}, timeoutMs: 1_000,
      fetcher: vi.fn(async () => new Response(body, { status: 202 })) as typeof fetch,
      resolveHost: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) as never,
    });

    expect(result.responseSnippet).toBe('A'.repeat(500));
    expect(cancelled).toBe(false);
  });

  it('binds encrypted webhook credentials to tenant and company scope', () => {
    const crypto = new IntegrationCredentialCrypto({
      secret: 'developer-webhook-test-encryption-secret-32-bytes',
      keyId: 'developer-webhook-v1',
    });
    const owner = { tenantId: 'tenant-a', companyId: 'company-a', providerId: 'developer-webhook', connectionId: 'digest-1' };
    const envelope = crypto.encrypt('whsec_owner_only', owner);

    expect(crypto.decrypt(envelope, owner)).toBe('whsec_owner_only');
    expect(() => crypto.decrypt(envelope, { ...owner, companyId: 'company-b' })).toThrow();
    expect(JSON.stringify(envelope)).not.toContain('whsec_owner_only');
  });
});
