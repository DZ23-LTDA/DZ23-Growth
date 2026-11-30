import { api } from '@/lib/api';

type Envelope<T> = { data: T };
type UploadRequest = { asset: { id: string }; uploadUrl: string };
const companyQuery = (companyId: string) => `?companyId=${encodeURIComponent(companyId)}`;
const unwrap = <T>(value: Envelope<T> | T): T => value && typeof value === 'object' && 'data' in value ? (value as Envelope<T>).data : value as T;

export const WhatsAppMediaApiClient = {
  async upload(companyId: string, file: File): Promise<{ assetId: string }> {
    const bytes = await readFile(file);
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = [...new Uint8Array(hash)].map((value) => value.toString(16).padStart(2, '0')).join('');
    const requested = unwrap(await api.post<Envelope<UploadRequest>>(
      `/api/assets/upload-requests${companyQuery(companyId)}`,
      { purpose: 'attachment', filename: file.name, mimeType: file.type || 'application/octet-stream', sizeBytes: file.size, sha256 },
      { retry: false, skipGlobalErrorHandler: true },
    ));
    const uploaded = await fetch(requested.uploadUrl, { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: bytes });
    if (!uploaded.ok) throw new Error(`Upload do anexo falhou (${uploaded.status}).`);
    await api.post(`/api/assets/${encodeURIComponent(requested.asset.id)}/complete${companyQuery(companyId)}`, {}, { retry: false, skipGlobalErrorHandler: true });
    return { assetId: requested.asset.id };
  },
};

function readFile(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Não foi possível ler o anexo.'));
    reader.onload = () => reader.result instanceof ArrayBuffer ? resolve(reader.result) : reject(new Error('Não foi possível ler o anexo.'));
    reader.readAsArrayBuffer(file);
  });
}
