import type { BrandingAuditEvent, BrandingScope, TenantBranding } from './branding.types.js';
export interface BrandingRepository { get(scope: BrandingScope): Promise<TenantBranding | undefined>; upsert(branding: TenantBranding, audit: BrandingAuditEvent): Promise<TenantBranding>; listAudit(scope: BrandingScope): Promise<BrandingAuditEvent[]>; }
