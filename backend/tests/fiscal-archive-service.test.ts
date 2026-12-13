import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DocumentService, InMemoryDocumentRepository } from '../api/src/documents/index.js';
import {
  ARCHIVE_MAX_ATTEMPTS,
  FiscalArchiveError,
  FiscalArchiveService,
  PDF_KIND_BY_TYPE,
  fiscalFileRetention,
  inMemoryFiscalArchiveBackend,
} from '../api/src/fiscal/archive/index.js';
import { FiscalNumberVoidService, inMemoryNumberVoidBackend } from '../api/src/fiscal/events/void-numbers.index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { StorageService } from '../api/src/storage/index.js';
import { validEnv } from './helpers/env.js';
import {
  ArchiveFakeProvider,
  MemoryArchiveStorage,
  archiveResolver,
  bytes,
  eventXml,
  nfeProcXml,
  openNotasSimulatorXml,
  sha256,
  syntheticPdf,
} from './helpers/fiscal-archive-fakes.js';
import { voidFakeProvider, voidProtocol } from './helpers/fiscal-number-void-fakes.js';
import type { VoidFakeProvider } from './helpers/fiscal-number-void-fakes.js';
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
  syntheticAccessKey,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalArchiveAuditEvent, FiscalArchiveContext, FiscalRetentionPolicy } from '../api/src/fiscal/archive/index.js';
import type { FiscalActorContext, FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';
import type { FiscalEnvironment } from '../api/src/fiscal/providers/index.js';
import type { ObjectStorageClient, PutObjectInput, SignedUrlInput, SignedUrlService, StoredObject } from '../api/src/storage/index.js';

/*
 * F4-G1: arquivo fiscal imutável. O DZ23 guarda o XML autorizado, o XML de cada evento e o PDF (DANFE, DANFCE, DANFSe,
 * DACTE, DAMDFE, DACE, DANFE-COM, DANFGas), confere o XML contra a nota (chave, emitente, protocolo, cStat, ambiente,
 * simulador), grava só-inserção com sha256, idempotente por (documento, tipo, evento, sha256), e recusa apagar enquanto a
 * guarda legal não termina (prazo da matriz de guarda; PEND-32 aberta → "nunca expurga"). Sem rede e sem banco; dados
 * SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-sintetico' };

async function setup(options: { environment?: FiscalEnvironment; owners?: Record<string, string>; policy?: FiscalRetentionPolicy } = {}) {
  const environment = options.environment ?? 'simulacao';
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const issuanceBackend = inMemoryFiscalIssuanceBackend();
  const issuingProvider = new FakeFiscalProvider();
  // Uma chave (e um protocolo) por nota, como na SEFAZ.
  let keySeq = 0;
  issuingProvider.issueScript = environment === 'simulacao'
    ? (_reference, type) => authorizedOutcome(type, ++keySeq)
    : (_reference, type) => authorizedOutcome(type, ++keySeq, { environment, authority: 'sefaz', raw: { prova: { cStat: '100', tpAmb: environment === 'producao' ? '1' : '2' } } });
  const composer = fakeComposer();
  const issuance = new FiscalIssuanceService({
    backend: issuanceBackend, origins: fakeOrigins(options.owners ?? {}), composer, calculations: calculations(),
    providers: fakeResolver(issuingProvider, environment), quota: fakeQuota(), clock,
  });
  const actor = (actorId = 'financeiro-1'): FiscalActorContext => ({ ...SCOPE, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
  let seq = 0;
  const issue = async (type: 'nfe' | 'nfce' = 'nfe', originId = randomUUID()): Promise<FiscalDocumentV2> => (await issuance.issue(actor(), {
    origin: { kind: 'manual', id: originId }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: `chave-g1-servico-${++seq}-sintetico`,
  })).document;

  const backend = inMemoryFiscalArchiveBackend({ issuance: issuanceBackend, establishments: { [SINTETICO_EST]: SINTETICO_CNPJ }, ...(options.policy ? { policy: options.policy } : {}) });
  const storage = new MemoryArchiveStorage(clock);
  const downloader = new ArchiveFakeProvider();
  const logs: Array<{ level: string; payload: Record<string, unknown>; message: string }> = [];
  const logger = {
    error: (payload: Record<string, unknown>, message: string) => { logs.push({ level: 'error', payload, message }); },
    warn: (payload: Record<string, unknown>, message: string) => { logs.push({ level: 'warn', payload, message }); },
  };
  const archive = new FiscalArchiveService({ backend, storage, clock, providers: archiveResolver(downloader), logger });
  const audits: FiscalArchiveAuditEvent[] = [];
  const ctx = (overrides: Partial<FiscalArchiveContext> = {}): FiscalArchiveContext => ({
    ...SCOPE, actorId: 'sistema:arquivo-fiscal', actorKind: 'sistema', ownOnly: false, audit: async (event) => { audits.push(event); }, ...overrides,
  });
  const store = (document: FiscalDocumentV2, body: Uint8Array, extra: Partial<Parameters<FiscalArchiveService['storeNow']>[1]> = {}) =>
    archive.storeNow(ctx(), { documentId: document.id, kind: 'xml_autorizado', body, source: 'open_notas_br', ...extra });
  return { clock, issuance, issuingProvider, issue, archive, storage, downloader, logs, audits, ctx, store, backend, issuanceBackend };
}

const authorizedXml = (document: FiscalDocumentV2, overrides: Partial<Parameters<typeof nfeProcXml>[0]> = {}) =>
  bytes(nfeProcXml({ key: document.accessKey!, protocol: document.protocol!, cStat: '100', tpAmb: '2', simulated: document.environment === 'simulacao', ...overrides }));

async function codeOf(promise: Promise<unknown>): Promise<{ code: string; status: number; fields?: unknown } | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof FiscalArchiveError) return { code: error.code, status: error.statusCode, fields: error.details?.fields };
    const coded = error as { code?: string; statusCode?: number };
    return { code: coded.code ?? String(error), status: coded.statusCode ?? 0 };
  }
}

describe('F4-G1: FiscalArchiveService.store', () => {
  it('guarda o XML autorizado com hash e não duplica no replay', async () => {
    const env = await setup();
    const document = await env.issue();
    expect(document.status).toBe('autorizada');
    const body = authorizedXml(document);
    const first = await env.store(document, body);
    expect(first).toEqual({ fileId: expect.any(String), sha256: sha256(body), replay: false });
    expect(env.storage.puts).toHaveLength(1);
    expect(env.storage.puts[0]).toMatch(new RegExp(`^fiscal/tenant-sintetico/empresa-sintetico/2026-12/${document.accessKey}-xml_autorizado-[0-9a-f]{16}\\.xml$`, 'u'));
    expect(env.storage.objects.get(env.storage.puts[0]!)?.body.equals(Buffer.from(body))).toBe(true);

    const again = await env.store(document, body);
    expect(again).toEqual({ fileId: first.fileId, sha256: first.sha256, replay: true });
    expect(env.storage.puts).toHaveLength(1);

    const files = await env.archive.listFiles(env.ctx({ actorKind: 'pessoa', actorId: 'contador-1' }), document.id);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      id: first.fileId, documentId: document.id, kind: 'xml_autorizado', sha256: first.sha256, sizeBytes: body.byteLength, contentType: 'application/xml',
      source: 'open_notas_br', environment: 'simulacao', accessKey: document.accessKey, competence: '2026-12', origin: document.origin,
      retentionClass: 'nota_fiscal', retentionPolicyVersion: 1, pdfKind: null, eventId: null,
    });
    expect(files[0]).not.toHaveProperty('objectKey');
    expect(env.audits.map((event) => event.action)).toEqual(['fiscal.file.stored']);
  });

  it('XML com chave diferente → FISCAL_XML_MISMATCH e nada gravado', async () => {
    const env = await setup();
    const document = await env.issue();
    const otherKey = syntheticAccessKey('55', 77);
    expect(await codeOf(env.store(document, authorizedXml(document, { key: otherKey })))).toEqual({ code: 'FISCAL_XML_MISMATCH', status: 422, fields: ['chave'] });
    expect(await codeOf(env.store(document, authorizedXml(document, { cnpj: '11222333000181' })))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['emitente'] });
    expect(await codeOf(env.store(document, authorizedXml(document, { protocol: '900000000000999' })))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['protocolo'] });
    expect(await codeOf(env.store(document, authorizedXml(document, { cStat: null })))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['status'] });
    expect(await codeOf(env.store(document, authorizedXml(document, { cStat: '110' })))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['status'] });
    expect(await codeOf(env.store(document, authorizedXml(document), { source: 'focus_nfe' }))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['origem'] });
    const nfce = bytes(nfeProcXml({ key: syntheticAccessKey('65', 1), protocol: document.protocol!, simulated: true }));
    expect(await codeOf(env.store(document, nfce))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['modelo', 'chave'] });
    expect(env.storage.puts).toEqual([]);
    expect(await env.archive.listFiles(env.ctx(), document.id)).toEqual([]);
    expect(env.audits).toEqual([]);
  });

  it('XML do simulador recusado em documento de homologação (e XML real recusado em simulação)', async () => {
    const homolog = await setup({ environment: 'homologacao' });
    const document = await homolog.issue();
    expect(document).toMatchObject({ status: 'autorizada', environment: 'homologacao' });
    const simulated = bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }));
    expect(await codeOf(homolog.store(document, simulated))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['simulador'] });
    expect(await codeOf(homolog.store(document, authorizedXml(document, { simulated: false, tpAmb: '1' })))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['ambiente'] });
    expect(homolog.storage.puts).toEqual([]);
    expect((await homolog.store(document, authorizedXml(document, { simulated: false, tpAmb: '2' }))).replay).toBe(false);

    const sim = await setup();
    const simDocument = await sim.issue();
    expect(await codeOf(sim.store(simDocument, authorizedXml(simDocument, { simulated: false })))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['simulador'] });
    expect((await sim.store(simDocument, bytes(openNotasSimulatorXml({ key: simDocument.accessKey!, protocol: simDocument.protocol! })))).replay).toBe(false);
  });

  it('XML com DOCTYPE/entidade externa é recusado e nada é gravado', async () => {
    const env = await setup();
    const document = await env.issue();
    const xxe = bytes(`<?xml version="1.0"?><!DOCTYPE nfeProc [<!ENTITY x SYSTEM "file:///etc/passwd">]><nfeProc><NFe>&x;</NFe></nfeProc>`);
    expect(await codeOf(env.store(document, xxe))).toMatchObject({ code: 'FISCAL_XML_UNSAFE', status: 422 });
    expect(env.storage.puts).toEqual([]);
  });

  it('XML de evento: só com o id de um evento da própria nota; chave e ambiente conferidos', async () => {
    const env = await setup();
    const document = await env.issue();
    const other = await env.issue();
    const detail = await env.issuance.get({ ...SCOPE, actorId: 'x', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, document.id);
    const otherDetail = await env.issuance.get({ ...SCOPE, actorId: 'x', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, other.id);
    const eventId = detail.timeline[0]!.id;
    const body = bytes(eventXml({ key: document.accessKey!, simulated: true }));
    const stored = await env.store(document, body, { kind: 'xml_evento', eventId });
    expect(stored.replay).toBe(false);
    expect(env.storage.puts[0]).toContain(`-xml_evento-${eventId}-`);
    expect(await codeOf(env.store(document, body, { kind: 'xml_evento', eventId: otherDetail.timeline[0]!.id }))).toMatchObject({ code: 'FISCAL_FILE_NOT_ALLOWED', status: 409 });
    expect(await codeOf(env.store(document, body, { kind: 'xml_evento' }))).toMatchObject({ code: 'FISCAL_FILE_NOT_ALLOWED' });
    expect(await codeOf(env.store(document, bytes(eventXml({ key: other.accessKey!, simulated: true })), { kind: 'xml_evento', eventId })))
      .toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['chave'] });
    expect(await codeOf(env.store(document, authorizedXml(document), { kind: 'xml_evento', eventId }))).toMatchObject({ code: 'FISCAL_XML_MISMATCH', fields: ['modelo'] });
  });

  it('PDF (DANFE…DANFGas): cabeçalho %PDF, tipo da representação pelo modelo; nota não autorizada recusa', async () => {
    expect(PDF_KIND_BY_TYPE).toEqual({
      nfe: 'danfe', nfce: 'danfce', nfse: 'danfse', nfse_nacional: 'danfse', cte: 'dacte', cteos: 'dacte', cte_simplificado: 'dacte',
      mdfe: 'damdfe', dce: 'dace', nfcom: 'danfe_com', nfgas: 'danfgas',
    });
    const env = await setup();
    const document = await env.issue('nfce');
    const pdf = syntheticPdf('DANFCE SINTETICO');
    const stored = await env.store(document, pdf, { kind: 'pdf' });
    const files = await env.archive.listFiles(env.ctx(), document.id);
    expect(files[0]).toMatchObject({ id: stored.fileId, kind: 'pdf', pdfKind: 'danfce', contentType: 'application/pdf' });
    expect(env.storage.puts[0]).toMatch(/-pdf-[0-9a-f]{16}\.pdf$/u);
    expect(await codeOf(env.store(document, bytes('<html>não é pdf</html>'), { kind: 'pdf' }))).toMatchObject({ code: 'FISCAL_PDF_INVALID', status: 422 });

    env.issuingProvider.issueScript = () => rejectedOutcome();
    const rejected = await env.issue();
    expect(rejected.status).toBe('rejeitada');
    expect(await codeOf(env.store(rejected, pdf, { kind: 'pdf' }))).toMatchObject({ code: 'FISCAL_FILE_NOT_ALLOWED' });
    expect(await codeOf(env.store(rejected, bytes(nfeProcXml({ key: syntheticAccessKey('55', 1), simulated: true }))))).toMatchObject({ code: 'FISCAL_FILE_NOT_ALLOWED' });
  });

  it('XML recebido fica para a F1 (409 sem gravar); nota de outra empresa ou de outra pessoa ("só os seus") → 404', async () => {
    const env = await setup({ owners: {} });
    const document = await env.issue();
    expect(await codeOf(env.archive.storeNow(env.ctx(), { receivedId: randomUUID(), kind: 'xml_recebido', body: authorizedXml(document), source: 'open_notas_br' })))
      .toMatchObject({ code: 'FISCAL_RECEIVED_ARCHIVE_NOT_READY', status: 409 });
    expect(await codeOf(env.archive.storeNow({ ...env.ctx(), companyId: 'outra-empresa' }, { documentId: document.id, kind: 'xml_autorizado', body: authorizedXml(document), source: 'open_notas_br' })))
      .toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND', status: 404 });

    const owned = await setup({ owners: {} });
    const origin = randomUUID();
    const sellers = await setup({ owners: { [origin]: 'vendedor-2' } });
    const theirs = await sellers.issue('nfe', origin);
    await sellers.store(theirs, authorizedXml(theirs));
    expect(await codeOf(sellers.archive.listFiles(sellers.ctx({ actorId: 'vendedor-1', actorKind: 'pessoa', ownOnly: true }), theirs.id)))
      .toMatchObject({ code: 'FISCAL_DOCUMENT_NOT_FOUND' });
    expect(await sellers.archive.listFiles(sellers.ctx({ actorId: 'vendedor-2', actorKind: 'pessoa', ownOnly: true }), theirs.id)).toHaveLength(1);
    expect(owned.storage.puts).toEqual([]);
  });

  it('armazenamento fora → 503 e nenhuma linha gravada (o retry grava a mesma chave do objeto)', async () => {
    const env = await setup();
    const document = await env.issue();
    env.storage.failPut = true;
    expect(await codeOf(env.store(document, authorizedXml(document)))).toMatchObject({ code: 'FISCAL_ARCHIVE_STORAGE_UNAVAILABLE', status: 503 });
    expect(await env.archive.listFiles(env.ctx(), document.id)).toEqual([]);
    env.storage.failPut = false;
    expect((await env.store(document, authorizedXml(document))).replay).toBe(false);
  });
});

describe('F4-G1: guarda legal e recusa de apagar', () => {
  it('prazo configurável pela matriz de guarda: a validar (PEND-32) → nunca expurga; validada → fim do 5º ano', () => {
    expect(fiscalFileRetention({ version: 1, aValidar: true, rule: 'fim_do_ano', amount: 5, afterPeriod: 'a_definir' }, '2026-12-10'))
      .toEqual({ purgeableFrom: null, reason: 'politica_a_validar' });
    expect(fiscalFileRetention({ version: 2, aValidar: false, rule: 'fim_do_ano', amount: 5, afterPeriod: 'a_definir' }, '2026-12-10'))
      .toEqual({ purgeableFrom: null, reason: 'destino_a_definir' });
    expect(fiscalFileRetention({ version: 2, aValidar: false, rule: 'fim_do_ano', amount: 5, afterPeriod: 'eliminar_arquivo' }, '2026-12-10'))
      .toEqual({ purgeableFrom: '2032-01-01', reason: 'prazo' });
  });

  it('apagar documento sob guarda → 409 (o mesmo conteúdo de um arquivo fiscal; e todo objeto em fiscal/)', async () => {
    const env = await setup();
    const document = await env.issue();
    const pdf = syntheticPdf('DANFE SINTETICO guarda');
    await env.store(document, pdf, { kind: 'pdf' });

    const documents = documentServiceWithGuard(env.archive);
    const guarded = await documents.upload(pdf, 'danfe.pdf');
    const free = await documents.upload(syntheticPdf('contrato SINTETICO'), 'contrato.pdf');
    const refused = await codeOf(documents.service.deleteDocument({ ...SCOPE, documentId: guarded.id, actorId: 'dona', requestId: 'r-del-1' }));
    expect(refused).toEqual({ code: 'DOCUMENT_UNDER_LEGAL_RETENTION', status: 409 });
    expect(documents.adapter.objects.has(guarded.objectKey)).toBe(true);
    expect((await documents.service.deleteDocument({ ...SCOPE, documentId: free.id, actorId: 'dona', requestId: 'r-del-2' })).status).toBe('deleted');

    // Sem a porta ligada, a regra estrutural ainda vale: objeto no prefixo fiscal/ nunca é apagado pelos documentos.
    const plain = documentServiceWithGuard(null);
    const fiscalKey = await plain.uploadRaw(syntheticPdf('qualquer'), 'fiscal/tenant-sintetico/empresa-sintetico/2026-12/x-pdf-0000000000000000.pdf');
    expect(await codeOf(plain.service.deleteDocument({ ...SCOPE, documentId: fiscalKey.id, actorId: 'dona', requestId: 'r-del-3' })))
      .toEqual({ code: 'DOCUMENT_UNDER_LEGAL_RETENTION', status: 409 });
  });

  it('com a política validada e o prazo vencido, a guarda dos documentos libera (o arquivo fiscal continua só-inserção)', async () => {
    const env = await setup({ policy: { version: 2, aValidar: false, rule: 'fim_do_ano', amount: 5, afterPeriod: 'eliminar_arquivo' } });
    const document = await env.issue();
    const pdf = syntheticPdf('DANFE SINTETICO prazo');
    await env.store(document, pdf, { kind: 'pdf' });
    const guard = env.archive.documentRetentionGuard();
    const target = { objectKey: 'documents/x.pdf', sha256: sha256(pdf) };
    env.clock.at = new Date('2031-12-31T12:00:00.000Z');
    expect(await guard.isUnderLegalRetention(SCOPE, target)).toBe(true);
    env.clock.at = new Date('2032-01-01T12:00:00.000Z');
    expect(await guard.isUnderLegalRetention(SCOPE, target)).toBe(false);
    expect(await guard.isUnderLegalRetention(SCOPE, { objectKey: 'documents/y.pdf', sha256: sha256(syntheticPdf('outro')) })).toBe(false);
  });
});

describe('F4-G1: rotina arquivo-fiscal-pendente', () => {
  it('rotina baixa o XML que faltou (e o PDF quando o modelo tem), uma vez só', async () => {
    const env = await setup();
    const document = await env.issue();
    env.downloader.xmlScript = () => bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }));
    const audit = async () => undefined;
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    const files = await env.archive.listFiles(env.ctx(), document.id);
    expect(files.map((file) => file.kind).sort()).toEqual(['pdf', 'xml_autorizado']);
    expect(env.downloader.xmlCalls).toEqual([{ reference: expect.any(String) }]);
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(env.downloader.xmlCalls).toHaveLength(1);
  });

  it('F4-E2: a carta de correção registrada (cce) também é repescada e baixada como carta_correcao', async () => {
    const env = await setup();
    const document = await env.issue();
    const authorized = bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }));
    env.downloader.xmlScript = (_reference, event) => (event ? bytes(eventXml({ key: document.accessKey!, simulated: true })) : authorized);
    const audit = async () => undefined;
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    const cce = await env.issuanceBackend.repository.appendEvent(undefined, SCOPE, {
      documentId: document.id, kind: 'cce', result: 'registrado', statusBefore: 'autorizada', statusAfter: 'autorizada', protocol: '135000000000001',
      providerStatus: 'evento_registrado', httpStatus: null, errorCode: null, message: 'Carta SINTETICA registrada.', actorId: 'financeiro-1', actorKind: 'pessoa',
      occurredAt: env.clock.at.toISOString(),
    });
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    expect(env.downloader.xmlCalls.at(-1)).toEqual({ reference: expect.any(String), event: { kind: 'carta_correcao', sequence: 1 } });
    const files = await env.archive.listFiles(env.ctx(), document.id);
    expect(files.some((file) => file.kind === 'xml_evento' && file.eventId === cce.id)).toBe(true);
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
  });

  it('XML que não confere não é guardado; falha do provedor tenta de novo e alerta depois de 24 h; nada de XML em log', async () => {
    const env = await setup();
    const document = await env.issue();
    const audit = async () => undefined;
    env.downloader.xmlScript = () => bytes(nfeProcXml({ key: syntheticAccessKey('55', 55), protocol: document.protocol!, simulated: true }));
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 1, alerted: 0 });
    env.downloader.xmlScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 1, alerted: 0 });
    env.clock.at = new Date(env.clock.at.getTime() + 25 * 3_600_000);
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 1, alerted: 1 });
    expect(env.logs.some((log) => log.level === 'warn' && log.payload.event === 'fiscal.archive.missing_after_24h' && log.payload.documentId === document.id)).toBe(true);
    const logged = JSON.stringify(env.logs);
    expect(logged).not.toContain('<');
    expect(logged).not.toContain('nfeProc');
    expect(logged).not.toContain(SINTETICO_CNPJ);
    expect(env.storage.puts).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * DocumentService com a porta de guarda (documentos da F0, armazenamento em memória)
 * ---------------------------------------------------------------------------------------------- */

class DocumentMemoryStorage implements ObjectStorageClient, SignedUrlService {
  readonly objects = new Map<string, StoredObject>();
  async connect() {} async disconnect() {} async bucketExists() { return true; }
  async putObject(input: PutObjectInput) { this.objects.set(input.key, { key: input.key, body: Buffer.from(input.body), ...(input.contentType ? { contentType: input.contentType } : {}) }); }
  async getObject(_bucket: string, key: string) { const value = this.objects.get(key); if (!value) throw Object.assign(new Error('missing'), { code: 'OBJECT_NOT_FOUND' }); return value; }
  async deleteObject(_bucket: string, key: string) { this.objects.delete(key); }
  async listObjects() { return [...this.objects.keys()]; }
  async createSignedUploadUrl(input: SignedUrlInput) { return `https://armazenamento.sintetico/upload/${encodeURIComponent(input.key)}`; }
  async createSignedDownloadUrl(input: SignedUrlInput) { return `https://armazenamento.sintetico/download/${encodeURIComponent(input.key)}`; }
}

function documentServiceWithGuard(archive: FiscalArchiveService | null) {
  const adapter = new DocumentMemoryStorage();
  const repository = new InMemoryDocumentRepository();
  const service = new DocumentService(repository, new StorageService(ConfigService.fromEnv(validEnv()), adapter, adapter), 'placeholder-jwt-secret-at-least-32-chars');
  if (archive) service.retentionGuard = archive.documentRetentionGuard();
  let seq = 0;
  const upload = async (body: Uint8Array, filename: string) => {
    const requested = await service.requestUpload({ ...SCOPE, idempotencyKey: `upload-g1-sintetico-${++seq}-000000`, filename, mimeType: 'application/pdf', sizeBytes: body.byteLength, sha256: sha256(body), actorId: 'dona', requestId: `r-up-${seq}` });
    return service.uploadContent({ ...SCOPE, uploadSessionId: requested.uploadSession.id, body, actorId: 'dona', requestId: `r-up-${seq}` });
  };
  /** Documento cuja chave de objeto foi forçada (simula um objeto do arquivo fiscal exposto como documento). */
  const uploadRaw = async (body: Uint8Array, objectKey: string) => {
    const created = await upload(body, 'forcado.pdf');
    const record = repository.documents.find((item) => item.id === created.id);
    if (!record) throw new Error('documento SINTETICO não encontrado no repositório em memória');
    record.objectKey = objectKey;
    return { ...created, objectKey };
  };
  return { service, adapter, upload, uploadRaw };
}

/* ------------------------------------------------------------------------------------------------
 * FIX-DS-B: B-01 (PDF repescado com recuo e desistência) e item 3 (XML da inutilização no arquivo fiscal)
 * ---------------------------------------------------------------------------------------------- */

describe('FIX-DS-B (B-01): o PDF que faltou é repescado, com recuo, e nunca para sempre', () => {
  const audit = async () => undefined;

  it('PDF que falhou volta na rotina depois do recuo (5 min) e é guardado; antes do recuo não', async () => {
    const env = await setup();
    const document = await env.issue();
    env.downloader.xmlScript = () => bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }));
    env.downloader.pdfScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    expect((await env.archive.listFiles(env.ctx(), document.id)).map((file) => file.kind)).toEqual(['xml_autorizado']);
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(env.downloader.pdfCalls).toHaveLength(1);
    env.clock.at = new Date(env.clock.at.getTime() + 6 * 60_000);
    env.downloader.pdfScript = () => syntheticPdf();
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    expect((await env.archive.listFiles(env.ctx(), document.id)).map((file) => file.kind).sort()).toEqual(['pdf', 'xml_autorizado']);
    expect(env.downloader.pdfCalls).toHaveLength(2);
    expect(env.downloader.xmlCalls).toHaveLength(1);
  });

  it('emissor que não oferece o PDF do modelo (capacidade ou recusa "indisponível") → desiste na hora e não repesca mais', async () => {
    const env = await setup();
    const base = env.downloader.capabilities();
    env.downloader.capabilities = () => ({ ...base, byModel: { ...base.byModel, nfe: { ...base.byModel.nfe!, pdf: false } } });
    const withoutPdf = await env.issue('nfe');
    env.downloader.xmlScript = () => bytes(openNotasSimulatorXml({ key: withoutPdf.accessKey!, protocol: withoutPdf.protocol! }));
    await env.archive.archivePending(SCOPE, { audit });
    env.clock.at = new Date(env.clock.at.getTime() + 3 * 24 * 3_600_000);
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(env.downloader.pdfCalls).toHaveLength(0);

    const other = await setup();
    const document = await other.issue('nfe');
    other.downloader.xmlScript = () => bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }));
    other.downloader.pdfScript = () => new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
    await other.archive.archivePending(SCOPE, { audit });
    other.clock.at = new Date(other.clock.at.getTime() + 3 * 24 * 3_600_000);
    expect(await other.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(other.downloader.pdfCalls).toHaveLength(1);
  });

  it(`depois de ${ARCHIVE_MAX_ATTEMPTS} falhas a rotina desiste e alerta (fiscal.archive.gave_up), sem conteúdo no log`, async () => {
    const env = await setup();
    const document = await env.issue();
    env.downloader.xmlScript = () => bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! }));
    env.downloader.pdfScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    await env.archive.archivePending(SCOPE, { audit });
    for (let round = 2; round <= ARCHIVE_MAX_ATTEMPTS; round += 1) {
      env.clock.at = new Date(env.clock.at.getTime() + 25 * 3_600_000);
      expect(await env.archive.archivePending(SCOPE, { audit }), `rodada ${round}`).toMatchObject({ failed: 1 });
    }
    env.clock.at = new Date(env.clock.at.getTime() + 30 * 24 * 3_600_000);
    expect(await env.archive.archivePending(SCOPE, { audit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(env.downloader.pdfCalls).toHaveLength(ARCHIVE_MAX_ATTEMPTS);
    expect(env.logs.filter((log) => log.payload.event === 'fiscal.archive.gave_up').map((log) => log.payload)).toEqual([
      expect.objectContaining({ documentId: document.id, fileKind: 'pdf', attempts: ARCHIVE_MAX_ATTEMPTS, code: 'FISCAL_PROVIDER_UNREACHABLE' }),
    ]);
  });
});

/** XML SINTETICO do retorno da inutilização (retInutNFe, MOC 7.0 tabela 5-10). */
function voidXml(row: { model: string; series: string; from: number; to: number; protocol: string }, options: { simulated?: boolean; tpAmb?: '1' | '2'; cStat?: string } = {}): Uint8Array {
  return bytes(`<?xml version="1.0" encoding="UTF-8"?><retInutNFe versao="4.00"><infInut><tpAmb>${options.tpAmb ?? '2'}</tpAmb><cStat>${options.cStat ?? '102'}</cStat>`
    + `<xMotivo>Inutilizacao de numero homologado</xMotivo><CNPJ>${SINTETICO_CNPJ}</CNPJ><mod>${row.model}</mod><serie>${row.series}</serie>`
    + `<nNFIni>${row.from}</nNFIni><nNFFin>${row.to}</nNFFin><nProt>${row.protocol}</nProt>${options.simulated === false ? '' : '<xObs>SIMULADOR-DZ23</xObs>'}</infInut></retInutNFe>`);
}

describe('FIX-DS-B (item 3): XML da inutilização no arquivo fiscal', () => {
  async function voidSetup() {
    const env = await setup();
    const voidBackend = inMemoryNumberVoidBackend(env.issuanceBackend, { establishments: [SINTETICO_EST] });
    const backend = inMemoryFiscalArchiveBackend({ issuance: env.issuanceBackend, establishments: { [SINTETICO_EST]: SINTETICO_CNPJ }, voids: voidBackend.memory });
    const voidXmlCalls: unknown[] = [];
    let voidXmlScript: (req: { model: '55' | '65'; series: string; from: number; to: number }) => Uint8Array | Error = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    Object.assign(env.downloader, {
      downloadVoidXml: async (_ctx: unknown, req: { model: '55' | '65'; series: string; from: number; to: number }) => {
        voidXmlCalls.push(req);
        const value = voidXmlScript(req);
        if (value instanceof Error) throw value;
        return value;
      },
    });
    const archive = new FiscalArchiveService({ backend, storage: env.storage, clock: env.clock, providers: archiveResolver(env.downloader), logger: { error: () => undefined, warn: () => undefined } });
    const authority = voidFakeProvider();
    const voids = new FiscalNumberVoidService({ backend: voidBackend, providers: fakeResolver(authority), clock: env.clock, archive });
    const audits: Array<{ action: string; resource: string }> = [];
    const actor = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa' as const, ownOnly: false, audit: async (event: { action: string; resource: string }) => { audits.push(event); } };
    const voidRange = async (from: number, to: number, script?: VoidFakeProvider['voidScript']) => {
      if (script) authority.voidScript = script;
      const base = { establishmentId: SINTETICO_EST, type: 'nfe' as const, series: '1', from, to };
      const preview = await voids.preview(actor, base);
      return voids.voidRange(actor, { ...base, justification: 'Numeração SINTETICA pulada no teste do arquivo', previewHash: preview.previewHash!, idempotencyKey: `chave-arquivo-inut-${from}-${to}-sintetico` });
    };
    return { env, backend, archive, voids, voidRange, voidXmlCalls, audits, setVoidXml: (script: typeof voidXmlScript) => { voidXmlScript = script; } };
  }

  it('homologada → o XML (retInutNFe) é guardado na hora pelo gancho, com sha256, competência do registro e a trilha do arquivo', async () => {
    const t = await voidSetup();
    t.setVoidXml((req) => voidXml({ ...req, protocol: voidProtocol(1) }));
    const done = await t.voidRange(10, 12);
    expect(done).toMatchObject({ state: 'homologada', protocol: voidProtocol(1) });
    const files = t.backend.repository.files.filter((file) => file.numberVoidId === done.id);
    expect(files.map((file) => [file.kind, file.documentId, file.competence, file.contentType, file.source, file.environment, file.establishmentId])).toEqual([
      ['xml_inutilizacao', null, '2026-12', 'application/xml', 'open_notas_br', 'simulacao', SINTETICO_EST],
    ]);
    expect(files[0]!.sha256).toBe(sha256(voidXml({ model: '55', series: '1', from: 10, to: 12, protocol: voidProtocol(1) })));
    expect(files[0]!.objectKey).toMatch(/^fiscal\/tenant-sintetico\/empresa-sintetico\/2026-12\/inut-55-1-10-12-xml_inutilizacao-[0-9a-f]{16}\.xml$/u);
    expect(t.audits.filter((event) => event.action === 'fiscal.file.stored')).toEqual([expect.objectContaining({ resource: 'fiscal_number_void' })]);
    // A rotina não repesca o que já está guardado.
    expect(await t.archive.archivePending(SCOPE, { audit: async () => undefined })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(t.voidXmlCalls).toHaveLength(1);
  });

  it('falha do emissor no gancho não desfaz a inutilização; a rotina repesca (com recuo) e guarda; sem XML no emissor desiste', async () => {
    const t = await voidSetup();
    const done = await t.voidRange(20, 20);
    expect(done.state).toBe('homologada');
    expect(t.backend.repository.files).toHaveLength(0);
    t.env.clock.at = new Date(t.env.clock.at.getTime() + 6 * 60_000);
    t.setVoidXml((req) => voidXml({ ...req, protocol: voidProtocol(1) }));
    expect(await t.archive.archivePending(SCOPE, { audit: async () => undefined })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    expect(t.backend.repository.files.map((file) => file.kind)).toEqual(['xml_inutilizacao']);
    // Emissor sem o XML da inutilização (o open_notas_br não tem o método): desiste e não repesca.
    const other = await voidSetup();
    delete (other.env.downloader as unknown as { downloadVoidXml?: unknown }).downloadVoidXml;
    await other.voidRange(30, 30);
    other.env.clock.at = new Date(other.env.clock.at.getTime() + 2 * 24 * 3_600_000);
    expect(await other.archive.archivePending(SCOPE, { audit: async () => undefined })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(other.backend.repository.files).toHaveLength(0);
  });

  it('XML que não confere (protocolo, cStat, faixa, ambiente, simulador, emissor) → 422 FISCAL_XML_MISMATCH e nada gravado; inutilização não homologada → recusa', async () => {
    const t = await voidSetup();
    const done = await t.voidRange(40, 41);
    const row = { model: '55', series: '1', from: 40, to: 41, protocol: voidProtocol(1) };
    const ctx = t.env.ctx();
    const cases: Array<[Uint8Array, string, string]> = [
      [voidXml({ ...row, protocol: voidProtocol(9) }), 'open_notas_br', 'protocolo'],
      [voidXml(row, { cStat: '563' }), 'open_notas_br', 'status'],
      [voidXml({ ...row, to: 42 }), 'open_notas_br', 'faixa'],
      [voidXml(row, { tpAmb: '1' }), 'open_notas_br', 'ambiente'],
      [voidXml(row, { simulated: false }), 'open_notas_br', 'simulador'],
      [voidXml(row), 'focus_nfe', 'origem'],
      [bytes('<?xml version="1.0"?><inutNFe><infInut><tpAmb>2</tpAmb></infInut></inutNFe>'), 'open_notas_br', 'modelo'],
    ];
    for (const [body, source, field] of cases) {
      const error = await t.archive.storeNow(ctx, { numberVoidId: done.id, kind: 'xml_inutilizacao', body, source: source as 'open_notas_br' }).then(() => null, (failure: FiscalArchiveError) => failure);
      expect(error?.code, field).toBe('FISCAL_XML_MISMATCH');
      expect((error?.details as { fields: string[] }).fields, field).toContain(field);
    }
    expect(t.backend.repository.files).toHaveLength(0);
    const stored = await t.archive.storeNow(ctx, { numberVoidId: done.id, kind: 'xml_inutilizacao', body: voidXml(row), source: 'open_notas_br' });
    expect(stored.replay).toBe(false);
    expect((await t.archive.storeNow(ctx, { numberVoidId: done.id, kind: 'xml_inutilizacao', body: voidXml(row), source: 'open_notas_br' })).replay).toBe(true);
    // Pendente (sem protocolo) não recebe XML; alvo misturado também não.
    const pending = await t.voidRange(50, 50, () => new ProviderError('FISCAL_PROVIDER_TIMEOUT'));
    expect(pending.state).toBe('pendente');
    const refused = await t.archive.storeNow(ctx, { numberVoidId: pending.id, kind: 'xml_inutilizacao', body: voidXml(row), source: 'open_notas_br' }).then(() => null, (failure: FiscalArchiveError) => failure);
    expect([refused?.code, (refused?.details as { reason?: string }).reason]).toEqual(['FISCAL_FILE_NOT_ALLOWED', 'inutilizacao_nao_homologada']);
    const mixed = await t.archive.storeNow(ctx, { numberVoidId: done.id, documentId: done.id, kind: 'xml_inutilizacao', body: voidXml(row), source: 'open_notas_br' }).then(() => null, (failure: FiscalArchiveError) => failure);
    expect(mixed?.code).toBe('FISCAL_FILE_NOT_ALLOWED');
  });
});
