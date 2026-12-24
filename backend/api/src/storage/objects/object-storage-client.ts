export type PutObjectInput = {
  bucket: string;
  key: string;
  body: Buffer | Uint8Array | string;
  contentType?: string;
};

export type StoredObject = {
  key: string;
  body: Uint8Array;
  contentType?: string;
};

export type ListObjectsInput = {
  bucket: string;
  prefix?: string;
  /** Uma página: o S3 devolve no máximo 1.000. */
  limit?: number;
  /** Continua depois desta chave, na ordem do nome. */
  startAfter?: string;
};

export interface ObjectStorageClient {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  bucketExists(bucket: string): Promise<boolean>;
  putObject(input: PutObjectInput): Promise<void>;
  getObject(bucket: string, key: string): Promise<StoredObject>;
  deleteObject(bucket: string, key: string): Promise<void>;
  listObjects(input: ListObjectsInput): Promise<string[]>;
}

export class DisconnectedObjectStorageClient implements ObjectStorageClient {
  async connect(): Promise<void> {
    return Promise.resolve();
  }

  async disconnect(): Promise<void> {
    return Promise.resolve();
  }

  async bucketExists(): Promise<boolean> {
    throw new Error('Storage client is not connected.');
  }

  async putObject(): Promise<void> {
    throw new Error('Storage client is not connected.');
  }

  async getObject(): Promise<StoredObject> {
    throw new Error('Storage client is not connected.');
  }

  async deleteObject(): Promise<void> {
    throw new Error('Storage client is not connected.');
  }

  async listObjects(): Promise<string[]> {
    throw new Error('Storage client is not connected.');
  }
}
