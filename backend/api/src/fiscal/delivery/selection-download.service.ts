/**
 * F4-SRV-TELAS (B): baixar a seleção da lista de notas num arquivo só (ZIP com XML autorizado, XML de eventos e PDF).
 *
 * `requestLink` (notas fiscais: ver — a mesma permissão do download individual): confere, na transação da empresa, que
 * TODAS as notas pedidas existem e são visíveis para a pessoa ("só os seus" pelo dono da operação de origem; senão 404 sem
 * dizer qual), aplica os limites (50 notas, 200 arquivos, 25 MiB pelo tamanho registrado), grava a trilha
 * `fiscal.selection.download_url` NA MESMA transação e devolve um link curto (300 s), assinado sem estado (HMAC com chave
 * derivada do segredo do servidor): `base64url(JSON{t,c,o,d,e}).assinatura` — só ids e o prazo.
 *
 * `open` (link público): confere assinatura e prazo, relê as notas e os arquivos COM o mesmo "só os seus" gravado no link,
 * lê cada arquivo guardado pelo DZ23 (G1) e confere o sha256 (divergência = nada sai) e monta o ZIP na hora, com
 * `manifesto.csv` e, se houver nota sem valor fiscal, `SEM-VALOR-FISCAL.txt`. Nenhum pacote derivado fica guardado.
 *
 * Nada de XML, chave ou valor em log; só ids, códigos e contagens.
 */

import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

import {
  FiscalDeliveryError,
  MAX_SELECTION_BYTES,
  MAX_SELECTION_DOCUMENTS,
  MAX_SELECTION_FILES,
  SELECTION_LINK_TTL_SECONDS,
} from './delivery.types.js';
import { manifestCsv } from './manifest.js';
import { buildZip } from './zip.js';

import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalDeliveryBackend } from './delivery.repository.js';
import type { FiscalDeliveryContext, FiscalDeliveryStorage, FiscalSelection, FiscalSelectionFile } from './delivery.types.js';
import type { FiscalDeliveryLogger } from './delivery.service.js';
import type { ManifestRow } from './manifest.js';

export interface FiscalSelectionDownloadDeps<Tx = unknown> {
  backend: FiscalDeliveryBackend<Tx>;
  storage: Pick<FiscalDeliveryStorage, 'getObject'>;
  clock: { now(): Date };
  /** Segredo (≥ 32 bytes) da assinatura; o mesmo dos links do envio, com outra derivação (HKDF). */
  linkSecret: string;
  publicBaseUrl: string;
  logger?: FiscalDeliveryLogger;
}

export interface FiscalSelectionLink {
  url: string;
  expiresInSeconds: number;
  /** Notas e arquivos que vão no ZIP; `missing` = notas pedidas sem arquivo guardado ainda. */
  documents: number;
  files: number;
  missing: string[];
}

type Claims = { tenantId: string; companyId: string; owner: string | null; documentIds: string[]; expiresAt: number };

const INFO = 'dz23:fiscal-selection-link:v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/u;
const SAFE_NAME = /^[A-Za-z0-9_-]{1,80}$/u;
const MAX_TOKEN_LENGTH = 4_000;
const NOTICE = 'Esta seleção tem nota de simulação ou homologação: sem valor fiscal. Não entregue à contabilidade como nota válida.\r\n';

const sha256Hex = (body: Uint8Array | Buffer) => createHash('sha256').update(body).digest('hex');

function hmacKey(secret: string): Buffer {
  if (Buffer.byteLength(secret, 'utf8') < 32) throw new Error('FISCAL_SELECTION_LINK_SECRET_WEAK');
  return Buffer.from(hkdfSync('sha256', secret, 'dz23-fiscal-selection', INFO, 32));
}

const signature = (secret: string, payload: string) => createHmac('sha256', hmacKey(secret)).update(payload, 'utf8').digest();

function signClaims(secret: string, claims: Claims): string {
  const payload = Buffer.from(JSON.stringify({ t: claims.tenantId, c: claims.companyId, o: claims.owner, d: claims.documentIds, e: claims.expiresAt }), 'utf8')
    .toString('base64url');
  return `${payload}.${signature(secret, payload).toString('base64url')}`;
}

function verifyClaims(secret: string, token: string, nowSeconds: number): Claims | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/u.test(parts[0]!) || !/^[A-Za-z0-9_-]{43}$/u.test(parts[1]!)) return null;
  const expected = signature(secret, parts[0]!);
  const given = Buffer.from(parts[1]!, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let value: { t?: unknown; c?: unknown; o?: unknown; d?: unknown; e?: unknown };
  try {
    value = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as typeof value;
  } catch {
    return null;
  }
  if (typeof value.t !== 'string' || !SEGMENT.test(value.t) || typeof value.c !== 'string' || !SEGMENT.test(value.c)
    || !(value.o === null || (typeof value.o === 'string' && value.o.length > 0 && value.o.length <= 200))
    || !Array.isArray(value.d) || value.d.length === 0 || value.d.length > MAX_SELECTION_DOCUMENTS || !value.d.every((id) => typeof id === 'string' && UUID.test(id))
    || typeof value.e !== 'number' || !Number.isInteger(value.e) || value.e < nowSeconds) return null;
  return { tenantId: value.t, companyId: value.c, owner: value.o, documentIds: value.d as string[], expiresAt: value.e };
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

function entryName(file: FiscalSelectionFile, accessKey: string | null): string {
  const base = accessKey && SAFE_NAME.test(accessKey) ? accessKey : file.documentId;
  const event = file.eventId && SAFE_NAME.test(file.eventId) ? `-${file.eventId}` : '';
  const directory = file.kind === 'pdf' ? 'pdf' : file.kind === 'xml_evento' ? 'eventos' : 'xml';
  return `${directory}/${base}${event}-${file.kind}-${file.sha256.slice(0, 16)}.${file.kind === 'pdf' ? 'pdf' : 'xml'}`;
}

function assertLimits(selection: FiscalSelection): void {
  const bytes = selection.files.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (selection.files.length > MAX_SELECTION_FILES || bytes > MAX_SELECTION_BYTES) throw new FiscalDeliveryError('FISCAL_SELECTION_TOO_LARGE');
}

export class FiscalSelectionDownloadService<Tx = unknown> {
  constructor(private readonly deps: FiscalSelectionDownloadDeps<Tx>) {}

  async requestLink(ctx: FiscalDeliveryContext, input: { documentIds: readonly string[] }): Promise<FiscalSelectionLink> {
    const ids = uniqueIds(input.documentIds);
    if (ids.length > MAX_SELECTION_DOCUMENTS) throw new FiscalDeliveryError('FISCAL_SELECTION_TOO_LARGE');
    if (ids.length === 0 || !ids.every((id) => UUID.test(id))) throw new FiscalDeliveryError('FISCAL_SELECTION_NOT_FOUND');
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const owner = ctx.ownOnly ? ctx.actorId : null;
    const expiresAt = Math.floor(this.deps.clock.now().getTime() / 1000) + SELECTION_LINK_TTL_SECONDS;
    return this.deps.backend.transaction(scope, async (tx) => {
      const selection = await this.deps.backend.repository.selection(tx, scope, { documentIds: ids, ...(owner === null ? {} : { owner }) });
      if (selection.documents.length !== ids.length) throw new FiscalDeliveryError('FISCAL_SELECTION_NOT_FOUND');
      if (selection.files.length === 0) throw new FiscalDeliveryError('FISCAL_SELECTION_EMPTY');
      assertLimits(selection);
      const withFiles = new Set(selection.files.map((file) => file.documentId));
      const missing = ids.filter((id) => !withFiles.has(id));
      await ctx.audit({
        action: 'fiscal.selection.download_url', resource: 'fiscal_document', recordId: ids[0]!,
        summary: `Link de download da seleção de ${ids.length} nota(s) por ${SELECTION_LINK_TTL_SECONDS} s.`,
        after: { documentIds: ids, files: selection.files.length, missing: missing.length, ttlSeconds: SELECTION_LINK_TTL_SECONDS },
      }, tx);
      const token = signClaims(this.deps.linkSecret, { tenantId: scope.tenantId, companyId: scope.companyId, owner, documentIds: ids, expiresAt });
      return {
        url: `${this.deps.publicBaseUrl.replace(/\/+$/u, '')}/api/public/fiscal/selection?t=${token}`,
        expiresInSeconds: SELECTION_LINK_TTL_SECONDS, documents: ids.length, files: selection.files.length, missing,
      };
    });
  }

  /** Link público: o ZIP montado na hora com os arquivos guardados (sha256 conferido). Qualquer falha do link é o mesmo 404. */
  async open(token: string): Promise<{ filename: string; body: Buffer }> {
    const claims = verifyClaims(this.deps.linkSecret, token, Math.floor(this.deps.clock.now().getTime() / 1000));
    if (!claims) throw new FiscalDeliveryError('FISCAL_SELECTION_LINK_INVALID');
    const scope: FiscalScope = { tenantId: claims.tenantId, companyId: claims.companyId };
    const selection = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.repository.selection(tx, scope, {
      documentIds: claims.documentIds, ...(claims.owner === null ? {} : { owner: claims.owner }),
    }));
    if (selection.documents.length !== claims.documentIds.length || selection.files.length === 0) throw new FiscalDeliveryError('FISCAL_SELECTION_LINK_INVALID');
    assertLimits(selection);
    const byId = new Map(selection.documents.map((document) => [document.id, document]));
    const entries: Array<{ name: string; data: Buffer }> = [];
    const manifest: ManifestRow[] = [];
    for (const file of selection.files) {
      let body: Buffer;
      try {
        body = Buffer.from((await this.deps.storage.getObject(file.objectKey)).body);
      } catch {
        throw new FiscalDeliveryError('FISCAL_SELECTION_STORAGE_UNAVAILABLE');
      }
      if (sha256Hex(body) !== file.sha256) {
        this.deps.logger?.error({ event: 'fiscal.selection.integrity_failed', fileId: file.fileId, kind: file.kind }, 'arquivo fiscal guardado não confere com o sha256 registrado');
        throw new FiscalDeliveryError('FISCAL_SELECTION_INTEGRITY');
      }
      const document = byId.get(file.documentId)!;
      const name = entryName(file, document.accessKey);
      entries.push({ name, data: body });
      manifest.push({ key: document.accessKey, kind: file.kind, status: document.status, valueCents: file.kind === 'xml_autorizado' ? document.documentCents : null, sha256: file.sha256, file: name });
    }
    const pack = [{ name: 'manifesto.csv', data: Buffer.from(manifestCsv(manifest), 'utf8') }, ...entries];
    if (selection.documents.some((document) => document.environment !== 'producao')) pack.push({ name: 'SEM-VALOR-FISCAL.txt', data: Buffer.from(NOTICE, 'utf8') });
    return { filename: 'notas-fiscais-selecao.zip', body: buildZip(pack, this.deps.clock.now()) };
  }
}
