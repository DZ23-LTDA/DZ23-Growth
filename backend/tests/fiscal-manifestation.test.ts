import { describe, expect, it } from 'vitest';

import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  FiscalManifestationService,
  FiscalReceivedService,
  MANIFESTACAO_PRAZOS,
  MANIFEST_ALERT_THRESHOLDS,
  MANIFEST_EVENT_TYPES,
  RECEIVED_MIN_INTERVAL_MS,
  createManifestationDeadlinesJob,
  evaluateManifestDeadline,
  inMemoryFiscalManifestationBackend,
  inMemoryFiscalReceivedBackend,
} from '../api/src/fiscal/received/index.js';
import { MemoryArchiveStorage, sha256 } from './helpers/fiscal-archive-fakes.js';
import { FakeManifestSender, manifestationEventXml, notReached } from './helpers/fiscal-manifestation-fakes.js';
import { FakeReceivedClient, MATRIZ_CNPJ, fakeReceivedSource, receivedItem, receivedXml, supplierKey } from './helpers/fiscal-received-fakes.js';

import type { ManifestKind } from '../api/src/fiscal/providers/index.js';
import type { ReceivedActorContext } from '../api/src/fiscal/received/index.js';

/*
 * F4-F2: manifestação do destinatário (REQ-F4-013), sem banco.
 * Fontes conferidas no texto oficial baixado (K1): Ajuste SINIEF 07/05, cláusulas décima quinta-A, -B e -C (redação do
 * Ajuste SINIEF 14/26 no caput e no § 6º; § 4º do Ajuste 44/20; §§ 2º e 3º do Ajuste 43/23) e NT 2020.001 v1.60 (itens 3,
 * 4 e 6.3; regras H01 a H06). Eventos 210210 ciência, 210200 confirmação, 210220 desconhecimento, 210240 operação não
 * realizada. O bloco MANIFESTACAO_PRAZOS da K1 diz "90 dias para qualquer manifestação": o texto oficial dá 10 dias para a
 * ciência (§ 4º) — vale a fonte.
 * Dados SINTETICOS.
 */
const TENANT = 'tenant-f2-sintetico';
const COMPANY = 'company-f2-sintetico';
const MATRIZ = '11111111-1111-4111-8111-1111111111f2';
const KEY_OK = 'chave-de-envio-SINTETICA-0001';

function setup(options: { onRegistered?: (accessKey: string, kind: ManifestKind) => void } = {}) {
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
  const receivedBackend = inMemoryFiscalReceivedBackend({
    establishments: [{ tenantId: TENANT, companyId: COMPANY, id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true, active: true, timeZone: 'America/Sao_Paulo' }],
    archive: archiveBackend.repository,
  });
  const storage = new MemoryArchiveStorage(clock);
  const archive = new FiscalArchiveService({ backend: archiveBackend, storage, clock, received: receivedBackend.archivePort });
  const client = new FakeReceivedClient();
  const capture = new FiscalReceivedService({ backend: receivedBackend, source: fakeReceivedSource(client), archive, clock, storage });
  const sender = new FakeManifestSender(options.onRegistered);
  const backend = inMemoryFiscalManifestationBackend(receivedBackend);
  const service = new FiscalManifestationService({ backend, sender, clock, storage });
  const audits: Array<{ action: string; after?: Record<string, unknown> }> = [];
  const ctx = (actorId = 'comprador-1', actorKind: 'pessoa' | 'sistema' = 'pessoa'): ReceivedActorContext => ({
    tenantId: TENANT, companyId: COMPANY, actorId, actorKind, audit: async (event) => { audits.push(event); },
  });
  const scope = { tenantId: TENANT, companyId: COMPANY };
  const systemAudit = async (_scope: unknown, event: { action: string }) => { audits.push(event); };

  /** Captura as notas e devolve o id da recebida de cada chave. */
  async function receive(...items: ReturnType<typeof receivedItem>[]): Promise<string[]> {
    client.page(null, { items });
    await capture.capture(ctx(), MATRIZ);
    clock.at = new Date(clock.at.getTime() + RECEIVED_MIN_INTERVAL_MS);
    return items.map((item) => receivedBackend.repository.rows.find((row) => row.accessKey === item.accessKey)!.id);
  }

  async function manifest(receivedId: string, kind: ManifestKind, extra: { justification?: string; idempotencyKey?: string; actor?: ReceivedActorContext } = {}) {
    const actor = extra.actor ?? ctx();
    const preview = await service.preview(actor, receivedId, kind);
    return service.manifest(actor, receivedId, {
      kind, previewHash: preview.previewHash, idempotencyKey: extra.idempotencyKey ?? `${KEY_OK}-${kind}-${Math.random().toString(36).slice(2)}`,
      ...(extra.justification === undefined ? {} : { justification: extra.justification }),
    });
  }

  return { clock, archiveBackend, receivedBackend, storage, client, capture, sender, backend, service, ctx, scope, audits, systemAudit, receive, manifest };
}

const failure = (promise: Promise<unknown>) => promise.then(() => null, (error: { code: string; statusCode: number; details?: Record<string, unknown> }) => ({
  code: error.code, status: error.statusCode, details: error.details,
}));

const JUSTIFICATION = 'Mercadoria recusada na entrega (SINTETICO)';

describe('F4-F2: manifestação do destinatário', () => {
  it('ciência libera o XML completo na próxima captura', async () => {
    const env = setup({
      // O emissor só passa a entregar o XML completo depois da ciência (NT 2020.001 item 3.D).
      onRegistered: (accessKey, kind) => {
        if (kind !== 'ciencia') return;
        const item = receivedItem(1, { payloadKind: 'completo', nsu: '000000000000201' });
        env.client.page(null, { items: [item] });
        env.client.xml.set(accessKey, receivedXml(item));
      },
    });
    const [id] = await env.receive(receivedItem(1));
    expect(env.receivedBackend.repository.rows[0]).toMatchObject({ payloadKind: 'resumo', xmlDownloaded: false });

    const result = await env.manifest(id!, 'ciencia');
    expect(result.manifestation).toMatchObject({ kind: 'ciencia', eventType: '210210', sequence: 1, result: 'registrado' });
    expect(result.manifestation.protocol).toMatch(/^\d{15}$/u);
    expect(result.received.manifestationStatus).toBe('ciencia');
    expect(env.sender.calls).toEqual([{ accessKey: supplierKey(1), kind: 'ciencia', environment: 'simulacao' }]);

    const report = await env.capture.capture(env.ctx(), MATRIZ);
    expect(report).toMatchObject({ updated: 1, xmlStored: 1 });
    expect(env.receivedBackend.repository.rows[0]).toMatchObject({ payloadKind: 'completo', xmlDownloaded: true, manifestationStatus: 'ciencia' });
    expect(env.audits.map((event) => event.action)).toContain('fiscal_received.manifested');
  });

  it('FIX-DS-B (B-10): a resposta de manifestar mantém o vínculo com a importação de produtos (productImportId)', async () => {
    const env = setup();
    const [id] = await env.receive(receivedItem(1));
    const importId = '33333333-3333-4333-8333-3333333333f2';
    env.receivedBackend.repository.rows.find((row) => row.id === id)!.productImportId = importId;
    const result = await env.manifest(id!, 'confirmacao');
    expect(result.received).toMatchObject({ id, productImportId: importId, manifestationStatus: 'confirmacao' });
  });

  it('não realizada sem justificativa → 422', async () => {
    const env = setup();
    const [id] = await env.receive(receivedItem(2));
    for (const justification of [undefined, '', 'curta demais..', 'x'.repeat(256), `linha\u0000de controle ${'x'.repeat(20)}`]) {
      const preview = await env.service.preview(env.ctx(), id!, 'nao_realizada');
      const refused = await failure(env.service.manifest(env.ctx(), id!, {
        kind: 'nao_realizada', previewHash: preview.previewHash, idempotencyKey: KEY_OK, ...(justification === undefined ? {} : { justification }),
      }));
      expect(refused, String(justification)).toMatchObject({ code: 'FISCAL_MANIFEST_JUSTIFICATION_REQUIRED', status: 422 });
    }
    // Justificativa só existe no evento 210240 (NT 2020.001, leiaute P20): nos outros, 422.
    const confirm = await env.service.preview(env.ctx(), id!, 'confirmacao');
    expect(await failure(env.service.manifest(env.ctx(), id!, { kind: 'confirmacao', previewHash: confirm.previewHash, idempotencyKey: KEY_OK, justification: JUSTIFICATION })))
      .toMatchObject({ code: 'FISCAL_MANIFEST_JUSTIFICATION_NOT_ALLOWED', status: 422 });
    expect(env.sender.calls).toHaveLength(0);

    const done = await env.manifest(id!, 'nao_realizada', { justification: `  ${JUSTIFICATION}  ` });
    expect(done.manifestation).toMatchObject({ kind: 'nao_realizada', eventType: '210240', result: 'registrado' });
    expect(env.sender.calls[0]).toMatchObject({ kind: 'nao_realizada', justification: JUSTIFICATION });
  });

  it('conclusiva não roda sozinha nem com a ciência automática ligada', async () => {
    const env = setup();
    const [first, second] = await env.receive(receivedItem(3), receivedItem(4));

    // Padrão desligado (PEND-34): a rotina não manifesta nada.
    expect(await env.service.settings(env.ctx('dono-1'), MATRIZ)).toMatchObject({ autoAcknowledge: false, pendency: 'PEND-34' });
    expect(await env.service.autoAcknowledgeDue(env.scope, { audit: env.systemAudit })).toMatchObject({ sent: 0 });
    expect(env.sender.calls).toHaveLength(0);

    // A dona liga (prévia + confirmação): a rotina só dá CIÊNCIA, uma vez por nota.
    const settings = await env.service.settings(env.ctx('dono-1'), MATRIZ);
    await env.service.setAutoAcknowledge(env.ctx('dono-1'), { establishmentId: MATRIZ, enabled: true, previewHash: settings.previewHash });
    expect(await env.service.autoAcknowledgeDue(env.scope, { audit: env.systemAudit })).toMatchObject({ sent: 2, failed: 0 });
    expect(env.sender.calls.map((call) => call.kind)).toEqual(['ciencia', 'ciencia']);
    expect(await env.service.autoAcknowledgeDue(env.scope, { audit: env.systemAudit })).toMatchObject({ sent: 0 });
    expect(env.sender.calls).toHaveLength(2);
    const history = await env.service.history(env.ctx(), first!);
    expect(history).toEqual([expect.objectContaining({ kind: 'ciencia', actorKind: 'sistema', automatic: true, result: 'registrado' })]);

    // Conclusiva por "sistema" é recusada no serviço (e no banco, pelo CHECK da 20261210000800).
    for (const kind of ['confirmacao', 'desconhecimento', 'nao_realizada'] as const) {
      const system = env.ctx('sistema:prazos-manifestacao', 'sistema');
      const preview = await env.service.preview(system, second!, kind);
      expect(await failure(env.service.manifest(system, second!, {
        kind, previewHash: preview.previewHash, idempotencyKey: `${KEY_OK}-${kind}`, ...(kind === 'nao_realizada' ? { justification: JUSTIFICATION } : {}),
      }))).toMatchObject({ code: 'FISCAL_MANIFEST_PERSON_REQUIRED', status: 403 });
    }
    expect(env.sender.calls).toHaveLength(2);
    expect(env.receivedBackend.repository.rows.every((row) => row.manifestationStatus === 'ciencia')).toBe(true);
  });

  it('ligar a ciência automática exige a prévia vigente; desligar volta ao padrão', async () => {
    const env = setup();
    expect(await failure(env.service.setAutoAcknowledge(env.ctx('dono-1'), { establishmentId: MATRIZ, enabled: true, previewHash: 'a'.repeat(64) })))
      .toMatchObject({ code: 'FISCAL_RECEIVED_SETUP_PREVIEW_STALE', status: 409 });
    const before = await env.service.settings(env.ctx('dono-1'), MATRIZ);
    const on = await env.service.setAutoAcknowledge(env.ctx('dono-1'), { establishmentId: MATRIZ, enabled: true, previewHash: before.previewHash });
    expect(on).toMatchObject({ autoAcknowledge: true, decidedBy: 'dono-1' });
    // A prévia velha (de quando estava desligada) não serve mais.
    expect(await failure(env.service.setAutoAcknowledge(env.ctx('dono-1'), { establishmentId: MATRIZ, enabled: false, previewHash: before.previewHash })))
      .toMatchObject({ code: 'FISCAL_RECEIVED_SETUP_PREVIEW_STALE' });
    const off = await env.service.setAutoAcknowledge(env.ctx('dono-1'), { establishmentId: MATRIZ, enabled: false, previewHash: on.previewHash });
    expect(off.autoAcknowledge).toBe(false);
    expect(env.audits.filter((event) => event.action === 'fiscal_setup.received_auto_acknowledge.changed')).toHaveLength(2);
    expect(await failure(env.service.settings(env.ctx('dono-1'), '99999999-9999-4999-8999-999999999999')))
      .toMatchObject({ code: 'FISCAL_RECEIVED_ESTABLISHMENT_NOT_FOUND', status: 404 });
  });

  it('prazo vem da regra com fonte', async () => {
    // Função pura: ciência 10 dias (§ 4º, Ajuste 44/20); conclusiva 90 dias desde 01/06/2026 (Ajuste 14/26) e 180 antes.
    expect(evaluateManifestDeadline({ kind: 'ciencia', authorizationDate: '2026-12-08', firstConclusiveDate: null }))
      .toMatchObject({ dueDate: '2026-12-18', ruleId: 'ciencia-ajuste-44-20' });
    expect(evaluateManifestDeadline({ kind: 'confirmacao', authorizationDate: '2026-12-08', firstConclusiveDate: null }))
      .toMatchObject({ dueDate: '2027-03-08', ruleId: 'conclusiva-ajuste-14-26' });
    expect(evaluateManifestDeadline({ kind: 'desconhecimento', authorizationDate: '2026-05-20', firstConclusiveDate: null }))
      .toMatchObject({ dueDate: '2026-11-16', ruleId: 'conclusiva-ajuste-44-20' });
    expect(evaluateManifestDeadline({ kind: 'confirmacao', authorizationDate: '2026-12-08', firstConclusiveDate: '2026-12-09' }))
      .toMatchObject({ dueDate: '2027-01-08', ruleId: 'retificacao-ajuste-43-23' });
    expect(evaluateManifestDeadline({ kind: 'confirmacao', authorizationDate: null, firstConclusiveDate: null })).toMatchObject({ dueDate: null, ruleId: null });
    expect(evaluateManifestDeadline({ kind: 'ciencia', authorizationDate: '2019-01-10', firstConclusiveDate: null })).toMatchObject({ dueDate: null, ruleId: null });
    for (const rule of MANIFESTACAO_PRAZOS) expect(rule.source, rule.id).toMatch(/Ajuste SINIEF 07\/05, cláusula décima quinta-C/u);
    expect(MANIFEST_EVENT_TYPES).toEqual({ ciencia: '210210', confirmacao: '210200', desconhecimento: '210220', nao_realizada: '210240' });

    const env = setup();
    const [id, old] = await env.receive(receivedItem(5), receivedItem(6, { issuedAt: '2026-05-20T13:00:00.000Z', manifestationDeadline: null }));
    const ciencia = await env.service.preview(env.ctx(), id!, 'ciencia');
    expect(ciencia).toMatchObject({ allowed: true, dueDate: '2026-12-18', eventType: '210210', sequence: 1 });
    expect(ciencia.deadlineSource).toContain('§ 4º');
    expect(ciencia.deadlineSource).toContain('Ajuste SINIEF 44/20');
    const conclusive = await env.service.preview(env.ctx(), id!, 'confirmacao');
    expect(conclusive).toMatchObject({ allowed: true, dueDate: '2027-03-08' });
    expect(conclusive.deadlineSource).toContain('Ajuste SINIEF 14/26');

    // Fora do prazo → 409 com o prazo e a fonte; nada vai ao emissor.
    const late = await failure(env.manifest(old!, 'desconhecimento'));
    expect(late).toMatchObject({ code: 'FISCAL_MANIFEST_DEADLINE_PASSED', status: 409, details: { kind: 'desconhecimento', dueDate: '2026-11-16' } });
    expect(String(late?.details?.source)).toContain('Ajuste SINIEF 44/20');
    env.clock.at = new Date('2026-12-19T03:30:00.000Z'); // 19/12 00:30 em São Paulo: o dia 18 acabou
    const lateCiencia = await failure(env.manifest(id!, 'ciencia'));
    expect(lateCiencia).toMatchObject({ code: 'FISCAL_MANIFEST_DEADLINE_PASSED', details: { dueDate: '2026-12-18' } });
    expect(env.sender.calls).toHaveLength(0);

    const deadlines = await env.service.deadlines(env.scope, env.clock.now().toISOString());
    expect(deadlines.filter((item) => item.receivedId === id)).toEqual([
      expect.objectContaining({ kind: 'confirmacao', dueDate: '2027-03-08' }),
      expect.objectContaining({ kind: 'desconhecimento', dueDate: '2027-03-08' }),
      expect.objectContaining({ kind: 'nao_realizada', dueDate: '2027-03-08' }),
    ]);
    expect(deadlines.some((item) => item.receivedId === old)).toBe(false);
  });

  it('alerta a 7, 3 e 1 dia, uma vez cada', async () => {
    expect(MANIFEST_ALERT_THRESHOLDS).toEqual([7, 3, 1]);
    const env = setup();
    const [pending, confirmed] = await env.receive(receivedItem(7), receivedItem(8));
    await env.manifest(confirmed!, 'confirmacao');
    const at = async (instant: string) => {
      env.clock.at = new Date(instant);
      return (await env.service.scanAlerts(env.scope)).created;
    };
    // Prazo 08/03/2027 (90 dias da autorização em 08/12/2026), dia civil de São Paulo.
    expect(await at('2027-02-28T15:00:00.000Z')).toBe(0); // 8 dias
    expect(await at('2027-03-01T15:00:00.000Z')).toBe(1); // 7 dias
    expect(await at('2027-03-01T20:00:00.000Z')).toBe(0);
    expect(await at('2027-03-02T15:00:00.000Z')).toBe(0); // 6 dias
    expect(await at('2027-03-05T15:00:00.000Z')).toBe(1); // 3 dias
    expect(await at('2027-03-05T23:00:00.000Z')).toBe(0);
    expect(await at('2027-03-07T15:00:00.000Z')).toBe(1); // 1 dia
    expect(await at('2027-03-08T15:00:00.000Z')).toBe(0); // vence hoje: o de 1 dia já foi
    expect(await at('2027-03-10T15:00:00.000Z')).toBe(0); // vencido
    const alerts = await env.service.alerts(env.scope);
    expect(alerts.map((alert) => [alert.receivedId, alert.thresholdDays, alert.dueDate])).toEqual([
      [pending, 7, '2027-03-08'], [pending, 3, '2027-03-08'], [pending, 1, '2027-03-08'],
    ]);
    expect(alerts.every((alert) => alert.title === 'NF-e pendente de manifestação')).toBe(true);
  });

  it('rotina parada não despeja os alertas atrasados: só o mais urgente', async () => {
    const env = setup();
    await env.receive(receivedItem(9));
    env.clock.at = new Date('2027-03-06T15:00:00.000Z'); // 2 dias: o de 3 dias, não o de 7
    expect((await env.service.scanAlerts(env.scope)).created).toBe(1);
    expect((await env.service.alerts(env.scope)).map((alert) => alert.thresholdDays)).toEqual([3]);
  });

  it('FIX-O8 item 2: o sino tira a nota manifestada de forma conclusiva e a vencida (data civil do estabelecimento, relógio do serviço)', async () => {
    const env = setup();
    const [pending, confirmed] = await env.receive(receivedItem(11), receivedItem(12));
    env.clock.at = new Date('2027-03-05T15:00:00.000Z'); // 3 dias do prazo de 08/03/2027
    expect((await env.service.scanAlerts(env.scope)).created).toBe(2);
    expect(await env.service.bellAlerts(env.scope, { limit: 50 })).toMatchObject({ count: 2 });
    await env.manifest(confirmed!, 'confirmacao');
    const afterConfirm = await env.service.bellAlerts(env.scope, { limit: 50 });
    expect(afterConfirm).toMatchObject({ count: 1, alerts: [{ receivedId: pending, thresholdDays: 3, dueDate: '2027-03-08' }] });
    // A rotina (scanAlerts) continua vendo todos os alertas gravados (dedupe), inclusive o da nota já confirmada.
    expect((await env.service.alerts(env.scope)).map((alert) => alert.receivedId).sort()).toEqual([pending, confirmed].sort());
    env.clock.at = new Date('2027-03-09T02:59:00.000Z'); // 08/03 23:59 em São Paulo: vence hoje, ainda aparece
    expect((await env.service.bellAlerts(env.scope, { limit: 50 })).count).toBe(1);
    env.clock.at = new Date('2027-03-09T03:00:00.000Z'); // 09/03 00:00 em São Paulo: vencido
    expect(await env.service.bellAlerts(env.scope, { limit: 50 })).toEqual({ count: 0, alerts: [] });
  });

  it('mesma chave não manifesta duas vezes', async () => {
    const env = setup();
    const [id] = await env.receive(receivedItem(10));
    const preview = await env.service.preview(env.ctx(), id!, 'confirmacao');
    const first = await env.service.manifest(env.ctx(), id!, { kind: 'confirmacao', previewHash: preview.previewHash, idempotencyKey: KEY_OK });
    const replay = await env.service.manifest(env.ctx(), id!, { kind: 'confirmacao', previewHash: preview.previewHash, idempotencyKey: KEY_OK });
    expect(replay.manifestation.id).toBe(first.manifestation.id);
    expect(replay.replay).toBe(true);
    expect(env.sender.calls).toHaveLength(1);
    // Mesma chave de envio com outro pedido → 409; outra chave com a mesma manifestação já válida → 409.
    const other = await env.service.preview(env.ctx(), id!, 'desconhecimento');
    expect(await failure(env.service.manifest(env.ctx(), id!, { kind: 'desconhecimento', previewHash: other.previewHash, idempotencyKey: KEY_OK })))
      .toMatchObject({ code: 'FISCAL_MANIFEST_IDEMPOTENCY_CONFLICT', status: 409 });
    expect(await failure(env.manifest(id!, 'confirmacao'))).toMatchObject({ code: 'FISCAL_MANIFEST_ALREADY_REGISTERED', status: 409 });
    expect(env.sender.calls).toHaveLength(1);
  });

  it('retificação: cada conclusiva até 2 vezes, vale a última, em até 30 dias da primeira', async () => {
    const env = setup();
    const [id] = await env.receive(receivedItem(11));
    await env.manifest(id!, 'confirmacao');
    const changed = await env.manifest(id!, 'desconhecimento');
    expect(changed.manifestation).toMatchObject({ eventType: '210220', sequence: 1 });
    expect(changed.received.manifestationStatus).toBe('desconhecimento');
    const back = await env.manifest(id!, 'confirmacao');
    expect(back.manifestation).toMatchObject({ eventType: '210200', sequence: 2 });
    expect(back.received.manifestationStatus).toBe('confirmacao');
    await env.manifest(id!, 'desconhecimento');
    // Confirmação já usada 2 vezes: a 3ª é recusada (Ajuste 07/05 cl. 15-C § 2º; regra H02 da NT 2020.001).
    expect(await failure(env.manifest(id!, 'confirmacao'))).toMatchObject({ code: 'FISCAL_MANIFEST_SEQUENCE_EXHAUSTED', status: 409 });
    // Ciência depois de manifestação conclusiva → recusa (regra H06).
    expect(await failure(env.manifest(id!, 'ciencia'))).toMatchObject({ code: 'FISCAL_MANIFEST_NOT_ALLOWED', status: 409 });

    const env2 = setup();
    const [id2] = await env2.receive(receivedItem(12));
    await env2.manifest(id2!, 'confirmacao');
    env2.clock.at = new Date('2027-01-12T15:00:00.000Z'); // mais de 30 dias da primeira
    const late = await failure(env2.manifest(id2!, 'desconhecimento'));
    expect(late).toMatchObject({ code: 'FISCAL_MANIFEST_DEADLINE_PASSED' });
    expect(String(late?.details?.source)).toContain('Ajuste SINIEF 43/23');
  });

  it('evento só "registrado" com a prova do emissor; recusa e incerteza não mudam a nota', async () => {
    const env = setup();
    const [id] = await env.receive(receivedItem(13));
    // 2xx sem protocolo → situação incerta; nada muda na nota.
    env.sender.script.push({ status: 'registrado', raw: {} });
    const uncertain = await env.manifest(id!, 'confirmacao', { idempotencyKey: `${KEY_OK}-incerta` });
    expect(uncertain.manifestation).toMatchObject({ result: 'situacao_incerta', protocol: null });
    expect(uncertain.received.manifestationStatus).toBe('sem_manifestacao');
    // Prova de OUTRO evento (tpEvento 210210 numa confirmação) também não vale.
    env.sender.script.push({ status: 'registrado', protocol: '912345678901234', raw: { prova: { tpEvento: '210210', nSeqEvento: 1, nProt: '912345678901234', cStat: '135', dhRegEvento: '2026-12-10T12:00:00-03:00' } } });
    const preview = await env.service.preview(env.ctx(), id!, 'confirmacao');
    const wrong = await env.service.manifest(env.ctx(), id!, { kind: 'confirmacao', previewHash: preview.previewHash, idempotencyKey: `${KEY_OK}-incerta` });
    expect(wrong.manifestation.result).toBe('situacao_incerta');
    // A mesma chave tenta de novo e conclui com a prova.
    const done = await env.service.manifest(env.ctx(), id!, { kind: 'confirmacao', previewHash: preview.previewHash, idempotencyKey: `${KEY_OK}-incerta` });
    expect(done.manifestation).toMatchObject({ result: 'registrado', sequence: 1 });
    expect(done.received.manifestationStatus).toBe('confirmacao');
    expect(env.sender.calls).toHaveLength(3);

    // Recusa da autoridade → 422 com o motivo; a nota fica como estava.
    const [other] = await env.receive(receivedItem(14));
    env.sender.script.push({ status: 'rejeitado', rejection: { code: '596', message: 'Rejeicao SINTETICA' }, raw: {} });
    expect(await failure(env.manifest(other!, 'desconhecimento'))).toMatchObject({ code: 'FISCAL_MANIFEST_REJECTED', status: 422, details: { authorityCode: '596' } });
    expect((await env.service.history(env.ctx(), other!))[0]).toMatchObject({ result: 'rejeitado', rejection: { code: '596' } });
    expect(env.receivedBackend.repository.rows.find((row) => row.id === other)!.manifestationStatus).toBe('sem_manifestacao');

    // Não chegou ao emissor → 503 e a mesma chave pode tentar de novo.
    env.sender.script.push(notReached());
    const preview2 = await env.service.preview(env.ctx(), other!, 'confirmacao');
    expect(await failure(env.service.manifest(env.ctx(), other!, { kind: 'confirmacao', previewHash: preview2.previewHash, idempotencyKey: `${KEY_OK}-rede` })))
      .toMatchObject({ code: 'FISCAL_MANIFEST_NOT_SENT', status: 503 });
    const retried = await env.service.manifest(env.ctx(), other!, { kind: 'confirmacao', previewHash: preview2.previewHash, idempotencyKey: `${KEY_OK}-rede` });
    expect(retried.manifestation.result).toBe('registrado');
  });

  it('prévia velha → 409; só NF-e autorizada; ciência e desconhecimento não valem em NF-e cancelada', async () => {
    const env = setup();
    const [id, cte, cancelled] = await env.receive(
      receivedItem(15),
      receivedItem(16, { model: 'cte', accessKey: supplierKey(16, '57'), manifestationDeadline: null }),
      receivedItem(17, { providerStatus: 'cancelada' }),
    );
    const preview = await env.service.preview(env.ctx(), id!, 'ciencia');
    await env.manifest(id!, 'ciencia');
    expect(await failure(env.service.manifest(env.ctx(), id!, { kind: 'ciencia', previewHash: preview.previewHash, idempotencyKey: `${KEY_OK}-velha` })))
      .toMatchObject({ code: 'FISCAL_MANIFEST_ALREADY_REGISTERED' });
    const conclusive = await env.service.preview(env.ctx(), id!, 'confirmacao');
    expect(await failure(env.service.manifest(env.ctx(), id!, { kind: 'confirmacao', previewHash: 'b'.repeat(64), idempotencyKey: `${KEY_OK}-velha2` })))
      .toMatchObject({ code: 'FISCAL_MANIFEST_PREVIEW_STALE', status: 409 });
    expect(conclusive.allowed).toBe(true);

    const cteRefused = await env.service.preview(env.ctx(), cte!, 'ciencia');
    expect(cteRefused).toMatchObject({ allowed: false, code: 'FISCAL_MANIFEST_NOT_ALLOWED' });
    expect(await failure(env.manifest(cte!, 'confirmacao'))).toMatchObject({ code: 'FISCAL_MANIFEST_NOT_ALLOWED' });
    for (const kind of ['ciencia', 'desconhecimento'] as const) {
      expect(await failure(env.manifest(cancelled!, kind)), kind).toMatchObject({ code: 'FISCAL_MANIFEST_NOT_ALLOWED' });
    }
    expect(env.sender.calls.map((call) => call.kind)).toEqual(['ciencia']);
  });

  it('XML do evento vai para o arquivo fiscal (xml_evento, sha256); faltando, a rotina guarda depois', async () => {
    const env = setup();
    const [id, later] = await env.receive(receivedItem(18), receivedItem(19));
    const done = await env.manifest(id!, 'confirmacao');
    const detail = await env.capture.get(env.ctx(), id!);
    const eventFile = detail.files.find((file) => file.kind === 'xml_evento');
    const expected = manifestationEventXml({ key: supplierKey(18), kind: 'confirmacao', protocol: done.manifestation.protocol! });
    expect(eventFile).toMatchObject({ kind: 'xml_evento', sha256: sha256(expected), eventId: done.manifestation.id });
    expect(env.storage.puts.some((key) => key.includes(`${supplierKey(18)}-xml_evento-210200-1-`))).toBe(true);

    // XML que não confere (outro protocolo) não é guardado.
    env.sender.withEventXml = false;
    const pending = await env.manifest(later!, 'confirmacao');
    expect((await env.service.history(env.ctx(), later!))[0]).toMatchObject({ result: 'registrado', xmlFileId: null });
    env.sender.eventXmls.set(`${supplierKey(19)}:210200:1`, manifestationEventXml({ key: supplierKey(19), kind: 'confirmacao', protocol: '911111111111111' }));
    expect(await env.service.archivePendingEventXml(env.scope, { audit: env.systemAudit })).toMatchObject({ stored: 0, failed: 1 });
    env.sender.eventXmls.set(`${supplierKey(19)}:210200:1`, manifestationEventXml({ key: supplierKey(19), kind: 'confirmacao', protocol: pending.manifestation.protocol! }));
    expect(await env.service.archivePendingEventXml(env.scope, { audit: env.systemAudit })).toMatchObject({ stored: 1, failed: 0 });
    expect((await env.service.history(env.ctx(), later!))[0]!.xmlFileId).not.toBeNull();
    expect(await env.service.archivePendingEventXml(env.scope, { audit: env.systemAudit })).toMatchObject({ stored: 0, failed: 0 });
  });

  it('rotina prazos-manifestacao: ciência automática (se ligada), alertas e XML pendente; nunca conclusiva', async () => {
    const env = setup();
    await env.receive(receivedItem(20));
    const job = createManifestationDeadlinesJob(async () => ({ service: env.service, audit: env.systemAudit }));
    expect(job.name).toBe('prazos-manifestacao');
    const result = await job.run({ scope: env.scope, now: env.clock.now() } as Parameters<typeof job.run>[0]);
    expect(result).toEqual({ processed: 1, failed: 0 });
    expect(env.sender.calls).toHaveLength(0);
  });
});
