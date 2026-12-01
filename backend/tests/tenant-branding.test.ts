import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { AssetService, InMemoryAssetRepository } from '../api/src/assets/index.js';
import { BrandingService, InMemoryBrandingRepository } from '../api/src/branding/index.js';
import { buildTestApp } from './helpers/app.js';
import type { StorageService } from '../api/src/storage/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

const scopeA = { tenantId: 'tenant_1', companyId: 'company-1' };
const scopeB = { tenantId: 'tenant_1', companyId: 'company-2' };
function setup() { const assetRepository = new InMemoryAssetRepository(); const assets = new AssetService(assetRepository, {} as StorageService); const repository = new InMemoryBrandingRepository(); return { assetRepository, repository, service: new BrandingService(repository, assets, () => new Date('2026-07-25T21:00:00.000Z')) }; }

// F1-FIX14: marca é configuração (settings.edit); o gerente tem o perfil de administrador.
async function token(allowedCompanyIds = [{ companyId: 'company-1', tenantId: 'tenant_1' }]) { const now = Math.floor(Date.now() / 1000); return new SignJWT({ tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds } satisfies JwtClaimsPayload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars')); }

describe('tenant branding', () => {
  it('persists branding and audit in the exact tenant/company scope', async () => { const { repository, service } = setup(); const saved = await service.update({ ...scopeA, brandName: 'Marca A', primaryColor: '#AABBCC', actorId: 'owner-a', requestId: 'request-a' }); expect(saved).toMatchObject({ ...scopeA, brandName: 'Marca A', primaryColor: '#aabbcc' }); await expect(service.get(scopeB)).resolves.toBeUndefined(); expect(repository.audit).toEqual([expect.objectContaining({ ...scopeA, brandingId: saved.id, action: 'branding.updated' })]); });
  it('rejects a ready logo that belongs to another company', async () => { const { assetRepository, service } = setup(); assetRepository.assets.push({ id: '11111111-1111-4111-8111-111111111111', ...scopeB, purpose: 'logo', objectKey: 'tenants/tenant_1/companies/company-2/logos/logo.png', filename: 'logo.png', mimeType: 'image/png', sizeBytes: 1, sha256: 'a'.repeat(64), status: 'ready', createdBy: 'owner-b', createdAt: new Date() }); await expect(service.update({ ...scopeA, brandName: 'Marca A', primaryColor: '#aabbcc', logoAssetId: '11111111-1111-4111-8111-111111111111', actorId: 'owner-a', requestId: 'request-a' })).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND', statusCode: 404 }); });
  it('exposes authenticated GET/PUT and denies a company outside membership', async () => { const context = await buildTestApp(); try { const signed = await token(); const updated = await context.app.inject({ method: 'PUT', url: '/api/branding?companyId=company-1', headers: { authorization: `Bearer ${signed}` }, payload: { brandName: 'Marca API', primaryColor: '#123456' } }); expect(updated.statusCode).toBe(200); expect(updated.json().data).toMatchObject({ brandName: 'Marca API', primaryColor: '#123456' }); const read = await context.app.inject({ method: 'GET', url: '/api/branding?companyId=company-1', headers: { authorization: `Bearer ${signed}` } }); expect(read.statusCode).toBe(200); expect(read.json().data.brandName).toBe('Marca API'); const denied = await context.app.inject({ method: 'GET', url: '/api/branding?companyId=company-2', headers: { authorization: `Bearer ${signed}` } }); expect(denied.statusCode).toBe(403); } finally { await context.close(); } });
});
