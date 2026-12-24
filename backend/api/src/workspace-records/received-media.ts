/**
 * F7-FIX-SEG-3 (M2): a mídia recebida no atendimento (`messages[].media` dos registros `whatsapp`) é guardada pela CHAVE do arquivo.
 *
 * O endereço assinado dá o arquivo a quem o tiver, sem perguntar quem é. Guardado na conversa, ele saía depois para qualquer leitor, inclusive
 * uma IA conectada. Agora ele nasce em cada leitura: a tela recebe um que funciona (o antigo vencia em 15 minutos e a foto sumia) e o despacho
 * das IAs o troca pelo link privado, porque ele foi feito naquela chamada (`download-recorder.ts`).
 *
 * Só vale chave da pasta de mídia da própria empresa: registro editado pela tela não vira porta para outro arquivo.
 */
import type { StorageService } from '../storage/storage.service.js';
import type { WorkspaceRecordData } from './workspace-records.types.js';

export const RECEIVED_MEDIA_MODULE = 'sofia-media';
const LINK_SECONDS = 900;

type MediaStorage = Pick<StorageService, 'getConfig' | 'createSignedDownloadUrl'>;
interface MediaScope { tenantId: string; companyId: string }
type Media = Record<string, unknown>;

const isObject = (value: unknown): value is Media => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Leitura: cada mídia guardada sai com um endereço novo. Sem armazenamento, sai sem endereço; a conversa nunca deixa de abrir. */
export async function withMediaLinks(storage: MediaStorage | undefined, scope: MediaScope, record: WorkspaceRecordData): Promise<WorkspaceRecordData> {
  return eachMedia(record, async (media) => {
    const clean = keyed(storage, scope, media);
    if (!storage || typeof clean.objectKey !== 'string') return clean;
    try {
      return { ...clean, url: await storage.createSignedDownloadUrl({ key: clean.objectKey, ttlSeconds: Math.min(LINK_SECONDS, storage.getConfig().signedUrlTtlSeconds) }) };
    } catch {
      return clean;
    }
  });
}

/** Gravação: o endereço do nosso armazenamento vira a chave. O de fora (link que o provedor mandou) fica como veio. */
export function withoutMediaLinks(storage: MediaStorage | undefined, scope: MediaScope, data: WorkspaceRecordData): WorkspaceRecordData {
  if (!Array.isArray(data.messages)) return data;
  return { ...data, messages: data.messages.map((message: unknown) => (isObject(message) && isObject(message.media) ? { ...message, media: keyed(storage, scope, message.media) } : message)) };
}

async function eachMedia(record: WorkspaceRecordData, change: (media: Media) => Promise<Media>): Promise<WorkspaceRecordData> {
  if (!Array.isArray(record.messages)) return record;
  return { ...record, messages: await Promise.all(record.messages.map(async (message: unknown) => (isObject(message) && isObject(message.media) ? { ...message, media: await change(message.media) } : message))) };
}

/** A mídia só com a chave (se for nossa e da empresa) ou só com o endereço de fora. */
function keyed(storage: MediaStorage | undefined, scope: MediaScope, { objectKey, url, ...rest }: Media): Media {
  if (objectKey !== undefined) return isOwnKey(scope, objectKey) ? { ...rest, objectKey } : rest;
  if (typeof url !== 'string') return rest;
  const stored = keyOf(storage, url);
  if (stored === null) return { ...rest, url };
  return isOwnKey(scope, stored) ? { ...rest, objectKey: stored } : rest;
}

function isOwnKey({ tenantId, companyId }: MediaScope, key: unknown): boolean {
  return typeof key === 'string' && key.startsWith(`tenants/${tenantId}/companies/${companyId}/${RECEIVED_MEDIA_MODULE}/`) && !key.split('/').some((part) => part === '' || part === '.' || part === '..');
}

/** A chave de um endereço do nosso armazenamento; `''` = é nosso, mas não dá para ler; `null` = é de fora. */
function keyOf(storage: MediaStorage | undefined, url: string): string | null {
  if (!storage || !URL.canParse(url)) return null;
  const { bucket, signedUrlEndpoint, endpoint, internalUrl } = storage.getConfig();
  const { host, pathname } = new URL(url);
  for (const place of [signedUrlEndpoint, endpoint, internalUrl]) {
    const own = new URL(place);
    const folder = `${own.pathname.replace(/\/+$/u, '')}/${bucket}/`;
    if (own.host !== host || !pathname.startsWith(folder)) continue;
    try {
      return decodeURIComponent(pathname.slice(folder.length));
    } catch {
      return '';
    }
  }
  return null;
}