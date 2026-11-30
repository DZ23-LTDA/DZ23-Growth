export type SignedUrlOperation = 'upload' | 'download';

export type SignedUrlInput = {
  bucket: string;
  key: string;
  ttlSeconds: number;
  contentType?: string;
  contentDisposition?: string;
};

export interface SignedUrlService {
  createSignedUploadUrl(input: SignedUrlInput): Promise<string>;
  createSignedDownloadUrl(input: SignedUrlInput): Promise<string>;
}

export class DisconnectedSignedUrlService implements SignedUrlService {
  async createSignedUploadUrl(): Promise<string> {
    throw new Error('Storage signed URL client is not connected.');
  }

  async createSignedDownloadUrl(): Promise<string> {
    throw new Error('Storage signed URL client is not connected.');
  }
}
