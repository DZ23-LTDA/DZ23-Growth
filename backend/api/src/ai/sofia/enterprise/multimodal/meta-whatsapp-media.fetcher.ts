import { META_GRAPH_VERSION } from '../../../../whatsapp/graph-version.js';

import type { ConfigService } from '../../../../config/config.service.js';
import type { SofiaFetchedMedia, SofiaMediaFetcher, SofiaMediaInput } from './sofia-multimodal.types.js';

type MetaMediaMetadata = {
  url?: string;
  mime_type?: string;
  sha256?: string;
  file_size?: number;
  id?: string;
};

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

type MetaWhatsAppMediaFetcherOptions = {
  maxBytes?: number;
  timeoutMs?: number;
};

export class SofiaMediaFetchError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SofiaMediaFetchError';
  }
}

export class MetaWhatsAppMediaFetcher implements SofiaMediaFetcher {
  private readonly fetchImpl: typeof fetch;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: ConfigService,
    fetchImpl: typeof fetch = fetch,
    options: MetaWhatsAppMediaFetcherOptions = {},
  ) {
    this.fetchImpl = fetchImpl;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async fetch(input: SofiaMediaInput): Promise<SofiaFetchedMedia | undefined> {
    const mediaId = input.message.media?.id?.trim();
    if (!mediaId || input.event.provider !== 'meta_whatsapp') {
      return undefined;
    }

    const accessToken = this.config.get('WHATSAPP_ACCESS_TOKEN');
    if (!accessToken) {
      throw new SofiaMediaFetchError('WHATSAPP_ACCESS_TOKEN_REQUIRED', 'WhatsApp media access token is not configured.');
    }

    const apiVersion = this.config.get('WHATSAPP_API_VERSION') ?? META_GRAPH_VERSION;
    const baseUrl = 'https://graph.facebook.com';
    const metadataResponse = await this.fetchImpl(`${baseUrl}/${apiVersion}/${encodeURIComponent(mediaId)}`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!metadataResponse.ok) {
      throw new SofiaMediaFetchError('WHATSAPP_MEDIA_METADATA_FAILED', 'WhatsApp media metadata request failed.');
    }

    const metadata = await metadataResponse.json() as MetaMediaMetadata;
    if (!metadata.url) {
      throw new SofiaMediaFetchError('WHATSAPP_MEDIA_URL_MISSING', 'WhatsApp media metadata did not include a download URL.');
    }
    if (isOversized(metadata.file_size, this.maxBytes)) {
      throw new SofiaMediaFetchError('WHATSAPP_MEDIA_TOO_LARGE', 'WhatsApp media exceeds the allowed size.');
    }

    const mediaResponse = await this.fetchImpl(metadata.url, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!mediaResponse.ok) {
      throw new SofiaMediaFetchError('WHATSAPP_MEDIA_DOWNLOAD_FAILED', 'WhatsApp media download failed.');
    }

    const declaredLength = Number(mediaResponse.headers.get('content-length'));
    if (isOversized(declaredLength, this.maxBytes)) {
      await mediaResponse.body?.cancel('WHATSAPP_MEDIA_TOO_LARGE');
      throw new SofiaMediaFetchError('WHATSAPP_MEDIA_TOO_LARGE', 'WhatsApp media exceeds the allowed size.');
    }

    const bytes = await readLimitedBody(mediaResponse, this.maxBytes);
    const mimeType = metadata.mime_type ?? input.message.media?.mimeType ?? mediaResponse.headers.get('content-type') ?? 'application/octet-stream';

    return {
      bytes,
      mimeType,
      filename: input.message.media?.filename ?? filenameFor(input.message.type, mimeType),
      sourceProvider: 'meta_whatsapp',
      mediaId,
    };
  }
}

function isOversized(value: number | undefined, maxBytes: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > maxBytes;
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array();
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel('WHATSAPP_MEDIA_TOO_LARGE');
      throw new SofiaMediaFetchError('WHATSAPP_MEDIA_TOO_LARGE', 'WhatsApp media exceeds the allowed size.');
    }
    chunks.push(value);
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function filenameFor(type: string, mimeType: string): string {
  const extension = extensionFor(mimeType);
  return `${type || 'media'}.${extension}`;
}

function extensionFor(mimeType: string): string {
  if (mimeType.includes('mpeg')) return 'mp3';
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('wav')) return 'wav';
  if (mimeType.includes('png')) return 'png';
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return 'jpg';
  if (mimeType.includes('pdf')) return 'pdf';
  if (mimeType.includes('json')) return 'json';
  if (mimeType.includes('plain')) return 'txt';
  return 'bin';
}
