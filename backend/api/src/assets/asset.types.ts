export type AssetScope = { tenantId: string; companyId: string };
export type AssetPurpose = 'logo' | 'onboarding' | 'attachment';
export type AssetStatus = 'pending' | 'ready' | 'deleted';

export type TenantAsset = AssetScope & {
  id: string;
  purpose: AssetPurpose;
  objectKey: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  status: AssetStatus;
  createdBy: string;
  createdAt: Date;
  completedAt?: Date;
  deletedAt?: Date;
};

export type AssetAuditEvent = AssetScope & {
  id: string;
  assetId: string;
  actorId: string;
  action: 'asset.upload_requested' | 'asset.completed' | 'asset.deleted';
  requestId: string;
  occurredAt: Date;
};

export class AssetError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'AssetError';
  }
}

/** Arquivo inexistente ou fora do alcance de quem pede: a mesma resposta. */
export const assetNotFound = () => new AssetError('ASSET_NOT_FOUND', 'Asset was not found.', 404);
