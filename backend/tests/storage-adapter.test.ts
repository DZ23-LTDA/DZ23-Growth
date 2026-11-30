import { describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { S3StorageAdapter, StorageError, StorageService } from '../api/src/storage/index.js';
import { createStorageConnectionConfig } from '../api/src/storage/connection/storage.config.js';
import { validEnv } from './helpers/env.js';

import type { S3Client } from '@aws-sdk/client-s3';
import type { StorageConnectionConfig } from '../api/src/storage/index.js';

type FakeS3Client = Pick<S3Client, 'send' | 'destroy'>;

function storageConfig(overrides: NodeJS.ProcessEnv = {}): StorageConnectionConfig {
  return createStorageConnectionConfig(ConfigService.fromEnv(validEnv(overrides)).env);
}

function fakeClient(handler: (command: { constructor: { name: string }; input: Record<string, unknown> }) => unknown): FakeS3Client {
  return {
    send: vi.fn(async (command) => handler(command as { constructor: { name: string }; input: Record<string, unknown> })),
    destroy: vi.fn(),
  } as unknown as FakeS3Client;
}

describe('S3/MinIO Storage Adapter', () => {
  it('putObject sends the expected S3 command', async () => {
    const client = fakeClient((command) => {
      expect(command.constructor.name).toBe('PutObjectCommand');
      expect(command.input).toMatchObject({
        Bucket: 'dz23-storage',
        Key: 'tenants/t1/companies/c1/docs/2026/07/file.txt',
        ContentType: 'text/plain',
      });

      return {};
    });
    const adapter = new S3StorageAdapter(storageConfig(), client);

    await adapter.putObject({
      bucket: 'dz23-storage',
      key: 'tenants/t1/companies/c1/docs/2026/07/file.txt',
      body: 'hello',
      contentType: 'text/plain',
    });

    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it('getObject normalizes missing objects', async () => {
    const client = fakeClient(() => {
      throw { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } };
    });
    const adapter = new S3StorageAdapter(storageConfig(), client);

    await expect(adapter.getObject('dz23-storage', 'missing.txt')).rejects.toMatchObject({
      code: 'OBJECT_NOT_FOUND',
      message: 'Storage object was not found.',
    });
  });

  it('deleteObject normalizes permission errors', async () => {
    const client = fakeClient(() => {
      throw { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } };
    });
    const adapter = new S3StorageAdapter(storageConfig(), client);

    await expect(adapter.deleteObject('dz23-storage', 'private.txt')).rejects.toMatchObject({
      code: 'STORAGE_PERMISSION_DENIED',
      message: 'Storage permission denied.',
    });
  });

  it('listObjects sends a safe prefix to S3', async () => {
    const client = fakeClient((command) => {
      expect(command.constructor.name).toBe('ListObjectsV2Command');
      expect(command.input).toMatchObject({
        Bucket: 'dz23-storage',
        Prefix: 'tenants/t1/',
        MaxKeys: 10,
      });

      return {
        Contents: [
          { Key: 'tenants/t1/file-a.txt' },
          { Key: 'tenants/t1/file-b.txt' },
          {},
        ],
      };
    });
    const adapter = new S3StorageAdapter(storageConfig(), client);

    await expect(adapter.listObjects({
      bucket: 'dz23-storage',
      prefix: 'tenants/t1/',
      limit: 10,
    })).resolves.toEqual(['tenants/t1/file-a.txt', 'tenants/t1/file-b.txt']);
  });

  it('rejects unsafe list prefixes before calling S3', async () => {
    const client = fakeClient(() => ({}));
    const adapter = new S3StorageAdapter(storageConfig(), client);

    await expect(adapter.listObjects({
      bucket: 'dz23-storage',
      prefix: '../outside',
    })).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    expect(client.send).not.toHaveBeenCalled();
  });

  it('signed upload URL delegates with the requested TTL', async () => {
    const client = fakeClient(() => ({}));
    const presigner = vi.fn(async () => 'https://signed.example/upload');
    const adapter = new S3StorageAdapter(storageConfig(), client, presigner);

    await expect(adapter.createSignedUploadUrl({
      bucket: 'dz23-storage',
      key: 'tenants/t1/file.txt',
      ttlSeconds: 120,
      contentType: 'text/plain',
    })).resolves.toBe('https://signed.example/upload');

    expect(presigner).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ input: expect.objectContaining({ Key: 'tenants/t1/file.txt' }) }),
      { expiresIn: 120 },
    );
  });

  it('signed download URL delegates with the requested TTL', async () => {
    const client = fakeClient(() => ({}));
    const presigner = vi.fn(async () => 'https://signed.example/download');
    const adapter = new S3StorageAdapter(storageConfig(), client, presigner);

    await expect(adapter.createSignedDownloadUrl({
      bucket: 'dz23-storage',
      key: 'tenants/t1/file.txt',
      ttlSeconds: 60,
      contentType: 'text/plain',
      contentDisposition: 'attachment; filename="file.txt"',
    })).resolves.toBe('https://signed.example/download');

    expect(presigner).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ input: expect.objectContaining({
        Key: 'tenants/t1/file.txt',
        ResponseContentType: 'text/plain',
        ResponseContentDisposition: 'attachment; filename="file.txt"',
      }) }),
      { expiresIn: 60 },
    );
  });

  it('uses the public MinIO endpoint for signed download URLs', async () => {
    const config = storageConfig({
      MINIO_INTERNAL_ENDPOINT: 'http://minio-internal:9000',
      MINIO_ENDPOINT: 'https://storage.dz23.com.br',
    });
    const client = fakeClient(() => ({}));
    let signedEndpoint: Awaited<ReturnType<NonNullable<S3Client['config']['endpoint']>>> | undefined;
    const presigner = vi.fn(async (signedClient: S3Client) => {
      signedEndpoint = await signedClient.config.endpoint?.();
      return 'https://storage.dz23.com.br/dz23-storage/tenants/t1/audio.ogg?signature=placeholder';
    });
    const adapter = new S3StorageAdapter(config, client, presigner);

    expect(config.endpoint).toBe('http://minio-internal:9000');
    expect(config.signedUrlEndpoint).toBe('https://storage.dz23.com.br');
    await expect(adapter.createSignedDownloadUrl({
      bucket: 'dz23-storage',
      key: 'tenants/t1/audio.ogg',
      ttlSeconds: 60,
    })).resolves.toContain('https://storage.dz23.com.br/');
    expect(signedEndpoint?.protocol).toBe('https:');
    expect(signedEndpoint?.hostname).toBe('storage.dz23.com.br');
  });

  it('StorageService enforces maximum signed URL TTL before presigning', async () => {
    const client = fakeClient(() => ({}));
    const presigner = vi.fn(async () => 'https://signed.example/download');
    const adapter = new S3StorageAdapter(storageConfig({ STORAGE_SIGNED_URL_TTL_SECONDS: '30' }), client, presigner);
    const service = new StorageService(
      ConfigService.fromEnv(validEnv({ STORAGE_SIGNED_URL_TTL_SECONDS: '30' })),
      adapter,
      adapter,
    );

    await expect(service.createSignedDownloadUrl({
      key: 'tenants/t1/file.txt',
      ttlSeconds: 31,
    })).rejects.toThrow('Signed URL TTL must be between 1 and 30 seconds.');
    expect(presigner).not.toHaveBeenCalled();
  });

  it('does not expose credentials through normalized errors', async () => {
    const secret = 'placeholder-minio-secret-key';
    const client = fakeClient(() => {
      throw new Error(`network failure with ${secret}`);
    });
    const adapter = new S3StorageAdapter(storageConfig({ MINIO_SECRET_KEY: secret }), client);

    try {
      await adapter.putObject({
        bucket: 'dz23-storage',
        key: 'tenants/t1/file.txt',
        body: 'hello',
      });
      throw new Error('Expected adapter to throw.');
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(error instanceof Error ? error.message : '').not.toContain(secret);
    }
  });
});
