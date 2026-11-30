import { createHash } from 'node:crypto';

import { sanitizeFilename } from '../objects/filename.js';
import {
  dangerousExtensions,
  dangerousMimeTypes,
  getUploadPolicy,
} from '../policies/upload-policy.js';

import type { StorageModule, UploadPolicy } from '../policies/upload-policy.js';

export type UploadValidationCode =
  | 'UPLOAD_ALLOWED'
  | 'UNKNOWN_STORAGE_MODULE'
  | 'FILENAME_UNSAFE'
  | 'FILE_EXTENSION_REQUIRED'
  | 'FILE_EXTENSION_BLOCKED'
  | 'MIME_TYPE_BLOCKED'
  | 'MIME_TYPE_NOT_ALLOWED'
  | 'EXTENSION_MIME_MISMATCH'
  | 'FILE_SIZE_MISMATCH'
  | 'FILE_SIGNATURE_MISMATCH'
  | 'FILE_TOO_LARGE'
  | 'FILE_CONTENT_INVALID'
  | 'METADATA_UNSAFE';

type UploadDeniedCode = Exclude<UploadValidationCode, 'UPLOAD_ALLOWED'>;

export type UploadMetadata = Record<string, string | number | boolean | null>;

export type ValidateUploadInput = {
  module: StorageModule;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  buffer?: Buffer | Uint8Array;
  metadata?: Record<string, unknown>;
};

export type UploadAuditPayload = {
  module: StorageModule;
  originalFilename: string;
  normalizedFilename?: string;
  mimeType: string;
  sizeBytes: number;
  allowed: boolean;
  code: UploadValidationCode;
  reason?: string;
  sha256?: string;
  metadataKeys: string[];
  timestamp: string;
};

export type UploadValidationResult = {
  allowed: boolean;
  normalizedFilename?: string;
  code: UploadValidationCode;
  reason?: string;
  sha256?: string;
  audit: UploadAuditPayload;
};

const metadataKeyPattern = /^[a-zA-Z0-9_.-]{1,64}$/;
const blockedMetadataKeyFragments = ['password', 'secret', 'token', 'authorization', 'cookie'];
const maxMetadataStringLength = 512;

export function validateUpload(input: ValidateUploadInput): UploadValidationResult {
  const policy = getUploadPolicy(input.module);
  const sha256 = input.buffer ? createSha256(input.buffer) : undefined;
  const metadataKeys = input.metadata ? Object.keys(input.metadata).sort() : [];
  const baseAudit = {
    module: input.module,
    originalFilename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    metadataKeys,
    timestamp: new Date().toISOString(),
    ...(sha256 ? { sha256 } : {}),
  };

  let normalizedFilename: string;
  try {
    normalizedFilename = sanitizeFilename(input.filename);
  } catch {
    return deny(baseAudit, 'FILENAME_UNSAFE', 'Filename is unsafe.');
  }

  const extensionValidation = validateExtension(normalizedFilename, policy);
  if (!extensionValidation.allowed) {
    return deny(
      { ...baseAudit, normalizedFilename },
      extensionValidation.code,
      extensionValidation.reason,
    );
  }

  const mimeType = input.mimeType.trim().toLowerCase();
  if (dangerousMimeTypes.has(mimeType)) {
    return deny({ ...baseAudit, normalizedFilename }, 'MIME_TYPE_BLOCKED', 'MIME type is blocked.');
  }

  if (!policy.allowedMimeTypes.includes(mimeType)) {
    return deny({ ...baseAudit, normalizedFilename }, 'MIME_TYPE_NOT_ALLOWED', 'MIME type is not allowed.');
  }

  const allowedExtensions = policy.allowedExtensionsByMime[mimeType] ?? [];
  if (!allowedExtensions.includes(extensionValidation.extension)) {
    return deny(
      { ...baseAudit, normalizedFilename },
      'EXTENSION_MIME_MISMATCH',
      'File extension does not match MIME type.',
    );
  }

  if (input.buffer && input.buffer.byteLength !== input.sizeBytes) {
    return deny(
      { ...baseAudit, normalizedFilename },
      'FILE_SIZE_MISMATCH',
      'Declared file size does not match uploaded content.',
    );
  }

  if (input.sizeBytes > policy.maxSizeBytes) {
    return deny({ ...baseAudit, normalizedFilename }, 'FILE_TOO_LARGE', 'File size exceeds module policy.');
  }

  if (!isSafeMetadata(input.metadata)) {
    return deny({ ...baseAudit, normalizedFilename }, 'METADATA_UNSAFE', 'Metadata contains unsafe keys or values.');
  }

  if (input.buffer && !matchesDeclaredContent(input.buffer, mimeType)) {
    return deny(
      { ...baseAudit, normalizedFilename },
      'FILE_SIGNATURE_MISMATCH',
      'File content does not match the declared MIME type.',
    );
  }

  return allow({
    ...baseAudit,
    normalizedFilename,
  });
}

function matchesDeclaredContent(buffer: Buffer | Uint8Array, mimeType: string): boolean {
  const bytes = Buffer.from(buffer);
  switch (mimeType) {
    case 'image/png':
      return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg':
      return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8
        && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
    case 'image/webp':
      return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    case 'application/pdf':
      return bytes.length >= 8 && bytes.toString('ascii', 0, 5) === '%PDF-'
        && bytes.subarray(Math.max(0, bytes.length - 1_024)).includes(Buffer.from('%%EOF'));
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return isOfficeOpenXml(bytes, 'word/');
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return isOfficeOpenXml(bytes, 'xl/');
    case 'text/csv':
      return isUtf8Text(bytes);
    default:
      return false;
  }
}

function isOfficeOpenXml(bytes: Buffer, requiredDirectory: 'word/' | 'xl/'): boolean {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || ![0x03, 0x05, 0x07].includes(bytes[2] ?? -1)) return false;
  const tailStart = Math.max(0, bytes.length - 65_557);
  const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < tailStart || eocd + 22 > bytes.length) return false;
  const centralDirectorySize = bytes.readUInt32LE(eocd + 12);
  const centralDirectoryOffset = bytes.readUInt32LE(eocd + 16);
  if (centralDirectorySize > bytes.length || centralDirectoryOffset + centralDirectorySize > bytes.length) return false;

  const names = new Set<string>();
  let offset = centralDirectoryOffset;
  const end = centralDirectoryOffset + centralDirectorySize;
  while (offset + 46 <= end) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) return false;
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > end || nameLength === 0) return false;
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength).replace(/\\/gu, '/');
    if (name.startsWith('/') || name.split('/').includes('..') || name.includes('\0')) return false;
    names.add(name);
    offset = next;
  }
  return offset === end && names.has('[Content_Types].xml') && [...names].some((name) => name.startsWith(requiredDirectory));
}

function isUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let disallowedControls = 0;
    for (const character of text) {
      const code = character.charCodeAt(0);
      if (code < 32 && code !== 9 && code !== 10 && code !== 13) disallowedControls += 1;
    }
    return disallowedControls === 0;
  } catch {
    return false;
  }
}

function validateExtension(
  filename: string,
  policy: UploadPolicy,
): { allowed: true; extension: string } | { allowed: false; code: UploadDeniedCode; reason: string } {
  const parts = filename.toLowerCase().split('.');

  if (parts.length < 2 || !parts.at(-1)) {
    return policy.requireExtension
      ? { allowed: false, code: 'FILE_EXTENSION_REQUIRED', reason: 'File extension is required.' }
      : { allowed: true, extension: '' };
  }

  const extension = parts.at(-1) as string;
  const allExtensions = parts.slice(1);

  if (allExtensions.some((item) => dangerousExtensions.has(item))) {
    return { allowed: false, code: 'FILE_EXTENSION_BLOCKED', reason: 'File extension is blocked.' };
  }

  return { allowed: true, extension };
}

function isSafeMetadata(metadata?: Record<string, unknown>): metadata is UploadMetadata | undefined {
  if (!metadata) {
    return true;
  }

  return Object.entries(metadata).every(([key, value]) => {
    const normalizedKey = key.toLowerCase();

    if (!metadataKeyPattern.test(key)) {
      return false;
    }

    if (blockedMetadataKeyFragments.some((fragment) => normalizedKey.includes(fragment))) {
      return false;
    }

    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      return true;
    }

    return typeof value === 'string' && value.length <= maxMetadataStringLength && !value.includes('\0');
  });
}

function createSha256(buffer: Buffer | Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function allow(audit: Omit<UploadAuditPayload, 'allowed' | 'code'>): UploadValidationResult {
  return {
    allowed: true,
    code: 'UPLOAD_ALLOWED',
    ...(audit.normalizedFilename ? { normalizedFilename: audit.normalizedFilename } : {}),
    ...(audit.sha256 ? { sha256: audit.sha256 } : {}),
    audit: {
      ...audit,
      allowed: true,
      code: 'UPLOAD_ALLOWED',
    },
  };
}

function deny(
  audit: Omit<UploadAuditPayload, 'allowed' | 'code' | 'reason'>,
  code: UploadDeniedCode,
  reason: string,
): UploadValidationResult {
  return {
    allowed: false,
    code,
    reason,
    ...(audit.normalizedFilename ? { normalizedFilename: audit.normalizedFilename } : {}),
    ...(audit.sha256 ? { sha256: audit.sha256 } : {}),
    audit: {
      ...audit,
      allowed: false,
      code,
      reason,
    },
  };
}
