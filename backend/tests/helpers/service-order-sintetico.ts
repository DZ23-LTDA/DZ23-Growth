/*
 * F5-E1: fixtures SINTETICO da ordem de serviço (nada real): imagens mínimas válidas para o conferidor de conteúdo do
 * armazenamento (JPEG, PNG e WebP com o rótulo SINTETICO dentro), um "PDF" SINTETICO, armazenamento em memória e o
 * contexto de teste do serviço (trilha capturada, relógio fixo).
 */
import { createHash } from 'node:crypto';

import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { ServiceOrderContext, ServiceOrderStorage } from '../../api/src/service-orders/index.js';

const LABEL = Buffer.from('SINTETICO', 'ascii');

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}

/** PNG 1×1 com um bloco tEXt "SINTETICO" (o conferidor não confere CRC). `extra` muda o conteúdo (outro sha256). */
export function syntheticPng(extra = ''): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('tEXt', Buffer.concat([LABEL, Buffer.from(extra, 'ascii')])),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01])),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

/** JPEG 1×1 com um comentário (COM) "SINTETICO". */
export function syntheticJpeg(extra = ''): Uint8Array {
  const comment = Buffer.concat([LABEL, Buffer.from(extra, 'ascii')]);
  const commentLength = Buffer.alloc(2);
  commentLength.writeUInt16BE(comment.length + 2);
  return new Uint8Array(Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xfe]), commentLength, comment,
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00]),
    Buffer.from([0xff, 0xd9]),
  ]));
}

/** WebP sem perda (VP8L) 1×1, com o rótulo SINTETICO no fim do contêiner. */
export function syntheticWebp(): Uint8Array {
  const body = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    Buffer.from('VP8L', 'ascii'),
    Buffer.from([0x05, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x00]),
    LABEL,
    Buffer.alloc(6),
  ]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return new Uint8Array(Buffer.concat([Buffer.from('RIFF', 'ascii'), size, body]));
}

/** "PDF" SINTETICO (para a foto com extensão .jpg e conteúdo de PDF). */
export function syntheticPdf(): Uint8Array {
  return new Uint8Array(Buffer.from('%PDF-1.4\n% SINTETICO ordem de servico\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n', 'latin1'));
}

export const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** Armazenamento em memória (objetos e URLs assinadas SINTETICO). `failPut` simula o armazenamento fora do ar. */
export class MemoryServiceOrderStorage implements ServiceOrderStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  readonly deleted: string[] = [];
  failPut = false;

  async putObject(input: { key: string; body: Buffer; contentType: string }): Promise<void> {
    if (this.failPut) throw Object.assign(new Error('armazenamento SINTETICO fora do ar'), { code: 'STORAGE_UNAVAILABLE' });
    this.objects.set(input.key, { body: Buffer.from(input.body), contentType: input.contentType });
  }

  async deleteObject(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }

  async createSignedDownloadUrl(input: { key: string; ttlSeconds: number; contentType?: string; contentDisposition?: string }): Promise<string> {
    return `https://armazenamento.sintetico/${encodeURIComponent(input.key)}?ttl=${input.ttlSeconds}`;
  }
}

export type CapturedAudit = { event: AuditEvent; inTransaction: boolean };

/** Contexto do serviço para os testes sem HTTP: trilha capturada (com ou sem transação). */
export function serviceOrderContext(
  scope: { tenantId: string; companyId: string },
  actorId: string,
  options: { ownOnly?: boolean; unitIds?: readonly string[] | null; audits?: CapturedAudit[] } = {},
): ServiceOrderContext {
  return {
    ...scope,
    actorId,
    requestId: `req-${actorId}`,
    ownOnly: options.ownOnly ?? false,
    unitIds: options.unitIds ?? null,
    audit: async (event, transaction) => {
      options.audits?.push({ event, inTransaction: transaction !== undefined });
    },
  };
}
