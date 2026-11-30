import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { buildContentDisposition, getUploadPolicy, validateFileContent, validateUpload } from '../api/src/storage/index.js';

describe('Storage File Policy', () => {
  it('allows MIME and extension configured for documents', () => {
    const result = validateUpload({
      module: 'documents',
      filename: 'Relatorio Final.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      metadata: { origin: 'internal', reviewed: true },
    });

    expect(result).toMatchObject({
      allowed: true,
      code: 'UPLOAD_ALLOWED',
      normalizedFilename: 'Relatorio_Final.pdf',
    });
    expect(result.audit).toMatchObject({
      allowed: true,
      module: 'documents',
      metadataKeys: ['origin', 'reviewed'],
    });
  });

  it('blocks MIME not allowed for module', () => {
    const result = validateUpload({
      module: 'documents',
      filename: 'avatar.png',
      mimeType: 'image/png',
      sizeBytes: 1024,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'MIME_TYPE_NOT_ALLOWED',
    });
  });

  it('blocks size above module policy', () => {
    const result = validateUpload({
      module: 'avatars',
      filename: 'profile.png',
      mimeType: 'image/png',
      sizeBytes: (2 * 1024 * 1024) + 1,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'FILE_TOO_LARGE',
    });
  });

  it('blocks dangerous extensions', () => {
    const result = validateUpload({
      module: 'attachments',
      filename: 'installer.exe',
      mimeType: 'application/x-msdownload',
      sizeBytes: 1024,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'FILE_EXTENSION_BLOCKED',
    });
  });

  it('blocks dangerous double extensions', () => {
    const result = validateUpload({
      module: 'contracts',
      filename: 'contrato.pdf.exe',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'FILE_EXTENSION_BLOCKED',
    });
  });

  it('blocks filename path traversal', () => {
    const result = validateUpload({
      module: 'documents',
      filename: '../contrato.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'FILENAME_UNSAFE',
    });
  });

  it('blocks unsafe metadata', () => {
    const result = validateUpload({
      module: 'attachments',
      filename: 'file.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      metadata: { 'bad key': 'value' },
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'METADATA_UNSAFE',
    });
    expect(result.audit.metadataKeys).toEqual(['bad key']);
  });

  it('calculates SHA-256 when buffer is provided', () => {
    const buffer = Buffer.from('dz23-storage-file-policy');
    const expectedHash = createHash('sha256').update(buffer).digest('hex');
    const result = validateUpload({
      module: 'attachments',
      filename: 'file.csv',
      mimeType: 'text/csv',
      sizeBytes: buffer.byteLength,
      buffer,
    });

    expect(result).toMatchObject({
      allowed: true,
      sha256: expectedHash,
    });
    expect(result.audit.sha256).toBe(expectedHash);
  });

  it('rejects bytes that do not match the declared image MIME type', () => {
    const buffer = Buffer.from('<script>alert(1)</script>');
    const result = validateUpload({
      module: 'attachments', filename: 'image.png', mimeType: 'image/png', sizeBytes: buffer.byteLength, buffer,
    });

    expect(result).toMatchObject({ allowed: false, code: 'FILE_SIGNATURE_MISMATCH' });
  });

  it('accepts a PNG only when its binary signature is present', () => {
    const buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const result = validateUpload({
      module: 'logos', filename: 'brand.png', mimeType: 'image/png', sizeBytes: buffer.byteLength, buffer,
    });

    expect(result).toMatchObject({ allowed: true, code: 'UPLOAD_ALLOWED' });
  });

  it('rejects a fake PDF without an EOF marker', () => {
    const buffer = Buffer.from('%PDF-1.7\nmalicious or truncated');
    const result = validateUpload({
      module: 'documents', filename: 'report.pdf', mimeType: 'application/pdf', sizeBytes: buffer.byteLength, buffer,
    });

    expect(result).toMatchObject({ allowed: false, code: 'FILE_SIGNATURE_MISMATCH' });
  });

  it('rejects signature-only images and active PDF content during structural validation', () => {
    expect(validateFileContent(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'))
      .toMatchObject({ valid: false, code: 'FILE_CONTENT_INVALID' });
    expect(validateFileContent(Buffer.from('%PDF-1.7\n/JavaScript action\n%%EOF'), 'application/pdf'))
      .toMatchObject({ valid: false, code: 'FILE_CONTENT_INVALID' });
  });

  it('rejects binary CSV and creates injection-safe download dispositions', () => {
    expect(validateFileContent(Buffer.from([0x61, 0x00, 0x62]), 'text/csv'))
      .toMatchObject({ valid: false, code: 'FILE_CONTENT_INVALID' });
    expect(buildContentDisposition('relatorio"; unsafe.pdf', 'attachment')).toBe(
      'attachment; filename="relatorio__ unsafe.pdf"; filename*=UTF-8\'\'relatorio%22%3B%20unsafe.pdf',
    );
  });

  it('enforces policy per module', () => {
    expect(getUploadPolicy('avatars')).toMatchObject({
      maxSizeBytes: 2 * 1024 * 1024,
      allowedMimeTypes: expect.arrayContaining(['image/png', 'image/jpeg', 'image/webp']),
    });
    expect(getUploadPolicy('contracts')).toMatchObject({
      maxSizeBytes: 25 * 1024 * 1024,
      allowedMimeTypes: ['application/pdf'],
    });
  });

  it('blocks SVG as generic upload', () => {
    const result = validateUpload({
      module: 'attachments',
      filename: 'diagram.svg',
      mimeType: 'image/svg+xml',
      sizeBytes: 1024,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'FILE_EXTENSION_BLOCKED',
    });
  });

  it('blocks files without extension when module requires it', () => {
    const result = validateUpload({
      module: 'documents',
      filename: 'contract',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'FILE_EXTENSION_REQUIRED',
    });
  });

  it('blocks extension and MIME mismatch', () => {
    const result = validateUpload({
      module: 'attachments',
      filename: 'image.pdf',
      mimeType: 'image/png',
      sizeBytes: 1024,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: 'EXTENSION_MIME_MISMATCH',
    });
  });
});
