import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { InMemoryMessageChannel, StaticChannelResolver } from '../../api/src/dunning/channels/simulated.channels.js';
import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../../api/src/fiscal/archive/index.js';
import {
  FiscalBatchExportService,
  FiscalDeliveryService,
  inMemoryFiscalDeliveryBackend,
} from '../../api/src/fiscal/delivery/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../../api/src/fiscal/issuance/index.js';
import { MemoryArchiveStorage, archiveResolver, ArchiveFakeProvider, bytes, nfeProcXml, openNotasSimulatorXml, syntheticPdf } from './fiscal-archive-fakes.js';
import {
  FakeFiscalProvider,
  SINTETICO_CNPJ,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  rejectedOutcome,
} from './fiscal-issuance-fakes.js';

import type { FiscalDeliveryContext, FiscalDeliveryAuditEvent, FiscalExportContext } from '../../api/src/fiscal/delivery/index.js';
import type { FiscalActorContext, FiscalDocumentV2 } from '../../api/src/fiscal/issuance/index.js';
import type { FiscalEnvironment } from '../../api/src/fiscal/providers/index.js';

/*
 * F4-G2: ambiente SINTETICO sem rede e sem banco para o envio ao cliente e ao contador e para a exportação por competência.
 * Reaproveita o emissor falso da D4, o arquivo da G1 e o canal de e-mail simulado da régua (F3).
 */
export const DELIVERY_SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-sintetico' };
export const OTHER_SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-outra' };
export const PUBLIC_BASE_URL = 'https://api.dz23.test';
export const LINK_SECRET = 'segredo-sintetico-do-link-fiscal-0123456789abcdef';
export const CUSTOMER_EMAIL = 'maria.sintetica@cliente.exemplo.test';
export const ACCOUNTANT_EMAIL = 'contador.sintetico@contabilidade.exemplo.test';

/** Armazenamento em memória que também lê (a exportação lê os XML guardados). */
export class DeliveryStorage extends MemoryArchiveStorage {
  failGet = false;
  readonly deleted: string[] = [];

  async deleteObject(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }

  async getObject(key: string): Promise<{ key: string; body: Uint8Array }> {
    if (this.failGet) throw Object.assign(new Error('armazenamento fora (SINTETICO)'), { code: 'STORAGE_UNAVAILABLE' });
    const found = this.objects.get(key);
    if (!found) throw Object.assign(new Error('objeto inexistente (SINTETICO)'), { code: 'STORAGE_NOT_FOUND' });
    return { key, body: new Uint8Array(found.body) };
  }
}

export interface DeliveryEnvOptions {
  environment?: FiscalEnvironment;
  owners?: Record<string, string>;
  scope?: { tenantId: string; companyId: string };
  /** Fuso do estabelecimento (padrão: São Paulo). */
  timeZone?: string;
}

export async function deliveryEnv(options: DeliveryEnvOptions = {}) {
  const environment = options.environment ?? 'simulacao';
  const SCOPE = options.scope ?? DELIVERY_SCOPE;
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const issuanceBackend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  let keySeq = 0;
  const scriptFor = (env: FiscalEnvironment) => (_reference: string, type: Parameters<typeof authorizedOutcome>[0]) => (env === 'simulacao'
    ? authorizedOutcome(type, ++keySeq, { authorizedAt: clock.now().toISOString() })
    : authorizedOutcome(type, ++keySeq, { authorizedAt: clock.now().toISOString(), environment: env, authority: 'sefaz', raw: { prova: { cStat: '100', tpAmb: env === 'producao' ? '1' : '2' } } }));
  provider.issueScript = scriptFor(environment);
  const composer = fakeComposer();
  const issuance = new FiscalIssuanceService({
    backend: issuanceBackend, origins: fakeOrigins(options.owners ?? {}), composer, calculations: calculations(),
    providers: fakeResolver(provider, environment), quota: fakeQuota(), clock,
  });
  const actor = (actorId = 'financeiro-1'): FiscalActorContext => ({ ...SCOPE, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
  let seq = 0;
  const issueRaw = async (originId = randomUUID()): Promise<FiscalDocumentV2> => (await issuance.issue(actor(), {
    origin: { kind: 'manual', id: originId }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: `chave-g2-${++seq}-sintetico-0001`,
  })).document;

  const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: issuanceBackend, establishments: { [SINTETICO_EST]: SINTETICO_CNPJ } });
  const storage = new DeliveryStorage(clock);
  const archive = new FiscalArchiveService({ backend: archiveBackend, storage, clock, providers: archiveResolver(new ArchiveFakeProvider()) });
  const system = (): Parameters<typeof archive.storeNow>[0] => ({ ...SCOPE, actorId: 'sistema:arquivo-fiscal', actorKind: 'sistema', ownOnly: false, audit: async () => undefined });
  const xmlOf = (document: FiscalDocumentV2): Uint8Array => (document.environment === 'simulacao'
    ? bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }))
    : bytes(nfeProcXml({ key: document.accessKey!, protocol: document.protocol!, cStat: '100', tpAmb: document.environment === 'producao' ? '1' : '2' })));
  const storeFiles = async (document: FiscalDocumentV2, files: { xml?: boolean; pdf?: boolean } = {}) => {
    const out: { xml?: string; pdf?: string } = {};
    if (files.xml !== false) out.xml = (await archive.storeNow(system(), { documentId: document.id, kind: 'xml_autorizado', body: xmlOf(document), source: 'open_notas_br' })).fileId;
    if (files.pdf !== false) out.pdf = (await archive.storeNow(system(), { documentId: document.id, kind: 'pdf', body: syntheticPdf(), source: 'open_notas_br' })).fileId;
    return out;
  };
  /** Nota autorizada com XML e PDF guardados. */
  const issue = async (files: { xml?: boolean; pdf?: boolean } = {}, originId?: string) => {
    const document = await issueRaw(originId);
    return { document, files: await storeFiles(document, files) };
  };

  const deliveryBackend = inMemoryFiscalDeliveryBackend({
    issuance: issuanceBackend, archive: archiveBackend,
    establishments: { [SINTETICO_EST]: { name: 'Empresa SINTETICO Ltda', cnpj: SINTETICO_CNPJ, timeZone: options.timeZone ?? 'America/Sao_Paulo' } },
  });
  const channel = new InMemoryMessageChannel('email');
  const logs: Array<{ level: string; payload: Record<string, unknown>; message: string }> = [];
  const logger = {
    error: (payload: Record<string, unknown>, message: string) => { logs.push({ level: 'error', payload, message }); },
    warn: (payload: Record<string, unknown>, message: string) => { logs.push({ level: 'warn', payload, message }); },
  };
  const audits: FiscalDeliveryAuditEvent[] = [];
  const service = new FiscalDeliveryService({
    backend: deliveryBackend, channels: new StaticChannelResolver({ email: channel }), storage, linkSecret: LINK_SECRET, publicBaseUrl: PUBLIC_BASE_URL, clock, logger,
  });
  const exporter = new FiscalBatchExportService({ backend: deliveryBackend, storage, clock, logger });
  const ctx = (overrides: Partial<FiscalDeliveryContext & FiscalExportContext> = {}): FiscalDeliveryContext & FiscalExportContext => ({
    ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async (event) => { audits.push(event); }, ...overrides,
  });
  return {
    clock, issuance, issuanceBackend, provider, scriptFor, issueRaw, issue, storeFiles, archive, archiveBackend, storage, deliveryBackend, channel, logs, audits,
    service, exporter, ctx, xmlOf, system, repository: deliveryBackend.repository,
  };
}

export type DeliveryEnv = Awaited<ReturnType<typeof deliveryEnv>>;

export { rejectedOutcome, FakeFiscalProvider };

/* ------------------------------------------------------------------------------------------------
 * Leitor mínimo de ZIP (o teste confere o pacote sem biblioteca)
 * ---------------------------------------------------------------------------------------------- */

export function readZip(zip: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('ZIP sem fim de diretório');
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('entrada central inválida');
    const method = zip.readUInt16LE(offset + 10);
    const compressed = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('entrada local inválida');
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataStart, dataStart + compressed);
    entries.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
