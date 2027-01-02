import { pagePath, readAllPages } from '@/lib/all-pages';
import { api } from '@/lib/api';

export type StoredDocumentDto = { id: string; filename: string; mimeType: string; sizeBytes: number; sha256: string; status: string; createdAt: string };
type Envelope<T> = { data: T };
type UploadResponse = { uploadSession: { id: string }; uploadUrl: string };
const companyQuery = (companyId: string) => `?companyId=${encodeURIComponent(companyId)}`;

export const DocumentsApiClient = {
  async list(companyId: string) {
    return readAllPages((page) => api.get<Envelope<StoredDocumentDto[]> & { meta?: { hasMore?: boolean } }>(pagePath(`/api/storage/documents${companyQuery(companyId)}`, page), { retry: false, skipGlobalErrorHandler: true }));
  },
  async upload(companyId: string, file: File): Promise<StoredDocumentDto> {
    const bytes = await file.arrayBuffer(); const hash = await crypto.subtle.digest('SHA-256', bytes); const sha256 = [...new Uint8Array(hash)].map((value) => value.toString(16).padStart(2, '0')).join('');
    const requested = (await api.post<Envelope<UploadResponse>>(`/api/documents/uploads${companyQuery(companyId)}`, { filename: file.name, mimeType: file.type || 'application/octet-stream', sizeBytes: file.size, sha256 }, { retry: false, idempotencyKey: `document-upload:${crypto.randomUUID()}`, skipGlobalErrorHandler: true })).data;
    return (await api.post<Envelope<StoredDocumentDto>>(`/api/documents/uploads/${encodeURIComponent(requested.uploadSession.id)}/content${companyQuery(companyId)}`, { contentBase64: arrayBufferToBase64(bytes) }, { retry: false, idempotencyKey: `document-content:${requested.uploadSession.id}`, skipGlobalErrorHandler: true })).data;
  },
  async downloadUrl(companyId: string, documentId: string) { return (await api.post<Envelope<{ document: StoredDocumentDto; downloadUrl: string }>>(`/api/documents/${encodeURIComponent(documentId)}/download-url${companyQuery(companyId)}`, {}, { retry: false, skipGlobalErrorHandler: true })).data; },
  async remove(companyId: string, documentId: string) { return (await api.delete<Envelope<StoredDocumentDto>>(`/api/documents/${encodeURIComponent(documentId)}/file${companyQuery(companyId)}`, { retry: false, skipGlobalErrorHandler: true })).data; },
};

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}
