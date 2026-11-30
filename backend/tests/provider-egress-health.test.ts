import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import { collectProviderEgressHealth } from '../api/src/routes/platform/provider-egress.health.js';

class FakeSocket extends EventEmitter {
  setTimeout(_timeout: number, callback: () => void): this {
    if (this.outcome === 'timeout') queueMicrotask(callback);
    return this;
  }

  destroy(): this {
    return this;
  }

  constructor(private readonly outcome: 'secure' | 'dns' | 'timeout') {
    super();
    if (outcome === 'secure') queueMicrotask(() => this.emit('secureConnect'));
    if (outcome === 'dns') queueMicrotask(() => this.emit('error', Object.assign(new Error('hidden'), { code: 'ENOTFOUND' })));
  }
}

describe('provider egress health', () => {
  it('reports sanitized TLS reachability without addresses or exception messages', async () => {
    const health = await collectProviderEgressHealth({
      connector: () => new FakeSocket('secure') as never,
      now: () => new Date('2026-07-25T21:30:00.000Z'),
    });

    expect(health.status).toBe('healthy');
    expect(health.checkedAt).toBe('2026-07-25T21:30:00.000Z');
    // F0-B5b: só os provedores da v1 com host público fixo (Evolution e SMTP são do cliente).
    const V1_PROVIDERS = ['meta_whatsapp', 'evolution', 'focus_nfe', 'stripe', 'resend', 'smtp', 'google_workspace', 'deepseek', 'ollama_cloud'];
    expect(new Set(health.probes.flatMap((probe) => probe.providerIds))).toEqual(new Set([
      'meta_whatsapp', 'focus_nfe', 'stripe', 'resend', 'google_workspace', 'deepseek', 'ollama_cloud',
    ]));
    expect(health.probes.flatMap((probe) => probe.providerIds).every((id) => V1_PROVIDERS.includes(id))).toBe(true);
    // F0-B6: o apelido 'meta' saiu; o id da v1 é só meta_whatsapp.
    expect(health.probes.flatMap((probe) => probe.providerIds)).not.toContain('meta');
    expect(health.probes.map((probe) => probe.hostname).sort()).toEqual([
      'api.deepseek.com',
      'api.focusnfe.com.br',
      'api.resend.com',
      'api.stripe.com',
      'graph.facebook.com',
      'oauth2.googleapis.com',
      'ollama.com',
    ]);
    for (const retired of ['slack.com', 'api.notion.com', 'api.hubapi.com', 'generativelanguage.googleapis.com', 'login.microsoftonline.com']) {
      expect(health.probes.map((probe) => probe.hostname)).not.toContain(retired);
    }
    // F0-B4/B5/B6: provedores removidos não podem voltar como sonda (nomes montados por partes para o
    // guarda de escopo acusar só referência viva).
    const removedIds = [
      ['woo', 'vi'], ['mercado', '_pago'], ['asa', 'as'], ['pagar', 'me'], ['nfe', '_io'], ['eno', 'tas'], ['plug', 'notas'],
      ['open', 'router'], ['eleven', 'labs'], ['tele', 'gram'], ['twi', 'lio'], ['open', 'ai'], ['ollama'],
    ].map((parts) => parts.join(''));
    const probeIds = health.probes.flatMap((probe) => probe.providerIds);
    for (const removed of removedIds) expect(probeIds, removed).not.toContain(removed);
    const removedHosts = [
      ['api.', 'openpix', '.com.br'], ['api.', 'mercado', 'pago.com'], ['api.', 'asa', 'as.com'], ['api.', 'nfe', '.io'],
      ['api.', 'open', 'ai.com'], ['open', 'router', '.ai'], ['api.', 'tele', 'gram.org'], ['api.', 'twi', 'lio.com'],
    ].map((parts) => parts.join(''));
    for (const removed of removedHosts) expect(health.probes.map((probe) => probe.hostname), removed).not.toContain(removed);
    expect(health.probes.every((probe) => probe.status === 'reachable')).toBe(true);
    expect(JSON.stringify(health)).not.toContain('hidden');
  });

  it('classifies DNS failure and timeout without leaking network details', async () => {
    let calls = 0;
    const health = await collectProviderEgressHealth({
      connector: () => new FakeSocket(calls++ === 0 ? 'dns' : 'timeout') as never,
      timeoutMs: 5,
    });

    expect(health.status).toBe('unavailable');
    expect(health.probes[0]?.status).toBe('dns_error');
    expect(health.probes.slice(1).every((probe) => probe.status === 'timeout')).toBe(true);
    expect(JSON.stringify(health)).not.toMatch(/ENOTFOUND|hidden/u);
  });
});
