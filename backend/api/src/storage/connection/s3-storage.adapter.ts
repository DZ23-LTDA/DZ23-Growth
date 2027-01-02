import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { NodeHttpHandler } from '@smithy/node-http-handler';

import { normalizeStorageError } from '../storage.errors.js';

import type { StorageConnectionConfig } from './storage.config.js';
import type {
  ListObjectsInput,
  ObjectStorageClient,
  PutObjectInput,
  StoredObject,
} from '../objects/object-storage-client.js';
import type { SignedUrlInput, SignedUrlService } from '../signed-url/signed-url-service.js';

type S3SendClient = Pick<S3Client, 'send' | 'destroy'>;
type Presigner = typeof getSignedUrl;

const defaultTimeoutMs = 1_500;
/** Prazo do apagamento inteiro, com as repetições: menor que o tempo em que o banco solta a trava de quem ficou calado (held-connection.ts). */
const deleteTimeoutMs = 5_000;

export class S3StorageAdapter implements ObjectStorageClient, SignedUrlService {
  private readonly signedUrlClient: S3SendClient;

  constructor(
    private readonly config: StorageConnectionConfig,
    private readonly client: S3SendClient = createS3Client(config),
    private readonly presigner: Presigner = getSignedUrl,
  ) {
    this.signedUrlClient = createS3Client({
      ...config,
      endpoint: config.signedUrlEndpoint,
    }, {
      preserveEndpointProtocol: true,
    });
  }

  async connect(): Promise<void> {
    return Promise.resolve();
  }

  async disconnect(): Promise<void> {
    this.client.destroy();
    this.signedUrlClient.destroy();
  }

  async bucketExists(bucket: string): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: bucket }));

      return true;
    } catch (error) {
      throw normalizeStorageError(error, 'BUCKET_NOT_FOUND');
    }
  }

  async putObject(input: PutObjectInput): Promise<void> {
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
      }));
    } catch (error) {
      throw normalizeStorageError(error, 'STORAGE_UNAVAILABLE');
    }
  }

  async getObject(bucket: string, key: string): Promise<StoredObject> {
    try {
      const output = await this.client.send(new GetObjectCommand({
        Bucket: bucket,
        Key: key,
      }));

      return {
        key,
        body: await toUint8Array(output.Body),
        ...(output.ContentType ? { contentType: output.ContentType } : {}),
      };
    } catch (error) {
      throw normalizeStorageError(error, 'OBJECT_NOT_FOUND');
    }
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }), { abortSignal: AbortSignal.timeout(deleteTimeoutMs) });
    } catch (error) {
      throw normalizeStorageError(error, 'STORAGE_UNAVAILABLE');
    }
  }

  async listObjects(input: ListObjectsInput): Promise<string[]> {
    try {
      const prefix = validateObjectPrefix(input.prefix);
      const output = await this.client.send(new ListObjectsV2Command({
        Bucket: input.bucket,
        Prefix: prefix,
        MaxKeys: input.limit,
        StartAfter: input.startAfter,
      }));

      return output.Contents?.flatMap((item) => (item.Key ? [item.Key] : [])) ?? [];
    } catch (error) {
      throw normalizeStorageError(error, 'STORAGE_UNAVAILABLE');
    }
  }

  async createSignedUploadUrl(input: SignedUrlInput): Promise<string> {
    try {
      return await this.presigner(
        this.signedUrlClient as S3Client,
        new PutObjectCommand({
          Bucket: input.bucket,
          Key: input.key,
          ContentType: input.contentType,
        }),
        { expiresIn: input.ttlSeconds },
      );
    } catch (error) {
      throw normalizeStorageError(error, 'SIGNED_URL_ERROR');
    }
  }

  async createSignedDownloadUrl(input: SignedUrlInput): Promise<string> {
    try {
      return await this.presigner(
        this.signedUrlClient as S3Client,
        new GetObjectCommand({
          Bucket: input.bucket,
          Key: input.key,
          ResponseContentType: input.contentType,
          ResponseContentDisposition: input.contentDisposition,
        }),
        { expiresIn: input.ttlSeconds },
      );
    } catch (error) {
      throw normalizeStorageError(error, 'SIGNED_URL_ERROR');
    }
  }
}

export function createS3StorageAdapter(config: StorageConnectionConfig): S3StorageAdapter {
  return new S3StorageAdapter(config);
}

function createS3Client(
  config: StorageConnectionConfig,
  options: { preserveEndpointProtocol?: boolean } = {},
): S3Client {
  return new S3Client({
    region: config.region,
    endpoint: resolveEndpoint(config, options),
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKey,
      secretAccessKey: config.secretKey,
    },
    requestHandler: new NodeHttpHandler({
      connectionTimeout: defaultTimeoutMs,
      requestTimeout: defaultTimeoutMs,
    }),
  });
}

function resolveEndpoint(
  config: StorageConnectionConfig,
  options: { preserveEndpointProtocol?: boolean } = {},
): string {
  const endpoint = new URL(config.endpoint);
  if (!options.preserveEndpointProtocol) {
    endpoint.protocol = config.useSsl ? 'https:' : 'http:';
  }

  return endpoint.toString();
}

function validateObjectPrefix(prefix?: string): string | undefined {
  if (!prefix) {
    return undefined;
  }

  if (prefix.includes('..') || prefix.startsWith('/') || prefix.startsWith('\\') || prefix.includes('\0')) {
    throw normalizeStorageError(new Error('Unsafe storage prefix.'), 'STORAGE_UNAVAILABLE');
  }

  return prefix;
}

async function toUint8Array(body: unknown): Promise<Uint8Array> {
  if (!body) {
    return new Uint8Array();
  }

  if (body instanceof Uint8Array) {
    return body;
  }

  if (typeof body === 'string') {
    return Buffer.from(body);
  }

  if (hasTransformToByteArray(body)) {
    return body.transformToByteArray();
  }

  if (isAsyncIterable(body)) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of body) {
      chunks.push(chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk)));
    }

    return Buffer.concat(chunks);
  }

  throw new Error('Unsupported storage object body.');
}

function hasTransformToByteArray(body: unknown): body is { transformToByteArray: () => Promise<Uint8Array> } {
  return typeof body === 'object'
    && body !== null
    && 'transformToByteArray' in body
    && typeof body.transformToByteArray === 'function';
}

function isAsyncIterable(body: unknown): body is AsyncIterable<unknown> {
  return typeof body === 'object'
    && body !== null
    && Symbol.asyncIterator in body;
}
