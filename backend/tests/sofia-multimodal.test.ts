import { describe, expect, it, vi } from 'vitest';

import {
  EvolutionSofiaMediaFetcher,
  HttpSofiaMediaFetcher,
  MetaWhatsAppMediaFetcher,
  SofiaMultimodalService,
  SofiaStorageMediaStore,
} from '../api/src/ai/sofia/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { SofiaFetchedMedia } from '../api/src/ai/sofia/index.js';
import type { SofiaChannelRoute } from '../api/src/ai/sofia/index.js';
import type { StorageService } from '../api/src/storage/index.js';
import type { NormalizedWhatsAppInboundEvent } from '../api/src/whatsapp/index.js';

const route: SofiaChannelRoute = {
  id: 'route-1',
  provider: 'meta_whatsapp',
  channelKey: 'phone-1',
  tenantId: 'tenant_1',
  companyId: 'company_1',
  project: 'dz23',
  autoReplyEnabled: true,
  status: 'active',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const media: SofiaFetchedMedia = {
  bytes: new TextEncoder().encode('arquivo de teste com texto para resumo'),
  mimeType: 'text/plain',
  filename: 'teste.txt',
  sourceProvider: 'meta_whatsapp',
  mediaId: 'media-1',
};

function event(type: 'text' | 'audio' | 'image' | 'document' = 'audio'): NormalizedWhatsAppInboundEvent {
  return {
    provider: 'meta_whatsapp',
    channel: 'whatsapp',
    channelKey: 'phone-1',
    phoneNumberId: 'phone-1',
    contactWaId: '5561981003000',
    messages: [{
      messageId: `wamid.${type}`,
      from: '5561981003000',
      type,
      ...(type === 'text' ? { text: 'ola Sofia' } : { media: { id: 'media-1', mimeType: media.mimeType } }),
    }],
    statuses: [],
    rawEventHash: 'a'.repeat(64),
  };
}

function config(overrides: NodeJS.ProcessEnv = {}) {
  return ConfigService.fromEnv(validEnv({
    ...overrides,
  }));
}

describe('Sofia multimodal providers', () => {
  it('downloads WhatsApp media using metadata and binary URL without leaking token', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes('/media-1')) {
        return new Response(JSON.stringify({ url: 'https://graph.example/download', mime_type: 'audio/ogg' }), { status: 200 });
      }
      return new Response('audio-bytes', { status: 200, headers: { 'content-type': 'audio/ogg' } });
    });
    const fetcher = new MetaWhatsAppMediaFetcher(config({ WHATSAPP_ACCESS_TOKEN: 'placeholder-token' }), fetchMock);
    const inbound = event('audio');

    await expect(fetcher.fetch({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ mimeType: 'audio/ogg', filename: 'audio.ogg', mediaId: 'media-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects oversized Meta media from provider metadata before downloading it', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
      url: 'https://graph.example/download',
      mime_type: 'audio/ogg',
      file_size: 11,
    }));
    const fetcher = new MetaWhatsAppMediaFetcher(
      config({ WHATSAPP_ACCESS_TOKEN: 'placeholder-token' }),
      fetchMock,
      { maxBytes: 10 },
    );
    const inbound = event('audio');

    await expect(fetcher.fetch({ event: inbound, message: inbound.messages[0]! }))
      .rejects.toMatchObject({ code: 'WHATSAPP_MEDIA_TOO_LARGE' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects oversized streamed Meta media even without a content-length header', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes('/media-1')) {
        return Response.json({ url: 'https://graph.example/download', mime_type: 'audio/ogg' });
      }
      return new Response('eleven-byte', { status: 200, headers: { 'content-type': 'audio/ogg' } });
    });
    const fetcher = new MetaWhatsAppMediaFetcher(
      config({ WHATSAPP_ACCESS_TOKEN: 'placeholder-token' }),
      fetchMock,
      { maxBytes: 10 },
    );
    const inbound = event('audio');

    await expect(fetcher.fetch({ event: inbound, message: inbound.messages[0]! }))
      .rejects.toMatchObject({ code: 'WHATSAPP_MEDIA_TOO_LARGE' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('downloads generic Evolution media URLs for native audio transcription', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => (
      new Response('evolution-audio-bytes', { status: 200, headers: { 'content-type': 'audio/ogg' } })
    ));
    const fetcher = new HttpSofiaMediaFetcher(fetchMock);
    const inbound = {
      ...event('audio'),
      provider: 'evolution' as const,
      channelKey: 'evolution-main',
      messages: [{
        messageId: 'evolution-audio-1',
        from: '5561981003000@s.whatsapp.net',
        type: 'audio' as const,
        media: {
          id: 'evolution-audio-file',
          url: 'https://media.evolution.test/audio.ogg',
          mimeType: 'audio/ogg',
          voice: true,
        },
      }],
    };

    await expect(fetcher.fetch({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({
        mimeType: 'audio/ogg',
        sourceProvider: 'http',
        mediaId: 'evolution-audio-file',
      });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://media.evolution.test/audio.ogg');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  it('downloads and decrypts Evolution media through the authenticated instance endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
      base64: Buffer.from('evolution-decrypted-audio').toString('base64'),
      mimetype: 'audio/ogg; codecs=opus',
      fileName: 'voice.ogg',
    }));
    const fetcher = new EvolutionSofiaMediaFetcher(
      config({
        EVOLUTION_INTERNAL_URL: 'https://evolution.internal.example',
        EVOLUTION_API_KEY: 'evolution-managed-key',
      }),
      fetchMock,
    );
    const inbound = {
      ...event('audio'),
      provider: 'evolution' as const,
      channelKey: 'company-instance',
      messages: [{
        messageId: 'evolution-message-id',
        from: '5561981003000@s.whatsapp.net',
        type: 'audio' as const,
        media: { mimeType: 'audio/ogg', voice: true },
      }],
    };

    await expect(fetcher.fetch({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({
        mimeType: 'audio/ogg',
        filename: 'voice.ogg',
        sourceProvider: 'evolution',
        mediaId: 'evolution-message-id',
      });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('https://evolution.internal.example/chat/getBase64FromMediaMessage/company-instance'),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ apikey: 'evolution-managed-key' }),
        body: JSON.stringify({
          message: { key: { id: 'evolution-message-id' } },
          convertToMp4: false,
        }),
      }),
    );
  });

  it('resolves the company-owned Evolution instance before a legacy route key', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const instance = new URL(url).pathname.split('/').at(-1);
      if (instance !== 'owned-company-instance') {
        return Response.json({ message: 'not found' }, { status: 400 });
      }
      return Response.json({
        base64: Buffer.from('tenant-audio').toString('base64'),
        mimetype: 'audio/ogg; codecs=opus',
      });
    });
    const resolver = vi.fn(async () => 'owned-company-instance');
    const fetcher = new EvolutionSofiaMediaFetcher(
      config({
        EVOLUTION_INTERNAL_URL: 'https://evolution.internal.example',
        EVOLUTION_API_KEY: 'evolution-managed-key',
      }),
      fetchMock,
      undefined,
      resolver,
    );
    const inbound = {
      ...event('audio'),
      provider: 'evolution' as const,
      channelKey: 'dz23-default',
      resolvedRoute: { tenantId: 'tenant-a', companyId: 'company-a' },
      messages: [{
        messageId: 'evolution-message-id',
        from: '5561981003000@s.whatsapp.net',
        type: 'audio' as const,
        media: { mimeType: 'audio/ogg', voice: true },
      }],
    };

    await expect(fetcher.fetch({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toMatchObject({ sourceProvider: 'evolution', mediaId: 'evolution-message-id' });
    expect(resolver).toHaveBeenCalledWith({ event: inbound, message: inbound.messages[0]! });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0].toString()).toContain('/owned-company-instance');
  });

  it('rejects oversized or malformed Evolution media responses', async () => {
    const inbound = {
      ...event('document'),
      provider: 'evolution' as const,
      channelKey: 'company-instance',
    };
    const malformed = new EvolutionSofiaMediaFetcher(
      config({
        EVOLUTION_INTERNAL_URL: 'https://evolution.internal.example',
        EVOLUTION_API_KEY: 'evolution-managed-key',
      }),
      vi.fn(async () => Response.json({ base64: 'not base64!' })),
    );

    await expect(malformed.fetch({ event: inbound, message: inbound.messages[0]! }))
      .resolves.toBeUndefined();
  });

  it('rejects private media hosts and redirects outside the configured provider origin', async () => {
    const privateFetch = vi.fn<typeof fetch>(async () => new Response('secret', { status: 200 }));
    const inbound = {
      ...event('audio'),
      provider: 'evolution' as const,
      messages: [{
        messageId: 'private-media',
        from: '5561981003000@s.whatsapp.net',
        type: 'audio' as const,
        media: { id: 'private', url: 'http://169.254.169.254/latest/meta-data', mimeType: 'audio/ogg' },
      }],
    };

    await expect(new HttpSofiaMediaFetcher(privateFetch).fetch({
      event: inbound,
      message: inbound.messages[0]!,
    })).rejects.toThrow('SOFIA_MEDIA_URL_PRIVATE_HOST_REJECTED');
    expect(privateFetch).not.toHaveBeenCalled();

    // F0-B8: host com ponto final (localhost., *.local.) é o mesmo host privado.
    for (const url of ['http://localhost./x.ogg', 'http://media.localhost./x.ogg', 'http://cam.local./x.ogg', 'http://cam.local../x.ogg', 'http://127.0.0.1./x.ogg']) {
      const dotted = { ...inbound, messages: [{ ...inbound.messages[0]!, media: { id: 'dotted', url, mimeType: 'audio/ogg' } }] };
      await expect(new HttpSofiaMediaFetcher(privateFetch).fetch({ event: dotted, message: dotted.messages[0]! }), url)
        .rejects.toThrow('SOFIA_MEDIA_URL_PRIVATE_HOST_REJECTED');
    }
    expect(privateFetch).not.toHaveBeenCalled();

    const redirectFetch = vi.fn<typeof fetch>(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://attacker.example/media.ogg' },
    }));
    const publicInbound = {
      ...inbound,
      messages: [{
        ...inbound.messages[0]!,
        media: { id: 'redirect', url: 'https://media.evolution.test/audio.ogg', mimeType: 'audio/ogg' },
      }],
    };
    await expect(new HttpSofiaMediaFetcher(redirectFetch, {
      allowedOrigins: ['https://media.evolution.test'],
    }).fetch({
      event: publicInbound,
      message: publicInbound.messages[0]!,
    })).rejects.toThrow('SOFIA_MEDIA_URL_ORIGIN_REJECTED');
    expect(redirectFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized or unsupported media before it reaches Sofia providers', async () => {
    const inbound = {
      ...event('document'),
      provider: 'evolution' as const,
      messages: [{
        messageId: 'oversized-media',
        from: '5561981003000@s.whatsapp.net',
        type: 'document' as const,
        media: { id: 'oversized', url: 'https://media.evolution.test/file.bin' },
      }],
    };
    const oversizedFetch = vi.fn<typeof fetch>(async () => new Response('x', {
      status: 200,
      headers: { 'content-length': '100' },
    }));
    await expect(new HttpSofiaMediaFetcher(oversizedFetch, { maxBytes: 10 }).fetch({
      event: inbound,
      message: inbound.messages[0]!,
    })).rejects.toThrow('SOFIA_MEDIA_TOO_LARGE');

    const unsupportedFetch = vi.fn<typeof fetch>(async () => new Response('<html></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));
    await expect(new HttpSofiaMediaFetcher(unsupportedFetch).fetch({
      event: inbound,
      message: inbound.messages[0]!,
    })).resolves.toBeUndefined();
  });

  it('stores inbound media in MinIO-compatible storage with a signed download URL', async () => {
    const putObject = vi.fn(async () => undefined);
    const storage = {
      putObject,
      createSignedDownloadUrl: vi.fn(async ({ key }: { key: string }) => `https://media.example/${key}`),
    } as unknown as StorageService;
    const store = new SofiaStorageMediaStore(storage, { open: async () => ({ id: 'a', objectKey: 'chave', ready: false }), ready: async () => true });
    const origin = { provider: 'meta_whatsapp', contactWaId: '5511988776655' };

    await expect(store.storeInbound({ tenantId: 'tenant_1', companyId: 'company_1', messageId: 'wamid.in', media, ...origin }))
      .resolves.toMatchObject({ signedUrl: expect.stringContaining('https://media.example/') });
    await expect(store.storeInbound({ tenantId: 'tenant_1', messageId: 'wamid.sem-empresa', media, ...origin }))
      .resolves.toBeUndefined();
    expect(putObject).toHaveBeenCalledTimes(1);
  });

  it('reads only text and keeps received media stored but uninterpreted (F0-B5b, D22)', async () => {
    const storeInbound = vi.fn(async () => ({ objectKey: 'in', mimeType: media.mimeType, filename: media.filename }));
    const service = new SofiaMultimodalService({ async fetch() { return media; } }, { storeInbound });

    const textEvent = event('text');
    const audioEvent = event('audio');
    const imageEvent = event('image');
    const documentEvent = event('document');
    await expect(service.analyze({ event: textEvent, message: textEvent.messages[0]! }, route))
      .resolves.toMatchObject({ text: 'ola Sofia', modality: 'text', provider: 'native-text' });
    await expect(service.analyze({ event: audioEvent, message: audioEvent.messages[0]! }, route))
      .resolves.toMatchObject({ text: '', modality: 'audio', provider: 'stt-unavailable', artifacts: { inputMedia: { objectKey: 'in' } } });
    // Imagem e documento: o arquivo fica guardado (inputMedia) e nada é interpretado.
    const image = await service.analyze({ event: imageEvent, message: imageEvent.messages[0]! }, route);
    expect(image).toEqual({
      text: expect.any(String),
      modality: 'image',
      provider: 'vision-unavailable',
      artifacts: { inputMedia: { objectKey: 'in', mimeType: media.mimeType, filename: media.filename } },
    });
    const document = await service.analyze({ event: documentEvent, message: documentEvent.messages[0]! }, route);
    expect(document).toEqual({
      text: expect.any(String),
      modality: 'document',
      provider: 'document-unavailable',
      artifacts: { inputMedia: { objectKey: 'in', mimeType: media.mimeType, filename: media.filename } },
    });
    expect(storeInbound).toHaveBeenCalledTimes(3);
    expect(storeInbound.mock.calls.map(([input]) => (input as { messageId: string }).messageId))
      .toEqual([audioEvent, imageEvent, documentEvent].map((item) => item.messages[0]!.messageId));
  });

  it('reports unavailable media without breaking when the provider media cannot be fetched', async () => {
    const service = new SofiaMultimodalService({ async fetch() { return undefined; } }, undefined);
    const audioEvent = event('audio');

    await expect(service.analyze({ event: audioEvent, message: audioEvent.messages[0]! }, route))
      .resolves.toMatchObject({ modality: 'audio', provider: 'media-unavailable', artifacts: {} });
  });
});
