import type { AssetAuditEvent, AssetScope, TenantAsset } from './asset.types.js';

/** SEG-13: nome e caminho de quem perdeu também o nome (o caminho guardava o nome original). */
export const ERASED_ASSET_FILENAME = 'arquivo-apagado';
export const erasedAssetKey = (id: string): string => `apagado/${id}`;

export interface AssetRepository {
  findById(scope: AssetScope, id: string): Promise<TenantAsset | undefined>;
  create(asset: TenantAsset, audit: AssetAuditEvent): Promise<TenantAsset>;
  markReady(input: { scope: AssetScope; id: string; completedAt: Date; audit: AssetAuditEvent }): Promise<TenantAsset | undefined>;
  /** `forgetName`: troca também o nome e o caminho, mesmo do que já estava excluído. */
  markDeleted(input: { scope: AssetScope; id: string; deletedAt: Date; forgetName?: boolean; audit: AssetAuditEvent }): Promise<TenantAsset | undefined>;
  listAudit(scope: AssetScope): Promise<AssetAuditEvent[]>;
}
