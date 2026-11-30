export type StoragePolicyAction =
  | 'bucket:read'
  | 'object:read'
  | 'object:write'
  | 'object:delete'
  | 'signed-url:create';

export type StoragePolicy = {
  bucket: string;
  allowedPrefixes: string[];
  actions: StoragePolicyAction[];
};

export function createBucketScopedPolicy(bucket: string): StoragePolicy {
  return {
    bucket,
    allowedPrefixes: ['tenants/'],
    actions: ['bucket:read', 'object:read', 'object:write', 'object:delete', 'signed-url:create'],
  };
}
