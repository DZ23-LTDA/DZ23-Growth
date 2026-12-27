import { ERASED_ASSET_FILENAME, erasedAssetKey } from './asset.repository.js';
import type { AssetRepository } from './asset.repository.js';
import type { AssetAuditEvent, AssetScope, TenantAsset } from './asset.types.js';

export class InMemoryAssetRepository implements AssetRepository {
  readonly assets: TenantAsset[] = [];
  readonly audit: AssetAuditEvent[] = [];
  async findById(scope: AssetScope, id: string) { const found = this.assets.find((item) => item.id === id && same(item, scope)); return found ? copy(found) : undefined; }
  async create(asset: TenantAsset, audit: AssetAuditEvent) { this.assets.push(copy(asset)); this.audit.push({ ...audit }); return copy(asset); }
  async markReady(input: Parameters<AssetRepository['markReady']>[0]) { const asset = this.assets.find((item) => item.id === input.id && same(item, input.scope) && item.status === 'pending'); if (!asset) return undefined; asset.status = 'ready'; asset.completedAt = input.completedAt; this.audit.push({ ...input.audit }); return copy(asset); }
  async markDeleted(input: Parameters<AssetRepository['markDeleted']>[0]) { const asset = this.assets.find((item) => item.id === input.id && same(item, input.scope) && (input.forgetName === true || item.status !== 'deleted')); if (!asset) return undefined; asset.status = 'deleted'; asset.deletedAt ??= input.deletedAt; if (input.forgetName) { asset.filename = ERASED_ASSET_FILENAME; asset.objectKey = erasedAssetKey(asset.id); } this.audit.push({ ...input.audit }); return copy(asset); }
  async listAudit(scope: AssetScope) { return this.audit.filter((item) => same(item, scope)).map((item) => ({ ...item })); }
}
function same(value: AssetScope, scope: AssetScope) { return value.tenantId === scope.tenantId && value.companyId === scope.companyId; }
function copy(value: TenantAsset): TenantAsset { return { ...value }; }
