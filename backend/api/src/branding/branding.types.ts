export type BrandingScope = { tenantId: string; companyId: string };
export type TenantBranding = BrandingScope & { id: string; brandName: string; primaryColor: string; logoAssetId?: string; updatedBy: string; createdAt: Date; updatedAt: Date };
export type BrandingAuditEvent = BrandingScope & { id: string; brandingId: string; actorId: string; action: 'branding.updated'; requestId: string; occurredAt: Date };
export class BrandingError extends Error { constructor(readonly code: string, message: string, readonly statusCode = 400) { super(message); this.name = 'BrandingError'; } }
