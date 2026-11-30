export interface BucketManager {
  exists(bucket: string): Promise<boolean>;
}

export class ObjectStorageBucketManager implements BucketManager {
  constructor(private readonly bucketExists: (bucket: string) => Promise<boolean>) {}

  async exists(bucket: string): Promise<boolean> {
    return this.bucketExists(bucket);
  }
}
