import { api } from '@/lib/api';
export type BrandingDto = { brandName: string; primaryColor: string; logoAssetId?: string; logoUrl?: string; updatedAt?: string };
type Envelope<T> = { data: T };
type UploadRequest = { asset: { id: string } };
const unwrap = <T>(value: Envelope<T> | T): T => value && typeof value === 'object' && 'data' in value ? (value as Envelope<T>).data : value as T;
const companyQuery = (companyId: string) => `?companyId=${encodeURIComponent(companyId)}`;
export const BrandingApiClient = {
  async get(companyId: string) { return unwrap(await api.get<Envelope<BrandingDto>>(`/api/branding${companyQuery(companyId)}`, { retry: false, skipGlobalErrorHandler: true })); },
  async update(companyId: string, input: { brandName: string; primaryColor: string; logoAssetId?: string | null }) { return unwrap(await api.put<Envelope<BrandingDto>>(`/api/branding${companyQuery(companyId)}`, input, { retry: false, skipGlobalErrorHandler: true })); },
  async deleteAsset(companyId: string, assetId: string) { await api.delete(`/api/assets/${encodeURIComponent(assetId)}${companyQuery(companyId)}`, { retry: false, skipGlobalErrorHandler: true }); },
  async uploadLogo(companyId: string, file: File): Promise<{ assetId: string }> {
    const bytes = await readFile(file); const hash = await crypto.subtle.digest('SHA-256', bytes); const sha256 = [...new Uint8Array(hash)].map((value) => value.toString(16).padStart(2, '0')).join('');
    const requested = unwrap(await api.post<Envelope<UploadRequest>>(`/api/assets/upload-requests${companyQuery(companyId)}`, { purpose: 'logo', filename: file.name, mimeType: file.type, sizeBytes: file.size, sha256 }, { retry: false, skipGlobalErrorHandler: true }));
    await api.post(`/api/assets/${encodeURIComponent(requested.asset.id)}/content${companyQuery(companyId)}`, { contentBase64: arrayBufferToBase64(bytes) }, { retry: false, skipGlobalErrorHandler: true });
    return { assetId: requested.asset.id };
  },
};

function readFile(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onerror = () => reject(new Error('Nao foi possivel ler o logo.')); reader.onload = () => reader.result instanceof ArrayBuffer ? resolve(reader.result) : reject(new Error('Nao foi possivel ler o logo.')); reader.readAsArrayBuffer(file); });
}

function arrayBufferToBase64(bytes: ArrayBuffer): string { const view = new Uint8Array(bytes); let binary = ''; const chunk = 32_768; for (let offset = 0; offset < view.length; offset += chunk) binary += String.fromCharCode(...view.subarray(offset, offset + chunk)); return btoa(binary); }
