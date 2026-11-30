import type { ConfigService } from '../../../../config/config.service.js';
import type {
  SofiaFetchedMedia,
  SofiaMediaFetcher,
  SofiaMediaInput,
} from './sofia-multimodal.types.js';

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

type EvolutionMediaPayload = {
  base64?: unknown;
  mimetype?: unknown;
  mimeType?: unknown;
  fileName?: unknown;
  filename?: unknown;
};

export type EvolutionMediaInstanceResolver = (
  input: SofiaMediaInput,
) => Promise<string | undefined>;

export class EvolutionSofiaMediaFetcher implements SofiaMediaFetcher {
  constructor(
    private readonly config: ConfigService,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
    private readonly resolveInstance?: EvolutionMediaInstanceResolver,
  ) {}

  async fetch(input: SofiaMediaInput): Promise<SofiaFetchedMedia | undefined> {
    if (input.event.provider !== 'evolution') return undefined;

    const baseUrl = this.config.get('EVOLUTION_INTERNAL_URL')
      ?? this.config.get('EVOLUTION_API_URL')
      ?? this.config.get('EVOLUTION_URL');
    const apiKey = this.config.get('EVOLUTION_API_KEY');
    const messageId = input.message.messageId.trim();
    if (!baseUrl || !apiKey || !messageId) return undefined;

    const resolvedInstance = (await this.resolveInstance?.(input))?.trim();
    const legacyInstance = input.event.channelKey?.trim();
    const instances = [...new Set([resolvedInstance, legacyInstance].filter(
      (value): value is string => Boolean(value),
    ))];

    for (const instance of instances) {
      const endpoint = new URL(
        `/chat/getBase64FromMediaMessage/${encodeURIComponent(instance)}`,
        ensureTrailingSlash(baseUrl),
      );
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          apikey: apiKey,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          message: { key: { id: messageId } },
          convertToMp4: false,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      if (!response.ok) continue;

      const payload = await readJsonLimited(response, encodedLimit(this.maxBytes));
      const rawBase64 = typeof payload.base64 === 'string' ? payload.base64 : '';
      const base64 = stripDataUrl(rawBase64);
      if (!base64 || !isBase64(base64)) continue;

      const bytes = Buffer.from(base64, 'base64');
      if (!bytes.byteLength || bytes.byteLength > this.maxBytes) continue;

      const mimeType = firstString(payload.mimetype, payload.mimeType)
        ?? input.message.media?.mimeType
        ?? 'application/octet-stream';
      const filename = firstString(payload.fileName, payload.filename)
        ?? input.message.media?.filename
        ?? filenameFor(input.message.type, mimeType);

      return {
        bytes,
        mimeType: normalizeMimeType(mimeType),
        filename,
        sourceProvider: 'evolution',
        mediaId: messageId,
      };
    }

    return undefined;
  }
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}

function encodedLimit(maxBytes: number): number {
  return Math.ceil(maxBytes * 4 / 3) + 16_384;
}

async function readJsonLimited(response: Response, maxBytes: number): Promise<EvolutionMediaPayload> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return {};

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return {};
  try {
    return JSON.parse(text) as EvolutionMediaPayload;
  } catch {
    return {};
  }
}

function stripDataUrl(value: string): string {
  const comma = value.indexOf(',');
  return value.startsWith('data:') && comma >= 0 ? value.slice(comma + 1) : value;
}

function isBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(value);
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim();
}

function normalizeMimeType(value: string): string {
  return value.split(';', 1)[0]!.trim().toLowerCase();
}

function filenameFor(type: string, mimeType: string): string {
  const extension = mimeType.includes('/') ? mimeType.split('/')[1]!.replace(/[^a-z0-9]+/giu, '') : 'bin';
  return `${type || 'media'}.${extension || 'bin'}`;
}
