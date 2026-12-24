import { ObjectStorageBucketManager } from './buckets/bucket-manager.js';
import { createS3StorageAdapter } from './connection/s3-storage.adapter.js';
import { createStorageConnectionConfig } from './connection/storage.config.js';
import { measureStorageHealth } from './health/storage-health.js';
import { noteDownload } from './signed-url/download-recorder.js';

import type { ConfigService } from '../config/config.service.js';
import type { BucketManager } from './buckets/bucket-manager.js';
import type { StorageConnectionConfig } from './connection/storage.config.js';
import type { StorageHealthStatus } from './health/storage-health.js';
import type {
  ListObjectsInput,
  ObjectStorageClient,
  PutObjectInput,
  StoredObject,
} from './objects/object-storage-client.js';
import type { SignedUrlInput, SignedUrlService } from './signed-url/signed-url-service.js';

export type StorageConnectionState = 'idle' | 'connected' | 'disconnected';

export class StorageService {
  private state: StorageConnectionState = 'idle';
  private readonly config: StorageConnectionConfig;
  private readonly client: ObjectStorageClient;
  private readonly signedUrls: SignedUrlService;
  private readonly bucketManager: BucketManager;

  constructor(
    config: ConfigService,
    client?: ObjectStorageClient,
    signedUrls?: SignedUrlService,
  ) {
    this.config = createStorageConnectionConfig(config.env);
    const adapter = createS3StorageAdapter(this.config);
    this.client = client ?? adapter;
    this.signedUrls = signedUrls ?? adapter;
    this.bucketManager = new ObjectStorageBucketManager((bucket) => this.client.bucketExists(bucket));
  }

  async connect(): Promise<void> {
    await this.client.connect();
    this.state = 'disconnected';
  }

  async disconnect(): Promise<void> {
    await this.client.disconnect();
    this.state = 'disconnected';
  }

  async shutdown(): Promise<void> {
    await this.disconnect();
  }

  async health(): Promise<StorageHealthStatus> {
    return measureStorageHealth(this.config.provider, this.config.bucket, () => this.bucketExists(this.config.bucket));
  }

  async bucketExists(bucket = this.config.bucket): Promise<boolean> {
    await this.ensureConnection();

    return this.bucketManager.exists(bucket);
  }

  async putObject(input: Omit<PutObjectInput, 'bucket'> & { bucket?: string }): Promise<void> {
    await this.ensureConnection();
    await this.client.putObject({ ...input, bucket: input.bucket ?? this.config.bucket });
  }

  async getObject(key: string, bucket = this.config.bucket): Promise<StoredObject> {
    await this.ensureConnection();

    return this.client.getObject(bucket, key);
  }

  async deleteObject(key: string, bucket = this.config.bucket): Promise<void> {
    await this.ensureConnection();
    await this.client.deleteObject(bucket, key);
  }

  async listObjects(input: Omit<ListObjectsInput, 'bucket'> & { bucket?: string } = {}): Promise<string[]> {
    await this.ensureConnection();

    return this.client.listObjects({ ...input, bucket: input.bucket ?? this.config.bucket });
  }

  async createSignedUploadUrl(input: Omit<SignedUrlInput, 'bucket'> & { bucket?: string }): Promise<string> {
    this.validateSignedUrlTtl(input.ttlSeconds);
    await this.ensureConnection();

    return this.signedUrls.createSignedUploadUrl({ ...input, bucket: input.bucket ?? this.config.bucket });
  }

  async createSignedDownloadUrl(input: Omit<SignedUrlInput, 'bucket'> & { bucket?: string }): Promise<string> {
    this.validateSignedUrlTtl(input.ttlSeconds);
    await this.ensureConnection();

    const url = await this.signedUrls.createSignedDownloadUrl({ ...input, bucket: input.bucket ?? this.config.bucket });
    // Balde de fora do padrão não passa pelo link do DZ23: nenhuma rota usa um hoje.
    if (input.bucket === undefined || input.bucket === this.config.bucket) noteDownload(url, input);
    return url;
  }

  getConfig(): StorageConnectionConfig {
    return this.config;
  }

  getState(): StorageConnectionState {
    return this.state;
  }

  private async ensureConnection(): Promise<void> {
    if (this.state === 'idle') {
      await this.connect();
    }
  }

  private validateSignedUrlTtl(ttlSeconds: number): void {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > this.config.signedUrlTtlSeconds) {
      throw new Error(`Signed URL TTL must be between 1 and ${this.config.signedUrlTtlSeconds} seconds.`);
    }
  }
}
