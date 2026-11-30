import type { AssetAuditEvent, AssetScope, TenantAsset } from './asset.types.js';

export interface AssetRepository {
  findById(scope: AssetScope, id: string): Promise<TenantAsset | undefined>;
  create(asset: TenantAsset, audit: AssetAuditEvent): Promise<TenantAsset>;
  markReady(input: { scope: AssetScope; id: string; completedAt: Date; audit: AssetAuditEvent }): Promise<TenantAsset | undefined>;
  markDeleted(input: { scope: AssetScope; id: string; deletedAt: Date; audit: AssetAuditEvent }): Promise<TenantAsset | undefined>;
  listAudit(scope: AssetScope): Promise<AssetAuditEvent[]>;
}
