import { ObjectKeyBuilder } from '../../../../storage/index.js';

import type { StorageService } from '../../../../storage/index.js';
import type { SofiaFetchedMedia, SofiaMediaStore, SofiaStoredMedia } from './sofia-multimodal.types.js';

export class SofiaStorageMediaStore implements SofiaMediaStore {
  private readonly keys = new ObjectKeyBuilder();

  constructor(private readonly storage: StorageService | undefined) {}

  async storeInbound(input: {
    tenantId: string;
    companyId?: string;
    messageId: string;
    media: SofiaFetchedMedia;
  }): Promise<SofiaStoredMedia | undefined> {
    if (!this.storage || !input.companyId) {
      return undefined;
    }

    return this.store({
      tenantId: input.tenantId,
      companyId: input.companyId,
      module: 'sofia-media',
      messageId: input.messageId,
      filename: input.media.filename,
      body: input.media.bytes,
      mimeType: input.media.mimeType,
    });
  }

  private async store(input: {
    tenantId: string;
    companyId: string;
    module: string;
    messageId: string;
    filename: string;
    body: Uint8Array;
    mimeType: string;
  }): Promise<SofiaStoredMedia | undefined> {
    try {
      const objectKey = this.keys.build({
        tenantId: input.tenantId,
        companyId: input.companyId,
        module: input.module,
        filename: input.filename,
        uuid: stableKeySegment(input.messageId),
      });

      await this.storage!.putObject({
        key: objectKey,
        body: input.body,
        contentType: input.mimeType,
      });

      let signedUrl: string | undefined;
      try {
        signedUrl = await this.storage!.createSignedDownloadUrl({ key: objectKey, ttlSeconds: 900 });
      } catch {
        signedUrl = undefined;
      }

      return {
        objectKey,
        mimeType: input.mimeType,
        filename: input.filename,
        ...(signedUrl ? { signedUrl } : {}),
      };
    } catch {
      return undefined;
    }
  }
}

function stableKeySegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 64) || 'message';
}
