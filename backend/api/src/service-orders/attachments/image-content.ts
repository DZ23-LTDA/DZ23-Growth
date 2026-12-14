/**
 * F5-E1: conferência da foto pelo CONTEÚDO (assinatura de bytes, cabeçalho e dimensões seguras — o conferidor do
 * armazenamento da F0), nunca só pelo nome. O tipo declarado, o detectado e a extensão (se houver) precisam bater.
 */
import { validateFileContent } from '../../storage/index.js';
import { MAX_PHOTO_BYTES, MAX_SIGNATURE_BYTES, SERVICE_ORDER_PHOTO_MIME_TYPES } from '../service-order.types.js';
import { ServiceOrderError } from '../service-order.errors.js';

import type { ServiceOrderPhotoMimeType } from '../service-order.types.js';

const EXTENSIONS: Readonly<Record<ServiceOrderPhotoMimeType, readonly string[]>> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
};

export function extensionOf(mimeType: ServiceOrderPhotoMimeType): string {
  return EXTENSIONS[mimeType][0]!;
}

/** O tipo que o conteúdo é, entre JPEG, PNG e WebP; `null` = nenhum deles. */
export function detectImageType(body: Uint8Array): ServiceOrderPhotoMimeType | null {
  for (const mimeType of SERVICE_ORDER_PHOTO_MIME_TYPES) {
    const result = validateFileContent(body, mimeType);
    if (result.valid && result.derivedMimeType === mimeType) return mimeType;
  }
  return null;
}

export function assertPhoto(input: { mimeType: unknown; filename?: unknown; body: unknown }): ServiceOrderPhotoMimeType {
  if (!(input.body instanceof Uint8Array) || input.body.byteLength === 0) throw new ServiceOrderError('SERVICE_ORDER_PHOTO_INVALID');
  if (input.body.byteLength > MAX_PHOTO_BYTES) throw new ServiceOrderError('SERVICE_ORDER_PHOTO_TOO_LARGE', { maxBytes: MAX_PHOTO_BYTES });
  const declared = typeof input.mimeType === 'string' ? input.mimeType.trim().toLowerCase() : '';
  if (!(SERVICE_ORDER_PHOTO_MIME_TYPES as readonly string[]).includes(declared)) throw new ServiceOrderError('SERVICE_ORDER_PHOTO_INVALID', { reason: 'tipo' });
  const detected = detectImageType(input.body);
  if (detected === null || detected !== declared) throw new ServiceOrderError('SERVICE_ORDER_PHOTO_INVALID', { reason: 'conteudo' });
  if (input.filename !== undefined && input.filename !== null) {
    const match = typeof input.filename === 'string' ? /\.([A-Za-z0-9]{1,8})$/u.exec(input.filename.trim()) : null;
    if (!match || !EXTENSIONS[detected].includes(match[1]!.toLowerCase())) throw new ServiceOrderError('SERVICE_ORDER_PHOTO_INVALID', { reason: 'extensao' });
  }
  return detected;
}

export function assertSignaturePng(body: unknown): Uint8Array {
  if (!(body instanceof Uint8Array) || body.byteLength === 0 || body.byteLength > MAX_SIGNATURE_BYTES || detectImageType(body) !== 'image/png') {
    throw new ServiceOrderError('SERVICE_ORDER_SIGNATURE_INVALID', { maxBytes: MAX_SIGNATURE_BYTES });
  }
  return body;
}
