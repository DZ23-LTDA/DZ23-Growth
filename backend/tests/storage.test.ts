import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import {
  DisconnectedObjectStorageClient,
  DisconnectedSignedUrlService,
  ObjectKeyBuilder,
  StorageService,
  createBucketScopedPolicy,
  sanitizeFilename,
} from '../api/src/storage/index.js';
import { createStorageConnectionConfig } from '../api/src/storage/connection/storage.config.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

describe('Storage Core', () => {
  it('accepts valid storage config', () => {
    const config = ConfigService.fromEnv(validEnv({
      STORAGE_PROVIDER: 'minio',
      MINIO_REGION: 'us-east-1',
      MINIO_USE_SSL: 'false',
      STORAGE_SIGNED_URL_TTL_SECONDS: '300',
    }));
    const storageConfig = createStorageConnectionConfig(config.env);

    expect(storageConfig).toMatchObject({
      provider: 'minio',
      endpoint: 'http://minio-dz23:9000',
      bucket: 'dz23-storage',
      region: 'us-east-1',
      useSsl: false,
      signedUrlTtlSeconds: 300,
    });
  });

  it('rejects invalid storage config', () => {
    expect(() => ConfigService.fromEnv(validEnv({ STORAGE_PROVIDER: 'ftp' }))).toThrow();
    expect(() => ConfigService.fromEnv(validEnv({ STORAGE_SIGNED_URL_TTL_SECONDS: '0' }))).toThrow();
    expect(() => ConfigService.fromEnv(validEnv({ MINIO_USE_SSL: 'maybe' }))).toThrow();
  });

  it('sanitizes filenames and blocks unsafe paths', () => {
    expect(sanitizeFilename('Invoice 01 (final).pdf')).toBe('Invoice_01_final.pdf');

    expect(() => sanitizeFilename('')).toThrow();
    expect(() => sanitizeFilename('../secret.txt')).toThrow();
    expect(() => sanitizeFilename('folder/file.txt')).toThrow();
    expect(() => sanitizeFilename('C:\\secret.txt')).toThrow();
    expect(() => sanitizeFilename('***')).toThrow();
  });

  it('builds official tenant-scoped object keys', () => {
    const key = new ObjectKeyBuilder().build({
      tenantId: 'tenant_1',
      companyId: 'company-1',
      module: 'documents',
      filename: 'Contract 01.pdf',
      uuid: '123e4567-e89b-12d3-a456-426614174000',
      date: new Date('2026-07-01T10:00:00.000Z'),
    });

    expect(key).toBe(
      'tenants/tenant_1/companies/company-1/documents/2026/07/123e4567-e89b-12d3-a456-426614174000-Contract_01.pdf',
    );
  });

  it('rejects unsafe object key segments', () => {
    const builder = new ObjectKeyBuilder();

    expect(() => builder.build({
      tenantId: 'tenant/1',
      companyId: 'company-1',
      module: 'documents',
      filename: 'file.pdf',
    })).toThrow();
  });

  it('reports disconnected health without connecting real storage', async () => {
    const storage = new StorageService(
      ConfigService.fromEnv(validEnv()),
      new DisconnectedObjectStorageClient(),
      new DisconnectedSignedUrlService(),
    );
    const health = await storage.health();

    expect(health).toMatchObject({
      status: 'disconnected',
      provider: 'minio',
      bucket: 'dz23-storage',
      latencyMs: null,
      error: 'Storage client is not connected.',
    });
    expect(storage.getState()).toBe('disconnected');
  });

  it('shutdown is idempotent', async () => {
    const storage = new StorageService(
      ConfigService.fromEnv(validEnv()),
      new DisconnectedObjectStorageClient(),
      new DisconnectedSignedUrlService(),
    );

    await storage.shutdown();
    await storage.shutdown();

    expect(storage.getState()).toBe('disconnected');
  });

  it('validates signed URL TTL before delegating to storage client', async () => {
    const storage = new StorageService(
      ConfigService.fromEnv(validEnv({ STORAGE_SIGNED_URL_TTL_SECONDS: '60' })),
      new DisconnectedObjectStorageClient(),
      new DisconnectedSignedUrlService(),
    );

    await expect(storage.createSignedUploadUrl({
      key: 'tenants/tenant_1/companies/company-1/documents/2026/07/file.pdf',
      ttlSeconds: 61,
    })).rejects.toThrow('Signed URL TTL must be between 1 and 60 seconds.');

    await expect(storage.createSignedDownloadUrl({
      key: 'tenants/tenant_1/companies/company-1/documents/2026/07/file.pdf',
      ttlSeconds: 30,
    })).rejects.toThrow('Storage signed URL client is not connected.');
  });

  it('creates a bucket-scoped storage policy contract', () => {
    expect(createBucketScopedPolicy('dz23-storage')).toEqual({
      bucket: 'dz23-storage',
      allowedPrefixes: ['tenants/'],
      actions: ['bucket:read', 'object:read', 'object:write', 'object:delete', 'signed-url:create'],
    });
  });

  it('includes storage disconnected status in readiness', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' } });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data.storage).toMatchObject({
      status: 'disconnected',
      provider: 'minio',
      bucket: 'dz23-storage',
      latencyMs: null,
      error: 'Storage client is not connected.',
    });

    await context.close();
  });
});
