import { describe, expect, it } from 'vitest';

import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  FiscalReceivedService,
  RECEIVED_MIN_INTERVAL_MS,
  createReceivedDistributionJob,
  inMemoryFiscalReceivedBackend,
} from '../api/src/fiscal/received/index.js';
import { MemoryArchiveStorage, sha256 } from './helpers/fiscal-archive-fakes.js';
import {
  FILIAL_CNPJ,
  FORNECEDOR_B,
  FakeReceivedClient,
  MATRIZ_CNPJ,
  fakeReceivedSource,
  receivedItem,
  receivedXml,
  supplierKey,
} from './helpers/fiscal-received-fakes.js';

import type { FiscalReceivedError, ReceivedActorContext } from '../api/src/fiscal/received/index.js';

/*
 * F4-F1: captura das notas recebidas (distribuição DF-e pelo `open_notas_br`) com cursor por estabelecimento, sem banco.
 *   - grava sem duplicar (a 2ª rodada não cria linha nova); o cursor só avança DEPOIS de gravar a página;
 *   - continua de onde parou; respeita o intervalo mínimo da fonte (NT 2015.002 v1.03 §3.5: 1 hora quando não há mais
 *     documento) — a pessoa recebe 429 com o tempo de espera, a rotina só pula;
 *   - filial: a nota de outro CNPJ do grupo (destinatário) não entra no estabelecimento errado;
 *   - XML completo (quando o emissor já entrega) vai para o arquivo fiscal (G1) com sha256; nenhuma manifestação.
 * Dados SINTETICOS.
 */
const TENANT = 'tenant-f1-sintetico';
const COMPANY = 'company-f1-sintetico';
const MATRIZ = '11111111-1111-4111-8111-1111111111f1';
const FILIAL = '22222222-2222-4222-8222-2222222222f1';

function setup(options: { establishments?: Array<{ id: string; cnpj: string; isHeadOffice: boolean; timeZone?: string }>; environment?: 'simulacao' | 'homologacao' } = {}) {
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const establishments = (options.establishments ?? [{ id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true }, { id: FILIAL, cnpj: FILIAL_CNPJ, isHeadOffice: false }])
    .map((item) => ({ ...item, tenantId: TENANT, companyId: COMPANY, active: true }));
  const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
  const backend = inMemoryFiscalReceivedBackend({ establishments, archive: archiveBackend.repository });
  const storage = new MemoryArchiveStorage(clock);
  const archive = new FiscalArchiveService({ backend: archiveBackend, storage, clock, received: backend.archivePort });
  const client = new FakeReceivedClient();
  const source = fakeReceivedSource(client, options.environment ?? 'simulacao');
  const audits: Array<{ action: string; after?: Record<string, unknown> }> = [];
  const service = new FiscalReceivedService({ backend, source, archive, clock });
  const ctx = (actorId = 'comprador-1'): ReceivedActorContext => ({
    tenantId: TENANT, companyId: COMPANY, actorId, actorKind: 'pessoa',
    audit: async (event) => { audits.push(event); },
  });
  return { clock, backend, archiveBackend, storage, archive, client, source, service, ctx, audits };
}

const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (error: FiscalReceivedError) => ({ code: error.code, status: error.statusCode, details: error.details }));

describe('F4-F1: captura das notas recebidas', () => {
  it('captura 3 notas do simulador e a 2ª rodada não duplica', async () => {
    const env = setup();
    env.client.page(null, { items: [receivedItem(1), receivedItem(2), receivedItem(3, { model: 'cte', accessKey: supplierKey(3, '57') })] });
    const first = await env.service.capture(env.ctx(), MATRIZ);
    expect(first).toMatchObject({ inserted: 3, updated: 0, pages: 1, complete: true });
    expect(env.backend.repository.rows).toHaveLength(3);
    expect(env.backend.repository.rows.map((row) => row.establishmentId)).toEqual([MATRIZ, MATRIZ, MATRIZ]);
    expect(env.backend.repository.rows[0]).toMatchObject({ providerId: 'open_notas_br', environment: 'simulacao', model: 'nfe', totalCents: 10_000,
      providerStatus: 'autorizada', manifestationStatus: 'sem_manifestacao', manifestationDeadline: '2027-03-08', xmlDownloaded: false });
    // Nenhuma manifestação automática (PEND-34: ciência automática desligada).
    expect(env.backend.repository.rows.every((row) => row.manifestationStatus === 'sem_manifestacao')).toBe(true);

    // Rodada seguinte: o intervalo mínimo passou; o emissor devolve as mesmas notas (replay) → nada novo.
    env.clock.at = new Date(env.clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS);
    const second = await env.service.capture(env.ctx(), MATRIZ);
    expect(second).toMatchObject({ inserted: 0, pages: 1 });
    expect(env.backend.repository.rows).toHaveLength(3);
    expect(env.audits.filter((event) => event.action === 'fiscal_received.captured')).toHaveLength(2);
  });

  it('cursor avança e continua de onde parou', async () => {
    const env = setup();
    env.client.page(null, { items: [receivedItem(1)], nextCursor: 'c1', complete: false })
      .page('c1', { items: [receivedItem(2)], nextCursor: 'c2', complete: false })
      .page('c2', { items: [receivedItem(3)], nextCursor: null, complete: true });
    const partial = await env.service.capture(env.ctx(), MATRIZ, { maxPages: 1 });
    expect(partial).toMatchObject({ inserted: 1, pages: 1, complete: false });
    expect((await env.service.cursor(env.ctx(), MATRIZ))?.cursor).toBe('c1');
    // Ainda há página: a próxima rodada pode vir já (o intervalo de 1 h é só quando não há mais documento).
    const rest = await env.service.capture(env.ctx(), MATRIZ);
    expect(rest).toMatchObject({ inserted: 2, pages: 2, complete: true });
    expect(env.client.listCalls).toEqual([null, 'c1', 'c2']);
    // No fim o cursor fica no último ponto conhecido (nunca volta ao começo).
    expect((await env.service.cursor(env.ctx(), MATRIZ))?.cursor).toBe('c2');
  });

  it('o cursor só avança depois de gravar: falha ao gravar a página deixa o cursor onde estava', async () => {
    const env = setup();
    env.client.page(null, { items: [receivedItem(1)], nextCursor: 'c1', complete: false })
      .page('c1', { items: [receivedItem(2)], nextCursor: null });
    await env.service.capture(env.ctx(), MATRIZ, { maxPages: 1 });
    env.backend.repository.failNextUpsert = new Error('falha SINTETICA ao gravar');
    const failure = await codeOf(env.service.capture(env.ctx(), MATRIZ));
    expect(failure).not.toBeNull();
    expect((await env.service.cursor(env.ctx(), MATRIZ))?.cursor).toBe('c1');
    expect(env.backend.repository.rows).toHaveLength(1);
    // Tentativa seguinte: relê a mesma página a partir de c1 e grava.
    const retry = await env.service.capture(env.ctx(), MATRIZ);
    expect(retry).toMatchObject({ inserted: 1 });
    expect(env.client.listCalls.slice(-2)).toEqual(['c1', 'c1']);
  });

  it('intervalo mínimo da fonte: sem mais documentos, nova consulta só depois de 1 hora (429 para a pessoa; a rotina pula)', async () => {
    const env = setup({ establishments: [{ id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true }] });
    env.client.page(null, { items: [receivedItem(1)] });
    const first = await env.service.capture(env.ctx(), MATRIZ);
    expect(first.nextAllowedAt).toBe(new Date(env.clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS).toISOString());
    env.clock.at = new Date(env.clock.at.getTime() + 10 * 60_000);
    const tooSoon = await codeOf(env.service.capture(env.ctx(), MATRIZ));
    expect(tooSoon).toMatchObject({ code: 'FISCAL_RECEIVED_TOO_SOON', status: 429, details: { retryAfterSeconds: 50 * 60 } });
    expect(env.client.listCalls).toHaveLength(1);
    // A rotina não erra: só registra que pulou.
    const job = createReceivedDistributionJob(async () => ({ service: env.service, audit: async () => undefined }));
    const run = await job.run({ scope: { tenantId: TENANT, companyId: COMPANY } } as Parameters<typeof job.run>[0]);
    expect(run).toEqual({ processed: 0, failed: 0 });
    expect(env.client.listCalls).toHaveLength(1);
    expect(job.name).toBe('captura-recebidas');
    // Passou a hora: a rotina consulta de novo (uma vez por estabelecimento), como sistema.
    env.clock.at = new Date(env.clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS);
    const due = await job.run({ scope: { tenantId: TENANT, companyId: COMPANY } } as Parameters<typeof job.run>[0]);
    expect(due).toEqual({ processed: 1, failed: 0 });
    expect(env.client.listCalls).toHaveLength(2);
  });

  it('nota de outro CNPJ do grupo não entra no estabelecimento errado', async () => {
    const env = setup();
    const page = { items: [receivedItem(1, { recipientCnpj: MATRIZ_CNPJ }), receivedItem(2, { recipientCnpj: FILIAL_CNPJ }), receivedItem(3, { recipientCnpj: null })] };
    env.client.page(null, page);
    const matriz = await env.service.capture(env.ctx(), MATRIZ);
    expect(matriz).toMatchObject({ inserted: 1, ignoredOtherEstablishment: 1, ignoredWithoutRecipient: 1 });
    const filial = await env.service.capture(env.ctx(), FILIAL);
    expect(filial).toMatchObject({ inserted: 1, ignoredOtherEstablishment: 1, ignoredWithoutRecipient: 1 });
    const byKey = Object.fromEntries(env.backend.repository.rows.map((row) => [row.accessKey, row.establishmentId]));
    expect(byKey).toEqual({ [supplierKey(1)]: MATRIZ, [supplierKey(2)]: FILIAL });
    // Cursor por estabelecimento: cada um tem o seu.
    expect(await env.service.cursor(env.ctx(), MATRIZ)).not.toBeNull();
    expect(await env.service.cursor(env.ctx(), FILIAL)).not.toBeNull();
  });

  it('empresa com um só estabelecimento: recebido sem destinatário informado fica nele', async () => {
    const env = setup({ establishments: [{ id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true }] });
    env.client.page(null, { items: [receivedItem(1, { recipientCnpj: null }), receivedItem(2, { recipientCnpj: FILIAL_CNPJ })] });
    const report = await env.service.capture(env.ctx(), MATRIZ);
    expect(report).toMatchObject({ inserted: 1, ignoredOtherEstablishment: 1, ignoredWithoutRecipient: 0 });
  });

  it('XML completo vai para o arquivo fiscal com hash', async () => {
    const env = setup();
    const complete = receivedItem(1, { payloadKind: 'completo' });
    const summary = receivedItem(2);
    env.client.page(null, { items: [complete, summary] });
    const xml = receivedXml(complete);
    env.client.xml.set(complete.accessKey, xml);
    const report = await env.service.capture(env.ctx(), MATRIZ);
    expect(report).toMatchObject({ inserted: 2, xmlStored: 1, xmlFailed: 0 });
    // Resumo: nada a baixar (o XML completo só vem depois da ciência, que é decisão de pessoa — F2).
    expect(env.client.xmlCalls).toEqual([complete.accessKey]);
    const files = env.archiveBackend.repository.files;
    expect(files).toHaveLength(1);
    const row = env.backend.repository.rows.find((item) => item.accessKey === complete.accessKey)!;
    expect(files[0]).toMatchObject({ kind: 'xml_recebido', receivedId: row.id, documentId: null, sha256: sha256(xml), source: 'open_notas_br',
      environment: 'simulacao', establishmentId: MATRIZ, accessKey: complete.accessKey, retentionClass: 'nota_fiscal', competence: '2026-12' });
    expect(env.storage.puts[0]).toMatch(new RegExp(`^fiscal/${TENANT}/${COMPANY}/2026-12/${complete.accessKey}-xml_recebido-[0-9a-f]{16}\\.xml$`, 'u'));
    expect(row.xmlDownloaded).toBe(true);
    const detail = await env.service.get(env.ctx(), row.id);
    expect(detail.files).toEqual([expect.objectContaining({ kind: 'xml_recebido', sha256: sha256(xml) })]);
  });

  it('XML que não confere com o recebido (chave/emitente) não é guardado; falha do download não perde a nota e a próxima rodada tenta de novo', async () => {
    const env = setup();
    const first = receivedItem(1, { payloadKind: 'completo' });
    const second = receivedItem(2, { payloadKind: 'completo' });
    env.client.page(null, { items: [first, second] });
    env.client.xml.set(first.accessKey, receivedXml({ accessKey: first.accessKey, issuerCnpj: FORNECEDOR_B }));
    env.client.xml.set(second.accessKey, new ProviderError('FISCAL_PROVIDER_UNREACHABLE'));
    const report = await env.service.capture(env.ctx(), MATRIZ);
    expect(report).toMatchObject({ inserted: 2, xmlStored: 0, xmlFailed: 2 });
    expect(env.archiveBackend.repository.files).toHaveLength(0);
    expect(env.backend.repository.rows.every((row) => !row.xmlDownloaded)).toBe(true);

    env.client.xml.set(second.accessKey, receivedXml(second));
    env.clock.at = new Date(env.clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS);
    env.client.page(null, { items: [] });
    const retry = await env.service.capture(env.ctx(), MATRIZ);
    expect(retry).toMatchObject({ xmlStored: 1 });
    expect(env.backend.repository.rows.find((row) => row.accessKey === second.accessKey)?.xmlDownloaded).toBe(true);
  });

  it('FIX-DS-B (B-11): a competência do XML recebido segue o fuso do ESTABELECIMENTO (Rio Branco), não São Paulo fixo', async () => {
    const env = setup({ establishments: [{ id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true, timeZone: 'America/Rio_Branco' }] });
    // 01/12 00:30 em São Paulo = 30/11 22:30 em Rio Branco (UTC-5): a nota é de novembro para este estabelecimento.
    const item = receivedItem(1, { payloadKind: 'completo', issuedAt: '2026-12-01T03:30:00.000Z' });
    env.client.page(null, { items: [item] });
    env.client.xml.set(item.accessKey, receivedXml(item));
    const report = await env.service.capture(env.ctx(), MATRIZ);
    expect(report).toMatchObject({ inserted: 1, xmlStored: 1 });
    expect(env.archiveBackend.repository.files[0]).toMatchObject({ kind: 'xml_recebido', competence: '2026-11' });
    expect(env.storage.puts[0]).toMatch(new RegExp(`^fiscal/${TENANT}/${COMPANY}/2026-11/${item.accessKey}-xml_recebido-`, 'u'));
  });

  it('XML de simulação só em captura de simulação (marca obrigatória e coerente)', async () => {
    const env = setup({ environment: 'homologacao' });
    const item = receivedItem(1, { payloadKind: 'completo' });
    env.client.page(null, { items: [item] });
    env.client.xml.set(item.accessKey, receivedXml(item, { simulated: true }));
    const report = await env.service.capture(env.ctx(), MATRIZ);
    expect(report).toMatchObject({ inserted: 1, xmlStored: 0, xmlFailed: 1 });
  });

  it('reflete a situação e a manifestação informadas pelo emissor na rodada seguinte, sem mudar estabelecimento nem chave', async () => {
    const env = setup();
    env.client.page(null, { items: [receivedItem(1)] });
    await env.service.capture(env.ctx(), MATRIZ);
    env.clock.at = new Date(env.clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS);
    env.client.page(null, { items: [receivedItem(1, { providerStatus: 'cancelada', manifestation: 'ciencia', totalCents: 99 })] });
    const second = await env.service.capture(env.ctx(), MATRIZ);
    expect(second).toMatchObject({ inserted: 0, updated: 1 });
    expect(env.backend.repository.rows[0]).toMatchObject({ providerStatus: 'cancelada', manifestationStatus: 'ciencia', totalCents: 99, establishmentId: MATRIZ });
  });

  it('estabelecimento desconhecido → 404; emissor desligado → 503 e o cursor guarda o código do erro', async () => {
    const env = setup();
    expect(await codeOf(env.service.capture(env.ctx(), '99999999-9999-4999-8999-999999999999'))).toMatchObject({ code: 'FISCAL_RECEIVED_ESTABLISHMENT_NOT_FOUND', status: 404 });
    const off = setup();
    const service = new FiscalReceivedService({ backend: off.backend, source: fakeReceivedSource(off.client, 'simulacao', { unavailable: true }), archive: off.archive, clock: off.clock });
    expect(await codeOf(service.capture(off.ctx(), MATRIZ))).toMatchObject({ code: 'FISCAL_RECEIVED_SOURCE_UNAVAILABLE', status: 503 });
    expect((await service.cursor(off.ctx(), MATRIZ))?.lastErrorCode).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
  });

  it('FIX-DS-B (B-06): a trilha fiscal_received.captured é gravada na MESMA transação que grava a página', async () => {
    const env = setup();
    env.client.page(null, { items: [receivedItem(1)], nextCursor: 'c1', complete: false })
      .page('c1', { items: [receivedItem(2)], nextCursor: null, complete: true });
    // Cada transação ganha uma marca; a gravação das notas e a trilha precisam usar a mesma.
    let seq = 0;
    const base = env.backend;
    const pageTx = new Set<unknown>();
    const upsert = base.repository.upsert.bind(base.repository);
    base.repository.upsert = async (tx, row) => { pageTx.add(tx); return upsert(tx, row); };
    const backend = { ...base, repository: base.repository, transaction: <T>(scope: Parameters<typeof base.transaction>[0], work: (tx: unknown) => Promise<T>) => {
      const token = { tx: ++seq };
      return base.transaction(scope, () => work(token));
    } };
    const auditTx: unknown[] = [];
    const service = new FiscalReceivedService({ backend, source: env.source, archive: env.archive, clock: env.clock });
    const ctx: ReceivedActorContext = { tenantId: TENANT, companyId: COMPANY, actorId: 'comprador-1', actorKind: 'pessoa',
      audit: async (event, tx) => { if (event.action === 'fiscal_received.captured') auditTx.push(tx); } };
    const report = await service.capture(ctx, MATRIZ);
    expect(report).toMatchObject({ inserted: 2, pages: 2 });
    expect(pageTx.size).toBe(2);
    expect(auditTx).toHaveLength(2);
    expect(auditTx.every((tx) => pageTx.has(tx))).toBe(true);
  });

  it('FIX-DS-B (B-07): no erro da fonte o cursor grava lastCheckedAt e nextAllowedAt com recuo crescente (até o intervalo mínimo)', async () => {
    const env = setup({ establishments: [{ id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true }] });
    env.client.failList = new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const start = env.clock.at.getTime();
    expect(await codeOf(env.service.capture(env.ctx(), MATRIZ))).toMatchObject({ code: 'FISCAL_RECEIVED_SOURCE_UNAVAILABLE' });
    const first = await env.service.cursor(env.ctx(), MATRIZ);
    expect(first).toMatchObject({ lastErrorCode: 'FISCAL_PROVIDER_UNREACHABLE', lastCheckedAt: new Date(start).toISOString(), nextAllowedAt: new Date(start + 5 * 60_000).toISOString() });
    // Antes do recuo: a pessoa recebe 429 e a fonte não é chamada de novo.
    const calls = env.client.listCalls.length;
    expect(await codeOf(env.service.capture(env.ctx(), MATRIZ))).toMatchObject({ code: 'FISCAL_RECEIVED_TOO_SOON', status: 429 });
    expect(env.client.listCalls).toHaveLength(calls);
    // Erros seguidos dobram o recuo, sem passar de 1 hora.
    const gaps: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      env.clock.at = new Date(Date.parse((await env.service.cursor(env.ctx(), MATRIZ))!.nextAllowedAt!));
      await codeOf(env.service.capture(env.ctx(), MATRIZ));
      const cursor = (await env.service.cursor(env.ctx(), MATRIZ))!;
      gaps.push((Date.parse(cursor.nextAllowedAt!) - Date.parse(cursor.lastCheckedAt!)) / 60_000);
    }
    expect(gaps).toEqual([10, 20, 40, 60, 60]);
    // Deu certo: o erro some e vale o intervalo normal.
    env.client.failList = null;
    env.client.page(null, { items: [receivedItem(1)] });
    env.clock.at = new Date(Date.parse((await env.service.cursor(env.ctx(), MATRIZ))!.nextAllowedAt!));
    await env.service.capture(env.ctx(), MATRIZ);
    expect(await env.service.cursor(env.ctx(), MATRIZ)).toMatchObject({ lastErrorCode: null });
  });

  it('lista com filtros e contadores "a manifestar" e "vence em 7 dias"', async () => {
    const env = setup();
    env.client.page(null, { items: [
      receivedItem(1, { manifestationDeadline: '2026-12-14' }),
      receivedItem(2, { manifestationDeadline: '2027-01-30' }),
      receivedItem(3, { manifestation: 'confirmacao', manifestationDeadline: '2026-12-12' }),
      receivedItem(4, { model: 'cte', accessKey: supplierKey(4, '57'), manifestationDeadline: null }),
      receivedItem(5, { providerStatus: 'cancelada', manifestationDeadline: '2026-12-13' }),
    ] });
    await env.service.capture(env.ctx(), MATRIZ);
    const all = await env.service.list(env.ctx(), {});
    expect(all.total).toBe(5);
    expect(all.counters).toEqual({ toManifest: 2, dueIn7Days: 1 });
    expect((await env.service.list(env.ctx(), { model: 'cte' })).items.map((item) => item.accessKey)).toEqual([supplierKey(4, '57')]);
    expect((await env.service.list(env.ctx(), { manifestation: 'a_manifestar' })).total).toBe(2);
    expect((await env.service.list(env.ctx(), { manifestation: 'vence_7_dias' })).items.map((item) => item.accessKey)).toEqual([supplierKey(1)]);
    expect((await env.service.list(env.ctx(), { establishmentId: FILIAL })).total).toBe(0);
    expect((await env.service.list(env.ctx(), { search: supplierKey(2).slice(-10) })).total).toBe(1);
    expect(await codeOf(env.service.get(env.ctx(), '99999999-9999-4999-8999-999999999999'))).toMatchObject({ code: 'FISCAL_RECEIVED_NOT_FOUND', status: 404 });
    expect(await codeOf(env.service.get({ ...env.ctx(), companyId: 'outra-empresa' }, env.backend.repository.rows[0]!.id))).toMatchObject({ status: 404 });
  });
});
