import { describe, expect, it } from 'vitest';

import {
  buildEvolutionConfigStatus,
  buildMetaConfigStatus,
  parseEvolutionConnectionState,
  parseEvolutionWebhookStatus,
  runSofiaWhatsAppDiagnostics,
} from '../scripts/sofia-whatsapp-diagnostics.js';

describe('Sofia WhatsApp diagnostics script', () => {
  it('refuses to report routes as missing without an explicit tenant and company RLS scope', async () => {
    const client = { connect: async () => undefined, end: async () => undefined, query: async () => ({ rows: [] }) };
    await expect(runSofiaWhatsAppDiagnostics({
      args: ['--provider', 'evolution'],
      env: {},
      client,
    })).rejects.toMatchObject({ code: 'SOFIA_DIAGNOSTICS_SCOPE_REQUIRED' });
  });

  it('parses Evolution connection status from production-shaped fixtures', () => {
    expect(parseEvolutionConnectionState({ instance: { state: 'open' } })).toBe('open');
    expect(parseEvolutionConnectionState({ state: 'connecting' })).toBe('connecting');
    expect(parseEvolutionConnectionState({ instance: { state: 'closed-with-secret-token' } })).toBe('unknown');
  });

  it('parses Evolution webhook readiness without exposing the secret value', () => {
    const result = parseEvolutionWebhookStatus({
      webhook: {
        enabled: true,
        url: 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp',
        headers: {
          'x-dz23-webhook-secret': 'fixture-webhook-secret-value',
        },
        events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'],
      },
    }, 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp');

    expect(result).toEqual({
      checked: true,
      configured: true,
      enabled: true,
      expectedUrlConfigured: true,
      headerSecretConfigured: true,
      eventsConfigured: true,
    });
    expect(JSON.stringify(result)).not.toContain('fixture-webhook-secret-value');
  });

  it('fails Evolution webhook readiness closed for disabled or wrong native callback fixtures', () => {
    expect(parseEvolutionWebhookStatus({
      webhook: {
        enabled: false,
        url: 'https://legacy.dz23.com.br/webhook/legacy',
        headers: { 'x-dz23-webhook-secret': 'present-but-not-printed' },
        events: ['MESSAGES_UPSERT'],
      },
    }, 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp')).toMatchObject({
      configured: false,
      enabled: false,
      expectedUrlConfigured: false,
      headerSecretConfigured: true,
      eventsConfigured: false,
    });
  });

  it('classifies provider env readiness from placeholders without leaking values', () => {
    const meta = buildMetaConfigStatus({
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-token',
      WHATSAPP_PHONE_NUMBER_ID: '1167919029742128',
      WHATSAPP_BUSINESS_ACCOUNT_ID: '987654321',
      WHATSAPP_VERIFY_TOKEN: 'verify-token-value',
      WHATSAPP_APP_SECRET: 'app-secret-value',
    });
    const evolution = buildEvolutionConfigStatus({
      EVOLUTION_URL: 'https://evolution.dz23.com.br',
      EVOLUTION_API_KEY: 'evolution-secret-value',
      EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
      EVOLUTION_WEBHOOK_SECRET: 'evolution-webhook-secret',
    });

    expect(meta).toMatchObject({
      configured: false,
      status: 'partial',
      required: {
        accessToken: false,
        phoneNumberId: true,
        businessAccountId: true,
        verifyToken: true,
      },
    });
    expect(evolution).toMatchObject({
      configured: true,
      status: 'configured',
      required: {
        apiUrl: true,
        apiKey: true,
        instanceDefault: true,
      },
      optional: {
        webhookSecret: true,
      },
    });
    expect(JSON.stringify({ meta, evolution })).not.toMatch(/verify-token-value|app-secret-value|evolution-secret-value|evolution-webhook-secret/u);
  });

  it('reports Evolution connecting state as a QR/pairing operational blocker', async () => {
    const client = {
      async connect() {},
      async end() {},
      async query<T>(sql: string, params?: unknown[]) {
        if (sql.includes('FROM channel_routing')) {
          return {
            rows: [{
              provider: 'evolution',
              channel_key: 'dz23-default',
              tenant_id: 'tenant_1',
              company_id: 'company_1',
              project: 'dz23',
              auto_reply_enabled: true,
              status: 'active',
              updated_at: new Date('2026-07-15T00:00:00.000Z'),
            }] as T[],
          };
        }

        if (sql.includes('FROM sofia_conversation_log') && params?.[2] === 'in') {
          return {
            rows: [{
              direction: 'in',
              status: 'received',
              message_type: 'text',
              created_at: new Date('2026-07-15T00:01:00.000Z'),
            }] as T[],
          };
        }

        if (sql.includes('FROM sofia_conversation_log') && params?.[2] === 'out') {
          return {
            rows: [{
              direction: 'out',
              status: 'answered',
              message_type: 'text',
              created_at: new Date('2026-07-15T00:02:00.000Z'),
            }] as T[],
          };
        }

        return { rows: [] as T[] };
      },
    };
    const fetchImpl = async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/instance/connectionState/')) {
        return new Response(JSON.stringify({ instance: { state: 'connecting' } }), { status: 200 });
      }

      return new Response(JSON.stringify({
        webhook: {
          enabled: true,
          url: 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp',
          headers: { 'x-dz23-webhook-secret': 'present-but-not-printed' },
          events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'],
        },
      }), { status: 200 });
    };

    const result = await runSofiaWhatsAppDiagnostics({
      args: ['--provider', 'evolution', '--channel-key', 'dz23-default', '--tenant-id', 'tenant_1', '--company-id', 'company_1'],
      env: {
        API_PUBLIC_URL: 'https://api.dz23.com.br',
        EVOLUTION_URL: 'https://evolution.dz23.com.br',
        EVOLUTION_API_KEY: 'evolution-secret-value',
        EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
        EVOLUTION_WEBHOOK_SECRET: 'evolution-webhook-secret',
      },
      client,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.providers[0]).toMatchObject({
      provider: 'evolution',
      instanceOpen: {
        checked: true,
        open: false,
        state: 'connecting',
        errorCode: 'EVOLUTION_QR_PAIRING_REQUIRED',
        operationalBlocker: expect.stringContaining('QR'),
        qrPairingRequired: true,
        operatorAction: 'scan_qr_or_complete_pairing',
      },
      route: {
        found: true,
        companyScoped: true,
        autoReplyEnabled: true,
      },
    });
    expect(result.providers[0]?.nextChecks).toContain('scan the Evolution QR code or complete pairing, then rerun after connectionState=open');
    expect(JSON.stringify(result)).not.toMatch(/evolution-secret-value|evolution-webhook-secret|present-but-not-printed/u);
  });

  it('reports Evolution closed state as reconnect or QR pairing required', async () => {
    const client = {
      async connect() {},
      async end() {},
      async query<T>(sql: string, params?: unknown[]) {
        if (sql.includes('FROM channel_routing')) {
          return {
            rows: [{
              provider: 'evolution',
              channel_key: 'dz23-default',
              tenant_id: 'tenant_1',
              company_id: 'company_1',
              project: 'dz23',
              auto_reply_enabled: true,
              status: 'active',
              updated_at: new Date('2026-07-15T00:00:00.000Z'),
            }] as T[],
          };
        }

        if (sql.includes('FROM sofia_conversation_log') && params?.[2] === 'in') {
          return {
            rows: [{
              direction: 'in',
              status: 'received',
              message_type: 'text',
              created_at: new Date('2026-07-15T00:01:00.000Z'),
            }] as T[],
          };
        }

        if (sql.includes('FROM sofia_conversation_log') && params?.[2] === 'out') {
          return {
            rows: [{
              direction: 'out',
              status: 'answered',
              message_type: 'text',
              created_at: new Date('2026-07-15T00:02:00.000Z'),
            }] as T[],
          };
        }

        return { rows: [] as T[] };
      },
    };
    const fetchImpl = async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/instance/connectionState/')) {
        return new Response(JSON.stringify({ instance: { state: 'close' } }), { status: 200 });
      }

      return new Response(JSON.stringify({
        webhook: {
          enabled: true,
          url: 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp',
          headers: { 'x-dz23-webhook-secret': 'present-but-not-printed' },
          events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'],
        },
      }), { status: 200 });
    };

    const result = await runSofiaWhatsAppDiagnostics({
      args: ['--provider', 'evolution', '--channel-key', 'dz23-default', '--tenant-id', 'tenant_1', '--company-id', 'company_1'],
      env: {
        API_PUBLIC_URL: 'https://api.dz23.com.br',
        EVOLUTION_URL: 'https://evolution.dz23.com.br',
        EVOLUTION_API_KEY: 'evolution-secret-value',
        EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
        EVOLUTION_WEBHOOK_SECRET: 'evolution-webhook-secret',
      },
      client,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.providers[0]?.instanceOpen).toMatchObject({
      checked: true,
      open: false,
      state: 'close',
      errorCode: 'EVOLUTION_INSTANCE_NOT_OPEN',
      operationalBlocker: expect.stringContaining('closed'),
      qrPairingRequired: true,
      operatorAction: 'reconnect_or_scan_qr',
    });
    expect(result.providers[0]?.nextChecks).toContain('scan the Evolution QR code or complete pairing, then rerun after connectionState=open');
    expect(JSON.stringify(result)).not.toMatch(/evolution-secret-value|evolution-webhook-secret|present-but-not-printed/u);
  });

  it('checks the active tenant route instead of the closed legacy fallback when no channel is supplied', async () => {
    const requestedUrls: string[] = [];
    const client = {
      async connect() {},
      async end() {},
      async query<T>(sql: string, params?: unknown[]) {
        if (sql.includes('FROM channel_routing')) {
          expect(params).toEqual(['evolution', 'tenant_1', 'company_1']);
          return { rows: [{
            provider: 'evolution', channel_key: 'tenant-managed-instance', tenant_id: 'tenant_1',
            company_id: 'company_1', project: 'dz23', auto_reply_enabled: true, status: 'active',
            updated_at: new Date('2026-08-11T00:00:00.000Z'),
          }] as T[] };
        }
        if (sql.includes('FROM sofia_conversation_log')) {
          return { rows: [{
            direction: params?.[2], status: params?.[2] === 'out' ? 'answered' : 'received',
            message_type: 'text', created_at: new Date('2026-08-11T00:01:00.000Z'),
          }] as T[] };
        }
        return { rows: [] as T[] };
      },
    };
    const fetchImpl = async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/instance/connectionState/')) {
        return new Response(JSON.stringify({ instance: { state: 'open' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ webhook: {
        enabled: true,
        url: 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'not-exposed' },
        events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'],
      } }), { status: 200 });
    };

    const result = await runSofiaWhatsAppDiagnostics({
      args: ['--provider', 'evolution', '--tenant-id', 'tenant_1', '--company-id', 'company_1'],
      env: {
        API_PUBLIC_URL: 'https://api.dz23.com.br',
        EVOLUTION_URL: 'https://evolution.dz23.com.br',
        EVOLUTION_API_KEY: 'evolution-secret-value',
        EVOLUTION_INSTANCE_DEFAULT: 'closed-legacy-fallback',
        EVOLUTION_WEBHOOK_SECRET: 'evolution-webhook-secret',
      },
      client,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(result.ok).toBe(true);
    expect(result.providers[0]).toMatchObject({
      channelKeyConfigured: true,
      channelKeySource: 'tenant_route',
      instanceOpen: { open: true, state: 'open' },
    });
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls.every((url) => url.includes('tenant-managed-instance'))).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/tenant-managed-instance|closed-legacy-fallback|evolution-secret-value|not-exposed/u);
  });

  it('prefers the current scoped tenant instance over a stale route', async () => {
    const requestedUrls: string[] = [];
    const client = {
      async connect() {},
      async end() {},
      async query<T>(sql: string, params?: unknown[]) {
        if (sql.includes('FROM evolution_tenant_instances')) {
          expect(params).toEqual(['tenant_1', 'company_1']);
          return { rows: [{ instance_name: 'current-managed-instance' }] as T[] };
        }
        if (sql.includes('FROM channel_routing')) {
          if (params?.[3] === 'current-managed-instance') {
            return { rows: [{
              provider: 'evolution', channel_key: 'current-managed-instance', tenant_id: 'tenant_1',
              company_id: 'company_1', project: 'dz23', auto_reply_enabled: true, status: 'active',
              updated_at: new Date('2026-08-11T01:00:00.000Z'),
            }] as T[] };
          }
          return { rows: [{
            provider: 'evolution', channel_key: 'stale-closed-instance', tenant_id: 'tenant_1',
            company_id: 'company_1', project: 'dz23', auto_reply_enabled: true, status: 'active',
            updated_at: new Date('2026-07-12T00:00:00.000Z'),
          }] as T[] };
        }
        if (sql.includes('FROM sofia_conversation_log')) {
          return { rows: [{
            direction: params?.[2], status: params?.[2] === 'out' ? 'answered' : 'received',
            message_type: 'text', created_at: new Date('2026-08-11T01:01:00.000Z'),
          }] as T[] };
        }
        return { rows: [] as T[] };
      },
    };
    const fetchImpl = async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/instance/connectionState/')) {
        return new Response(JSON.stringify({ instance: { state: 'open' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ webhook: {
        enabled: true,
        url: 'https://api.dz23.com.br/api/webhooks/evolution/whatsapp',
        headers: { 'x-dz23-webhook-secret': 'not-exposed' },
        events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'],
      } }), { status: 200 });
    };

    const result = await runSofiaWhatsAppDiagnostics({
      args: ['--provider', 'evolution', '--tenant-id', 'tenant_1', '--company-id', 'company_1'],
      env: {
        API_PUBLIC_URL: 'https://api.dz23.com.br',
        EVOLUTION_URL: 'https://evolution.dz23.com.br',
        EVOLUTION_API_KEY: 'evolution-secret-value',
        EVOLUTION_INSTANCE_DEFAULT: 'closed-legacy-fallback',
        EVOLUTION_WEBHOOK_SECRET: 'evolution-webhook-secret',
      },
      client,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(result.ok).toBe(true);
    expect(result.providers[0]).toMatchObject({
      channelKeyConfigured: true,
      channelKeySource: 'tenant_instance',
      instanceOpen: { open: true, state: 'open' },
      route: { found: true, companyScoped: true, autoReplyEnabled: true },
    });
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls.every((url) => url.includes('current-managed-instance'))).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/current-managed-instance|stale-closed-instance|closed-legacy-fallback|evolution-secret-value|not-exposed/u);
  });
});
