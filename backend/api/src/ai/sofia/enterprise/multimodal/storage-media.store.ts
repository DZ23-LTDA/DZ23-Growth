import type { StorageService } from '../../../../storage/index.js';
import type { SofiaMediaRegistry } from './media-registry.js';
import type { SofiaMediaStore, SofiaStoredMedia } from './sofia-multimodal.types.js';

/** Sem linha no banco, sem arquivo: falhando qualquer passo, a mensagem segue e nada fica guardado sem dono. */
export class SofiaStorageMediaStore implements SofiaMediaStore {
  constructor(
    private readonly storage: StorageService | undefined,
    private readonly registry: SofiaMediaRegistry | undefined,
    private readonly onError: (event: string, error: unknown) => void = () => undefined,
  ) {}

  async storeInbound({ media, companyId, ...rest }: Parameters<SofiaMediaStore['storeInbound']>[0]): Promise<SofiaStoredMedia | undefined> {
    if (!this.storage || !this.registry || !companyId) return undefined;
    const origin = { ...rest, companyId };
    try {
      const file = await this.registry.open(origin, media);
      if (!file.ready) {
        await this.storage.putObject({ key: file.objectKey, body: media.bytes, contentType: media.mimeType });
        if (!await this.registry.ready(origin, file.id)) {
          // Apagado enquanto era gravado.
          await this.storage.deleteObject(file.objectKey);
          return undefined;
        }
      }
      const signedUrl = await this.storage.createSignedDownloadUrl({ key: file.objectKey, ttlSeconds: 900 }).catch(() => undefined);
      return { objectKey: file.objectKey, mimeType: media.mimeType, filename: media.filename, ...(signedUrl ? { signedUrl } : {}) };
    } catch (error) {
      this.onError('sofia_media_not_stored', error);
      return undefined;
    }
  }
}
