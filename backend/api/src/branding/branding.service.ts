import { randomUUID } from 'node:crypto';
import { BrandingError } from './branding.types.js';
import type { AssetService } from '../assets/index.js';
import type { BrandingRepository } from './branding.repository.js';
import type { BrandingScope, TenantBranding } from './branding.types.js';

export class BrandingService {
  constructor(private readonly repository: BrandingRepository, private readonly assets: AssetService, private readonly now: () => Date = () => new Date()) {}
  async get(scope: BrandingScope): Promise<TenantBranding | undefined> { validateScope(scope); return this.repository.get(scope); }
  async update(input: BrandingScope & { brandName: string; primaryColor: string; logoAssetId?: string | null; actorId: string; requestId: string }): Promise<TenantBranding> {
    validateScope(input); const existing = await this.repository.get(input); const now = this.now();
    if (input.logoAssetId) { const logo = await this.assets.get(input, input.logoAssetId); if (logo.purpose !== 'logo' || logo.status !== 'ready') throw new BrandingError('BRANDING_LOGO_INVALID', 'Logo asset must be a ready logo in the same company.', 409); }
    const branding: TenantBranding = { id: existing?.id ?? randomUUID(), tenantId: input.tenantId, companyId: input.companyId, brandName: required(input.brandName, 80), primaryColor: color(input.primaryColor), ...(input.logoAssetId ? { logoAssetId: input.logoAssetId } : {}), updatedBy: required(input.actorId, 160), createdAt: existing?.createdAt ?? now, updatedAt: now };
    return this.repository.upsert(branding, { id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, brandingId: branding.id, actorId: branding.updatedBy, action: 'branding.updated', requestId: required(input.requestId, 160), occurredAt: now });
  }
}
function validateScope(scope: BrandingScope) { required(scope.tenantId, 160); required(scope.companyId, 160); }
function required(value: string, max: number) { const normalized = value.trim(); if (!normalized || normalized.length > max) throw new BrandingError('BRANDING_INPUT_INVALID', 'Branding input is invalid.', 400); return normalized; }
function color(value: string) { const normalized = value.trim().toLowerCase(); if (!/^#[0-9a-f]{6}$/u.test(normalized)) throw new BrandingError('BRANDING_COLOR_INVALID', 'Primary color must use #RRGGBB.', 400); return normalized; }
