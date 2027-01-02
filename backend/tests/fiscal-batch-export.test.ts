import { createHash, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { FiscalBatchExportService, FiscalDeliveryError, buildZip, manifestCsv } from '../api/src/fiscal/delivery/index.js';
import { MARKED_SALES_FILE, markedSalesCsv } from '../api/src/fiscal/delivery/marked-sales.js';
import { DELIVERY_SCOPE, OTHER_SCOPE, deliveryEnv, readZip } from './helpers/fiscal-delivery-fakes.js';
import { SINTETICO_CNPJ, SINTETICO_EST, syntheticAccessKey } from './helpers/fiscal-issuance-fakes.js';
import { bytes, eventXml, nfeProcXml } from './helpers/fiscal-archive-fakes.js';

import type { DeliveryEnv } from './helpers/fiscal-delivery-fakes.js';
import type { FiscalFileRow } from '../api/src/fiscal/archive/index.js';
import type { MarkedSaleRow } from '../api/src/fiscal/delivery/marked-sales.js';

/*
 * F4-G2: exportação de um mês (competência) em pacote ZIP — XML dos emitidos, dos eventos e dos recebidos + manifesto.csv
 * (chave, tipo, situação, valor, sha256). Gerada pelo worker, guardada no armazenamento com link curto e prazo, `fiscal` ver,
 * só a empresa, o estabelecimento, o ambiente e a competência pedidos, e o escopo do perfil. Sem rede e sem banco; SINTETICO.
 */
const sha = (body: Uint8Array | Buffer) => createHash('sha256').update(body).digest('hex');
const SYSTEM_AUDIT = async () => undefined;

async function codeOf(promise: Promise<unknown>): Promise<{ code: string; status: number } | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof FiscalDeliveryError) return { code: error.code, status: error.statusCode };
    throw error;
  }
}

/** XML de nota RECEBIDA guardado (a F1 liga o recebido; aqui a linha entra direto, como o banco a carimbaria). */
async function seedReceived(env: DeliveryEnv, input: { accessKey: string; competence: string; status?: string; totalCents?: number | null; scope?: typeof DELIVERY_SCOPE; environment?: 'producao' | 'simulacao' }) {
  const scope = input.scope ?? DELIVERY_SCOPE;
  const body = bytes(nfeProcXml({ key: input.accessKey, cnpj: '99888777000166', tpAmb: '1' }));
  const receivedId = randomUUID();
  const objectKey = `fiscal/${scope.tenantId}/${scope.companyId}/${input.competence}/${input.accessKey}-xml_recebido-${sha(body).slice(0, 16)}.xml`;
  await env.storage.putObject({ key: objectKey, body, contentType: 'application/xml' });
  const row: FiscalFileRow = {
    id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, documentId: null, receivedId, eventId: null, kind: 'xml_recebido', pdfKind: null,
    sha256: sha(body), sizeBytes: body.byteLength, contentType: 'application/xml', source: 'open_notas_br', environment: input.environment ?? 'producao',
    establishmentId: SINTETICO_EST, competence: input.competence, accessKey: input.accessKey, origin: null, retentionClass: 'nota_fiscal', retentionPolicyVersion: 1,
    objectKey, createdBy: 'sistema:arquivo-fiscal', createdAt: env.clock.now().toISOString(), originOwnerId: null,
  };
  env.archiveBackend.repository.files.push(row);
  env.repository.seedReceived(receivedId, { providerStatus: input.status ?? 'autorizada', totalCents: input.totalCents ?? null });
  return { row, body };
}

async function ready(env: DeliveryEnv, request: Parameters<DeliveryEnv['exporter']['requestExport']>[1], ctx = env.ctx()) {
  const queued = await env.exporter.requestExport(ctx, request);
  const report = await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT });
  return { queued, report, view: await env.exporter.getExport(ctx, queued.export.id) };
}

describe('F4-G2: exportação por competência', () => {
  it('o pacote traz só a empresa, o estabelecimento, o ambiente e a competência pedidos, e o sha256 de cada arquivo confere', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const first = await env.issue();
    const second = await env.issue();
    // Evento de cancelamento da primeira nota (XML do evento guardado).
    const events = await env.issuanceBackend.repository.listEvents(undefined, DELIVERY_SCOPE, first.document.id);
    const eventBody = bytes(eventXml({ key: first.document.accessKey!, tpAmb: '1' }));
    await env.archive.storeNow(env.system(), { documentId: first.document.id, kind: 'xml_evento', eventId: events[0]!.id, body: eventBody, source: 'open_notas_br' });
    const received = await seedReceived(env, { accessKey: syntheticAccessKey('55', 901), competence: '2026-12', status: 'autorizada', totalCents: 55_000 });
    // Fora do pedido: outra competência, outra empresa e outro ambiente.
    await seedReceived(env, { accessKey: syntheticAccessKey('55', 902), competence: '2026-11' });
    await seedReceived(env, { accessKey: syntheticAccessKey('55', 903), competence: '2026-12', scope: OTHER_SCOPE });
    await seedReceived(env, { accessKey: syntheticAccessKey('55', 904), competence: '2026-12', environment: 'simulacao' });

    const { queued, report, view } = await ready(env, { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(queued).toMatchObject({ replay: false, export: { status: 'pendente', competence: '2026-12', environment: 'producao', establishmentId: SINTETICO_EST } });
    expect(report).toEqual({ processed: 1, failed: 0, purged: 0 });
    expect(view.export).toMatchObject({ status: 'pronta', fileCount: 4, requestedBy: 'financeiro-1' });
    expect(view.export.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(Date.parse(view.export.expiresAt!)).toBeGreaterThan(env.clock.now().getTime());

    const download = await env.exporter.downloadUrl(env.ctx(), queued.export.id);
    expect(download.expiresInSeconds).toBe(300);
    const zipKey = env.storage.puts.at(-1)!;
    expect(zipKey).toBe(`fiscal-exports/${DELIVERY_SCOPE.tenantId}/${DELIVERY_SCOPE.companyId}/${queued.export.id}.zip`);
    const zipBytes = env.storage.objects.get(zipKey)!.body;
    expect(sha(zipBytes)).toBe(view.export.sha256);
    const entries = readZip(zipBytes);

    const manifestText = entries.get('manifesto.csv')!.toString('utf8');
    const rows = manifestText.trim().split('\r\n').map((line) => line.split(','));
    expect(rows[0]).toEqual(['chave', 'tipo', 'situacao', 'valor', 'sha256', 'arquivo']);
    expect(rows).toHaveLength(5);
    const names = [...entries.keys()].filter((name) => name !== 'manifesto.csv').sort();
    expect(names).toHaveLength(4);
    for (const row of rows.slice(1)) {
      const file = entries.get(row[5]!);
      expect(file, row[5]).toBeDefined();
      expect(sha(file!)).toBe(row[4]);
    }
    expect(names.some((name) => name.startsWith('emitidas/'))).toBe(true);
    expect(names.some((name) => name.startsWith('eventos/'))).toBe(true);
    expect(names.filter((name) => name.startsWith('recebidas/'))).toHaveLength(1);
    expect(rows.slice(1).map((row) => row[1]).sort()).toEqual(['xml_autorizado', 'xml_autorizado', 'xml_evento', 'xml_recebido']);

    const byKey = (key: string, kind: string) => rows.slice(1).find((row) => row[0] === key && row[1] === kind)!;
    expect(byKey(first.document.accessKey!, 'xml_autorizado').slice(2, 4)).toEqual(['autorizada', '100.00']);
    expect(byKey(second.document.accessKey!, 'xml_autorizado').slice(2, 4)).toEqual(['autorizada', '100.00']);
    expect(byKey(first.document.accessKey!, 'xml_evento')[3]).toBe('');
    expect(byKey(received.row.accessKey!, 'xml_recebido').slice(2, 4)).toEqual(['autorizada', '550.00']);
    expect(entries.get(byKey(received.row.accessKey!, 'xml_recebido')[5]!)!.equals(Buffer.from(received.body))).toBe(true);
    expect(entries.has('SEM-VALOR-FISCAL.txt')).toBe(false);
  });

  it('o ambiente pedido manda: simulação sai com a marca SEM-VALOR-FISCAL e nunca mistura com produção', async () => {
    const env = await deliveryEnv({ environment: 'simulacao' });
    const sim = await env.issue();
    await seedReceived(env, { accessKey: syntheticAccessKey('55', 905), competence: '2026-12', environment: 'producao' });
    const empty = await ready(env, { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(empty.view.export).toMatchObject({ status: 'pronta', fileCount: 1, environment: 'producao' });
    const prod = readZip(env.storage.objects.get(env.storage.puts.at(-1)!)!.body);
    expect([...prod.keys()].some((name) => name.includes(sim.document.accessKey!))).toBe(false);

    const simulated = await ready(env, { establishmentId: SINTETICO_EST, competence: '2026-12', environment: 'simulacao' });
    expect(simulated.view.export).toMatchObject({ status: 'pronta', fileCount: 1, environment: 'simulacao' });
    const zip = readZip(env.storage.objects.get(env.storage.puts.at(-1)!)!.body);
    expect(zip.get('SEM-VALOR-FISCAL.txt')!.toString('utf8')).toContain('sem valor fiscal');
    expect(zip.get('manifesto.csv')!.toString('utf8')).toContain(sim.document.accessKey!);
  });

  it('escopo do perfil: "só os seus" exporta só as notas da própria operação e nenhum recebido', async () => {
    const env = await deliveryEnv({ environment: 'producao', owners: { '55555555-5555-4555-8555-555555555555': 'vendedor-9' } });
    await env.issue({}, '55555555-5555-4555-8555-555555555555');
    const mine = await env.issue({}, '66666666-6666-4666-8666-666666666666');
    await seedReceived(env, { accessKey: syntheticAccessKey('55', 906), competence: '2026-12' });
    const own = env.ctx({ actorId: 'financeiro-1', ownOnly: true });
    const { view } = await ready(env, { establishmentId: SINTETICO_EST, competence: '2026-12' }, own);
    expect(view.export.fileCount).toBe(1);
    const zip = readZip(env.storage.objects.get(env.storage.puts.at(-1)!)!.body);
    expect(zip.get('manifesto.csv')!.toString('utf8')).toContain(mine.document.accessKey!);
    expect([...zip.keys()].some((name) => name.startsWith('recebidas/'))).toBe(false);
    // Quem tem a visão inteira não vê o pedido restrito de outra pessoa como se fosse completo, mas lista os dele.
    expect((await env.exporter.listExports(own)).items).toHaveLength(1);
  });

  it('R27 (REV2): as vendas marcadas sem nota do mês vão num arquivo próprio, com motivo e quem marcou; o pacote de "só os seus" não leva', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    await env.issue();
    const row: MarkedSaleRow = {
      number: '42', factDate: '2026-12-10', totalCents: 123_456, missingCents: 100_000, situation: 'rejeitada', markedByName: null,
      mark: { id: 'm-1', kind: 'dispensada', reason: '=1+1, "Brinde"', documentNumber: null, accessKey: null, createdBy: 'dono-1', createdAt: '2026-12-26T15:00:00.000Z' },
    };
    const asked: string[] = [];
    const pack = async (rows: MarkedSaleRow[], ctx = env.ctx()) => {
      const exporter = new FiscalBatchExportService({ backend: env.deliveryBackend, storage: env.storage, clock: env.clock, markedSales: async (_scope, competence) => { asked.push(competence); return rows; } });
      await exporter.requestExport(ctx, { establishmentId: SINTETICO_EST, competence: '2026-12' });
      expect(await exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT })).toMatchObject({ processed: 1, failed: 0 });
      return readZip(env.storage.objects.get(env.storage.puts.at(-1)!)!.body);
    };
    const full = await pack([row]);
    expect(full.get(MARKED_SALES_FILE)!.toString('utf8')).toBe(markedSalesCsv([row]));
    expect(markedSalesCsv([row]).split('\r\n')[1]).toBe(`42,2026-12-10,1234.56,1000.00,nota rejeitada,dispensada de nota,"'=1+1, ""Brinde""",,,pessoa sem nome cadastrado,2026-12-26T15:00:00.000Z`);
    expect(full.get('manifesto.csv')!.toString('utf8')).not.toContain('Brinde');
    expect((await pack([])).has(MARKED_SALES_FILE)).toBe(false);
    expect(asked).toEqual(['2026-12', '2026-12']);
    expect((await pack([row], env.ctx({ actorId: 'financeiro-1', ownOnly: true }))).has(MARKED_SALES_FILE)).toBe(false);
    expect(asked).toHaveLength(2);
  });

  it('arquivo adulterado no armazenamento → a exportação falha com FISCAL_EXPORT_INTEGRITY e nada é publicado', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    await env.issue();
    const objectKey = env.storage.puts[0]!;
    env.storage.objects.set(objectKey, { body: Buffer.from('<adulterado/>'), contentType: 'application/xml' });
    const putsBefore = env.storage.puts.length;
    const { report, view } = await ready(env, { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(report).toEqual({ processed: 0, failed: 1, purged: 0 });
    expect(view.export).toMatchObject({ status: 'falhou', errorCode: 'FISCAL_EXPORT_INTEGRITY', sha256: null });
    expect(view.export).not.toHaveProperty('objectKey');
    expect(env.storage.puts).toHaveLength(putsBefore);
    expect(await codeOf(env.exporter.downloadUrl(env.ctx(), view.export.id))).toEqual({ code: 'FISCAL_EXPORT_NOT_READY', status: 409 });
    expect(env.logs.some((entry) => entry.payload.event === 'fiscal.export.integrity_failed')).toBe(true);
  });

  it('armazenamento fora: tenta de novo (até 3) e só então falha', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    await env.issue();
    env.storage.failGet = true;
    const queued = await env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-12' });
    for (let round = 1; round <= 2; round += 1) {
      await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT });
      expect((await env.exporter.getExport(env.ctx(), queued.export.id)).export, `rodada ${round}`).toMatchObject({ status: 'pendente', errorCode: 'FISCAL_EXPORT_STORAGE_UNAVAILABLE' });
    }
    await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT });
    expect((await env.exporter.getExport(env.ctx(), queued.export.id)).export).toMatchObject({ status: 'falhou', errorCode: 'FISCAL_EXPORT_STORAGE_UNAVAILABLE' });
    env.storage.failGet = false;
    const again = await env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(again.replay).toBe(false);
    await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT });
    expect((await env.exporter.getExport(env.ctx(), again.export.id)).export.status).toBe('pronta');
  });

  it('link curto e prazo: antes de pronta → 409; depois do prazo → 410; TTL fora de 1–900 s → 400', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    await env.issue();
    const queued = await env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(await codeOf(env.exporter.downloadUrl(env.ctx(), queued.export.id))).toEqual({ code: 'FISCAL_EXPORT_NOT_READY', status: 409 });
    await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT });
    expect((await env.exporter.downloadUrl(env.ctx(), queued.export.id, { ttlSeconds: 900 })).expiresInSeconds).toBe(900);
    expect(await codeOf(env.exporter.downloadUrl(env.ctx(), queued.export.id, { ttlSeconds: 901 }))).toEqual({ code: 'FISCAL_DOWNLOAD_TTL_INVALID', status: 400 });
    const url = (await env.exporter.downloadUrl(env.ctx(), queued.export.id)).url;
    expect(env.storage.open(url, env.clock.now())).toBeInstanceOf(Buffer);
    env.clock.at = new Date('2026-12-17T15:00:01.000Z');
    expect(await codeOf(env.exporter.downloadUrl(env.ctx(), queued.export.id))).toEqual({ code: 'FISCAL_EXPORT_EXPIRED', status: 410 });
  });

  it('depois do prazo o worker apaga o ZIP vencido (só ele) e marca a linha; os XML guardados ficam', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const { document } = await env.issue();
    const queued = await env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-12' });
    await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT });
    const zipKey = env.storage.puts.at(-1)!;
    expect(await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT })).toMatchObject({ purged: 0 });
    env.clock.at = new Date('2026-12-17T15:00:01.000Z');
    const purgeAudits: string[] = [];
    expect(await env.exporter.runPending(DELIVERY_SCOPE, { audit: async (_scope, event) => { purgeAudits.push(event.action); } })).toEqual({ processed: 0, failed: 0, purged: 1 });
    expect(purgeAudits).toEqual(['fiscal.export.purged']);
    expect(env.storage.deleted).toEqual([zipKey]);
    expect(env.storage.objects.has(zipKey)).toBe(false);
    expect(env.storage.objects.has(env.storage.puts[0]!)).toBe(true);
    expect((await env.exporter.getExport(env.ctx(), queued.export.id)).export).toMatchObject({ status: 'pronta', objectPurgedAt: '2026-12-17T15:00:01.000Z' });
    expect(await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT })).toMatchObject({ purged: 0 });
    expect(document.id).toBeTruthy();
  });

  it('pedido repetido enquanto o anterior não terminou devolve o mesmo; competência e estabelecimento inválidos são recusados', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const a = await env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-12' });
    const b = await env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(b).toMatchObject({ replay: true, export: { id: a.export.id } });
    expect((await env.exporter.listExports(env.ctx())).items).toHaveLength(1);
    expect(await codeOf(env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-13' }))).toEqual({ code: 'FISCAL_EXPORT_COMPETENCE_INVALID', status: 422 });
    expect(await codeOf(env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2099-01' }))).toEqual({ code: 'FISCAL_EXPORT_COMPETENCE_INVALID', status: 422 });
    expect(await codeOf(env.exporter.requestExport(env.ctx(), { establishmentId: '88888888-8888-4888-8888-888888888888', competence: '2026-12' })))
      .toEqual({ code: 'FISCAL_EXPORT_ESTABLISHMENT_NOT_FOUND', status: 404 });
    expect(await codeOf(env.exporter.getExport(env.ctx(), '99999999-9999-4999-8999-999999999999'))).toEqual({ code: 'FISCAL_EXPORT_NOT_FOUND', status: 404 });
  });

  it.each([
    // Noronha está uma hora à frente de Brasília; Manaus, uma atrás. 1º de janeiro de 2027 na virada de cada lugar.
    ['America/Noronha', '2027-01-01T02:30:00.000Z', '2027-01', null],
    ['America/Noronha', '2027-01-01T01:59:59.000Z', '2027-01', 'FISCAL_EXPORT_COMPETENCE_INVALID'],
    ['America/Sao_Paulo', '2027-01-01T02:30:00.000Z', '2027-01', 'FISCAL_EXPORT_COMPETENCE_INVALID'],
    ['America/Sao_Paulo', '2027-01-01T03:00:00.000Z', '2027-01', null],
    ['America/Manaus', '2027-01-01T03:30:00.000Z', '2027-01', 'FISCAL_EXPORT_COMPETENCE_INVALID'],
    ['America/Manaus', '2027-01-01T04:00:00.000Z', '2027-01', null],
    ['America/Manaus', '2027-01-01T03:30:00.000Z', '2026-12', null],
  ])('PEND-214: o mês só começa quando começa no fuso do estabelecimento (%s, %s, %s)', async (timeZone, at, competence, refusal) => {
    const env = await deliveryEnv({ environment: 'producao', timeZone });
    env.clock.at = new Date(at);
    const failure = await codeOf(env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence }));
    expect(failure?.code ?? null).toBe(refusal);
    expect((await env.exporter.listExports(env.ctx())).items).toHaveLength(refusal ? 0 : 1);
  });

  it('a empresa B nunca vê nem baixa exportação da A', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    await env.issue();
    const queued = await env.exporter.requestExport(env.ctx(), { establishmentId: SINTETICO_EST, competence: '2026-12' });
    await env.exporter.runPending(DELIVERY_SCOPE, { audit: SYSTEM_AUDIT });
    const other = env.ctx({ ...OTHER_SCOPE });
    expect(await codeOf(env.exporter.getExport(other, queued.export.id))).toEqual({ code: 'FISCAL_EXPORT_NOT_FOUND', status: 404 });
    expect(await codeOf(env.exporter.downloadUrl(other, queued.export.id))).toEqual({ code: 'FISCAL_EXPORT_NOT_FOUND', status: 404 });
    expect((await env.exporter.listExports(other)).items).toEqual([]);
  });
});

describe('F4-G2: ZIP e manifesto', () => {
  it('o ZIP é legível, guarda os bytes exatos e recusa nome perigoso', () => {
    const big = Buffer.from('a'.repeat(5000));
    const zip = buildZip([
      { name: 'manifesto.csv', data: Buffer.from('chave,tipo\r\n', 'utf8') },
      { name: 'emitidas/ação-1.xml', data: big },
      { name: 'recebidas/vazio.xml', data: Buffer.alloc(0) },
    ], new Date('2026-12-10T15:00:00.000Z'));
    const entries = readZip(zip);
    expect([...entries.keys()]).toEqual(['manifesto.csv', 'emitidas/ação-1.xml', 'recebidas/vazio.xml']);
    expect(entries.get('emitidas/ação-1.xml')!.equals(big)).toBe(true);
    expect(zip.length).toBeLessThan(big.length);
    for (const name of ['../fora.xml', '/abs.xml', 'a/../b.xml', 'C:\\x.xml', 'a\\b.xml', '', 'x\u0000.xml']) {
      expect(() => buildZip([{ name, data: big }], new Date())).toThrow();
    }
    expect(() => buildZip([{ name: 'a.xml', data: big }, { name: 'a.xml', data: big }], new Date())).toThrow();
  });

  it('manifesto.csv: cabeçalho fixo, CRLF, aspas só quando precisa e sem fórmula', () => {
    const csv = manifestCsv([
      { key: '35261212345678000195550010000000011000000011', kind: 'xml_autorizado', status: 'autorizada', valueCents: 123_456, sha256: 'a'.repeat(64), file: 'emitidas/a.xml' },
      { key: null, kind: 'xml_evento', status: '=cmd|"x"', valueCents: null, sha256: 'b'.repeat(64), file: 'eventos/b,c.xml' },
    ]);
    expect(csv).toBe([
      'chave,tipo,situacao,valor,sha256,arquivo',
      `35261212345678000195550010000000011000000011,xml_autorizado,autorizada,1234.56,${'a'.repeat(64)},emitidas/a.xml`,
      `,xml_evento,"'=cmd|""x""",,${'b'.repeat(64)},"eventos/b,c.xml"`,
      '',
    ].join('\r\n'));
    expect(SINTETICO_CNPJ).toBeTruthy();
  });
});

describe('FIX-DS-B (item 3): o XML da inutilização entra no pacote da competência', () => {
  it('pasta inutilizacoes/, tipo xml_inutilizacao e situação homologada no manifesto; o sha256 confere', async () => {
    const env = await deliveryEnv({ environment: 'producao' });
    const body = bytes('<?xml version="1.0" encoding="UTF-8"?><retInutNFe versao="4.00"><infInut><tpAmb>1</tpAmb><cStat>102</cStat><nProt>812345678901234</nProt></infInut></retInutNFe>');
    const numberVoidId = randomUUID();
    const objectKey = `fiscal/${DELIVERY_SCOPE.tenantId}/${DELIVERY_SCOPE.companyId}/2026-12/inut-55-1-10-12-xml_inutilizacao-${sha(body).slice(0, 16)}.xml`;
    await env.storage.putObject({ key: objectKey, body, contentType: 'application/xml' });
    const row: FiscalFileRow = {
      id: randomUUID(), tenantId: DELIVERY_SCOPE.tenantId, companyId: DELIVERY_SCOPE.companyId, documentId: null, receivedId: null, numberVoidId, eventId: null,
      kind: 'xml_inutilizacao', pdfKind: null, sha256: sha(body), sizeBytes: body.byteLength, contentType: 'application/xml', source: 'open_notas_br', environment: 'producao',
      establishmentId: SINTETICO_EST, competence: '2026-12', accessKey: null, origin: null, retentionClass: 'nota_fiscal', retentionPolicyVersion: 1,
      objectKey, createdBy: 'sistema:arquivo-fiscal', createdAt: env.clock.now().toISOString(), originOwnerId: null,
    };
    env.archiveBackend.repository.files.push(row);
    const { queued, view } = await ready(env, { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(view.export).toMatchObject({ status: 'pronta', fileCount: 1 });
    const entries = readZip(env.storage.objects.get(`fiscal-exports/${DELIVERY_SCOPE.tenantId}/${DELIVERY_SCOPE.companyId}/${queued.export.id}.zip`)!.body);
    const manifest = entries.get('manifesto.csv')!.toString('utf8').trim().split('\r\n').map((line) => line.split(','));
    expect(manifest.slice(1).map((line) => [line[1], line[2], line[4]])).toEqual([['xml_inutilizacao', 'homologada', sha(body)]]);
    expect(manifest[1]![5]).toMatch(/^inutilizacoes\/.+-xml_inutilizacao-[0-9a-f]{16}\.xml$/u);
    expect(sha(entries.get(manifest[1]![5]!)!)).toBe(sha(body));
  });
});
