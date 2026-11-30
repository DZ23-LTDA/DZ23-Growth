import type { AppEnv } from '../../config/env.js';

export type StorageProvider = 'minio' | 's3';

export type StorageConnectionConfig = {
  provider: StorageProvider;
  internalUrl: string;
  endpoint: string;
  signedUrlEndpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  useSsl: boolean;
  signedUrlTtlSeconds: number;
};

export function createStorageConnectionConfig(env: AppEnv): StorageConnectionConfig {
  return {
    provider: env.STORAGE_PROVIDER,
    internalUrl: env.STORAGE_INTERNAL_URL,
    endpoint: env.MINIO_INTERNAL_ENDPOINT,
    signedUrlEndpoint: env.MINIO_ENDPOINT,
    bucket: env.MINIO_BUCKET_DZ23_STORAGE,
    accessKey: env.MINIO_ACCESS_KEY,
    secretKey: env.MINIO_SECRET_KEY,
    region: env.MINIO_REGION,
    useSsl: env.MINIO_USE_SSL,
    signedUrlTtlSeconds: env.STORAGE_SIGNED_URL_TTL_SECONDS,
  };
}
