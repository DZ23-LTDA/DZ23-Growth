import { describe, expect, it } from 'vitest';

import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { previewMdfeIssue } from '../api/src/fiscal/manifest/index.js';
import {
  APARECIDA,
  COMPANY_A,
  CPF_1,
  CPF_2,
  TENANT,
  NFE_1,
  NFE_2,
  GOIANIA,
  cargaPropriaInput,
  carregamentoPosteriorInput,
  fiscalCtx,
  manifestCtx,
  mdfeHarness,
  registeredEvent,
  seedFleet,
  type AuditTrail,
} from './helpers/manifest-fixtures.js';

import type { FiscalCancellationError } from '../api/src/fiscal/events/index.js';
import type { ManifestError, ManifestInput } from '../api/src/fiscal/manifest/index.js';

/*
 * F4-M3 (REQ-F4-109): eventos do MDF-e pela porta do provedor — encerramento 110112 e inclusão de condutor 110114 —
 * e a ligação com o cancelamento da E1 (encerrado não cancela, regra K06; 24 h, regra K04). "Encerrado" só com o
 * protocolo do 110112; sem protocolo fica pendente e a rotina reenvia com a MESMA chave. Provedor falso SINTETICO.
 */
const scope = { tenantId: TENANT, companyId: COMPANY_A };
const rejection = async <T extends Error>(promise: Promise<unknown>): Promise<T> => promise.then(() => { throw new Error('esperava erro'); }, (error: T) => error);

async function authorizedMdfe(trail: AuditTrail = [], input: (ids: { tractor: string; driver: string }) => ManifestInput = cargaPropriaInput) {
  const harness = mdfeHarness();
  const fleet = await seedFleet(harness.manifests, trail);
  const { manifest } = await harness.service.create(manifestCtx(trail), {
    ...input({ tractor: fleet.tractor.id, driver: fleet.driver1.id }), idempotencyKey: 'manifesto-eventos-SINTETICO',
  });
  // A prévia da rota (POST /manifests/:id/preview) devolve o previewHash que a emissão da D4 aceita.
  const preview = await previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id);
  const { document } = await harness.issuance.issue(fiscalCtx(trail), {
    origin: preview.origin, type: preview.type, establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: 'emissao-mdfe-eventos-SINTETICO',
  });
  expect(document.status).toBe('autorizada');
  harness.setNow(new Date('2026-12-11T13:00:00.000Z'));
  return { harness, fleet, manifest, document, trail };
}

const closeInput = { uf: 'GO', cityIbge: APARECIDA, closedOn: '2026-12-11' };

describe('encerramento do MDF-e (110112)', () => {
  it('encerramento grava encerrada só com protocolo do 110112', async () => {
    const { harness, document, trail } = await authorizedMdfe();
    const preview = await harness.events.previewClose(fiscalCtx(trail), document.id, closeInput);
    expect(preview.data).toEqual({ nProt: document.protocol, dtEnc: '2026-12-11', cUF: '52', cMun: APARECIDA });
    const result = await harness.events.close(fiscalCtx(trail), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-mdfe-1-SINTETICO' });
    expect(result.closure.state).toBe('encerrado');
    expect(result.closure.protocol).toMatch(/^9\d{14}$/u);
    expect(result.event).toMatchObject({ kind: 'encerramento', result: 'registrado', protocol: result.closure.protocol });
    expect(result.document.status).toBe('autorizada');
    expect(harness.provider.events).toHaveLength(1);
    expect(harness.provider.events[0]).toMatchObject({ kind: 'encerramento', reference: document.reference, data: { nProt: document.protocol, cMun: APARECIDA } });
    expect(trail.map((event) => event.action)).toContain('fiscal.mdfe.close');
    // Mesma chave → o mesmo evento, sem chamar o provedor de novo.
    const replay = await harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-mdfe-1-SINTETICO' });
    expect(replay.replayed).toBe(true);
    expect(harness.provider.events).toHaveLength(1);
    // Já encerrado: novo pedido é recusado (K09, rej. 609).
    expect((await rejection<ManifestError>(harness.events.previewClose(fiscalCtx(), document.id, closeInput))).code).toBe('MDFE_ALREADY_CLOSED');
  });

  it('registrado sem protocolo de 15 dígitos não encerra (fica situacao_incerta)', async () => {
    const { harness, document } = await authorizedMdfe();
    harness.provider.eventScript = () => ({ status: 'registrado', raw: { estado: 'registrado' } });
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    const result = await harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-sem-prova-SINTETICO' });
    expect(result.event.result).toBe('situacao_incerta');
    expect(result.event.protocol).toBeNull();
    expect(result.closure.state).toBe('encerramento_pendente');
  });

  it('encerramento sem protocolo fica processando e o worker reconsulta', async () => {
    const { harness, document } = await authorizedMdfe();
    harness.provider.eventScript = (kind, call) => (call === 1 ? { status: 'processando', raw: { estado: 'processando' } } : registeredEvent(kind));
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    const pending = await harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-processando-SINTETICO' });
    expect(pending.event.result).toBe('processando');
    expect(pending.closure.state).toBe('encerramento_pendente');
    expect((await rejection<ManifestError>(harness.events.previewClose(fiscalCtx(), document.id, closeInput))).code).toBe('MDFE_CLOSE_PENDING');
    const audits: string[] = [];
    const report = await harness.events.reconcilePending(scope, { audit: async (_scope, event) => { audits.push(event.action); } });
    expect(report).toEqual({ processed: 1, registered: 1, failed: 0 });
    // Reenvio com a MESMA chave de idempotência (o provedor devolve o mesmo evento; nunca dois).
    expect(harness.provider.events).toHaveLength(2);
    expect(harness.provider.events[1]!.idempotencyKey).toBe(harness.provider.events[0]!.idempotencyKey);
    const status = await harness.events.status(fiscalCtx(), document.id);
    expect(status.closure.state).toBe('encerrado');
    expect(audits).toEqual(['fiscal.mdfe.close']);
    // Nada mais pendente: a rotina não chama o provedor de novo.
    expect((await harness.events.reconcilePending(scope, { audit: async () => undefined })).processed).toBe(0);
  });

  it('achado 8 (Codex, TRADUTOR-2): reserva vencida (2 min sem resultado) é retomada pela chamada repetida com a MESMA chave; dentro do prazo só repete', async () => {
    const { harness, document } = await authorizedMdfe();
    harness.provider.eventScript = (kind, call) => {
      if (call === 1) throw new Error('conexão caiu antes da resposta SINTETICO');
      return registeredEvent(kind);
    };
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    const input = { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-reserva-vencida-SINTETICO' };
    await expect(harness.events.close(fiscalCtx(), document.id, input)).rejects.toThrow('conexão caiu');
    expect(harness.provider.events).toHaveLength(1);
    // Dentro do prazo da reserva (1 min): repetição pura, nada é reenviado (proteção contra o duplo envio).
    harness.setNow(new Date('2026-12-11T13:01:00.000Z'));
    const within = await harness.events.close(fiscalCtx(), document.id, input);
    expect(within).toMatchObject({ replayed: true, event: { result: 'processando' } });
    expect(harness.provider.events).toHaveLength(1);
    // Corpo diferente com a mesma chave continua conflito, mesmo com a reserva vencida.
    harness.setNow(new Date('2026-12-11T13:03:00.000Z'));
    const conflict = await rejection<ManifestError>(harness.events.close(fiscalCtx(), document.id, { ...input, cityIbge: GOIANIA }));
    expect(conflict.code).toBe('FISCAL_IDEMPOTENCY_CONFLICT');
    expect(harness.provider.events).toHaveLength(1);
    // Vencida (3 min): a chamada repetida retoma, com a MESMA chave no provedor, e grava o resultado.
    const resumed = await harness.events.close(fiscalCtx(), document.id, input);
    expect(resumed.outcome.status).toBe('registrado');
    expect(resumed.closure.state).toBe('encerrado');
    expect(harness.provider.events).toHaveLength(2);
    expect(harness.provider.events[1]!.idempotencyKey).toBe(harness.provider.events[0]!.idempotencyKey);
    expect(harness.provider.events[1]!.data).toEqual(harness.provider.events[0]!.data);
    // Depois: repetição do registrado, e a rotina não tem mais nada a reenviar.
    const again = await harness.events.close(fiscalCtx(), document.id, input);
    expect(again).toMatchObject({ replayed: true, event: { result: 'registrado' } });
    expect(harness.provider.events).toHaveLength(2);
    expect((await harness.events.reconcilePending(scope, { audit: async () => undefined })).processed).toBe(0);
  });

  it('F4-FIX-DS-C (C-07): a rotina só lê os MDF-e com evento pendente; pedido sem dados para refazer não conta como processado', async () => {
    const { harness, document } = await authorizedMdfe();
    harness.provider.eventScript = (kind, call) => (call === 1 ? { status: 'processando', raw: { estado: 'processando' } } : registeredEvent(kind));
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    await harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-c07-SINTETICO' });
    // Pendente sem a marca do condutor: não dá para refazer o pedido (a rotina pula, sem contar).
    await harness.backend.repository.appendEvent(undefined, scope, {
      documentId: document.id, kind: 'inclusao_condutor', result: 'processando', statusBefore: 'autorizada', statusAfter: 'autorizada', protocol: null,
      providerStatus: 'processando', httpStatus: null, errorCode: null, message: `Inclusão de condutor: processando. idem:${'a'.repeat(32)} corpo:${'b'.repeat(16)}`,
      actorId: 'teste', actorKind: 'pessoa', occurredAt: '2026-12-11T13:00:00.000Z',
    });
    const pendingIds = await harness.manifests.repository.mdfesWithPendingEvents(undefined, scope, 50);
    expect(pendingIds).toEqual([document.id]);
    // No banco é uma consulta só (integração); aqui a lista dos pendentes vem pronta e a rotina não varre os autorizados.
    harness.manifests.repository.mdfesWithPendingEvents = async () => pendingIds;
    const repository = harness.backend.repository;
    const list = repository.list.bind(repository);
    let scanned = 0;
    repository.list = async (...args) => { scanned += 1; return list(...args); };
    const report = await harness.events.reconcilePending(scope, { audit: async () => undefined });
    expect(scanned).toBe(0);
    expect(report).toEqual({ processed: 1, registered: 1, failed: 0 });
    repository.list = list;
    expect((await harness.events.status(fiscalCtx(), document.id)).closure.state).toBe('encerrado');
  });

  it('recusa da autoridade grava o evento rejeitado e o MDF-e continua aberto', async () => {
    const { harness, document } = await authorizedMdfe();
    harness.provider.eventScript = () => ({ status: 'rejeitado', rejection: { code: '615', message: 'Rejeição: Data de encerramento anterior (SINTETICO)' }, raw: {} });
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    const result = await harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-rejeitado-SINTETICO' });
    expect(result.outcome.status).toBe('rejeitado');
    expect(result.event).toMatchObject({ result: 'rejeitado', errorCode: '615' });
    expect(result.closure.state).toBe('aberto');
  });

  it('regras do encerramento: município da UF (K03), data não anterior à autorização (K07), prévia vinculada', async () => {
    const { harness, document } = await authorizedMdfe();
    expect((await rejection<ManifestError>(harness.events.previewClose(fiscalCtx(), document.id, { ...closeInput, cityIbge: '5300108' }))).code).toBe('MDFE_EVENT_INVALID');
    const before = await rejection<ManifestError>(harness.events.previewClose(fiscalCtx(), document.id, { ...closeInput, closedOn: '2026-12-09' }));
    expect(before.code).toBe('MDFE_EVENT_INVALID');
    expect(JSON.stringify(before.details)).toContain('K07');
    const stale = await rejection<ManifestError>(harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: 'ab'.repeat(32), idempotencyKey: 'encerrar-previa-velha-SINTETICO' }));
    expect(stale.code).toBe('MDFE_EVENT_PREVIEW_STALE');
    expect(harness.provider.events).toHaveLength(0);
  });

  it('sem a capacidade do evento no emissor → erro do provedor e nada enviado', async () => {
    const { harness, document } = await authorizedMdfe();
    harness.provider.supportedEvents = ['cancelamento'];
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    const error = await rejection<Error & { code?: string }>(harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-sem-capacidade-SINTETICO' }) as Promise<unknown>);
    expect(error.code).toBe('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
    expect(harness.provider.events).toHaveLength(0);
  });
});

describe('inclusão de condutor (110114)', () => {
  it('inclusão de condutor acrescenta o condutor e a linha do tempo mostra o evento', async () => {
    const { harness, document, fleet, trail } = await authorizedMdfe();
    const preview = await harness.events.previewAddDriver(fiscalCtx(trail), document.id, { driverId: fleet.driver2.id });
    expect(preview.driver).toEqual({ id: fleet.driver2.id, name: fleet.driver2.name, cpfMasked: '***.444.777-**' });
    const result = await harness.events.addDriver(fiscalCtx(trail), document.id, { driverId: fleet.driver2.id, previewHash: preview.previewHash, idempotencyKey: 'incluir-condutor-2-SINTETICO' });
    expect(result.event).toMatchObject({ kind: 'inclusao_condutor', result: 'registrado' });
    expect(result.event.protocol).toMatch(/^\d{15}$/u);
    expect(harness.provider.events[0]).toMatchObject({ kind: 'inclusao_condutor', data: { xNome: fleet.driver2.name, CPF: CPF_2 } });
    const status = await harness.events.status(fiscalCtx(), document.id);
    expect(status.addedDrivers).toEqual([{ id: fleet.driver2.id, name: fleet.driver2.name, cpfMasked: '***.444.777-**' }]);
    const view = await harness.issuance.get(fiscalCtx(), document.id);
    expect(view.timeline.map((event) => event.kind)).toContain('inclusao_condutor');
    // O mesmo condutor de novo (ou um que já está no MDF-e) → 409.
    expect((await rejection<ManifestError>(harness.events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id }))).code).toBe('MDFE_DRIVER_ALREADY_INCLUDED');
    expect((await rejection<ManifestError>(harness.events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver1.id }))).code).toBe('MDFE_DRIVER_ALREADY_INCLUDED');
  });

  it('MDF-e encerrado não recebe condutor (K04, rej. 609)', async () => {
    const { harness, document, fleet } = await authorizedMdfe();
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    await harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-antes-condutor-SINTETICO' });
    expect((await rejection<ManifestError>(harness.events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id }))).code).toBe('MDFE_ALREADY_CLOSED');
  });

  it('CPF do condutor não aparece em log, auditoria nem AccountingEvent', async () => {
    const trail: AuditTrail = [];
    const { harness, document, fleet } = await authorizedMdfe(trail);
    const preview = await harness.events.previewAddDriver(fiscalCtx(trail), document.id, { driverId: fleet.driver2.id });
    await harness.events.addDriver(fiscalCtx(trail), document.id, { driverId: fleet.driver2.id, previewHash: preview.previewHash, idempotencyKey: 'incluir-condutor-lgpd-SINTETICO' });
    const closePreview = await harness.events.previewClose(fiscalCtx(trail), document.id, closeInput);
    await harness.events.close(fiscalCtx(trail), document.id, { ...closeInput, previewHash: closePreview.previewHash, idempotencyKey: 'encerrar-lgpd-SINTETICO' });
    const events = await harness.backend.repository.listEvents(undefined, scope, document.id);
    const calculation = await harness.backend.repository.findById(undefined, scope, document.id);
    const everything = JSON.stringify({ trail, events, calculation });
    for (const secret of [CPF_1, CPF_2, '982.247', '444.777']) expect(everything).not.toContain(secret);
    // MDF-e não gera evento contábil (H3): nenhuma trilha `accounting.*` nem `AccountingEvent`.
    expect(trail.some((event) => event.action.startsWith('accounting'))).toBe(false);
  });
});

describe('inclusão de DF-e (110115) no MDF-e com carregamento posterior', () => {
  const dfeInput = { loadingCityIbge: APARECIDA, cityIbge: GOIANIA, keys: [NFE_1, NFE_2] };

  it('só em MDF-e com carregamento posterior (K05, rej. 708) → 409 MDFE_DFE_NOT_ALLOWED', async () => {
    const { harness, document } = await authorizedMdfe();
    const error = await rejection<ManifestError>(harness.events.previewAddDocuments(fiscalCtx(), document.id, dfeInput));
    expect(error.code).toBe('MDFE_DFE_NOT_ALLOWED');
    expect(error.statusCode).toBe(409);
    expect(JSON.stringify(error.details)).toContain('K05');
  });

  it('inclusão de DF-e registra com protocolo, as NF-e entram na situação e a linha do tempo mostra o evento', async () => {
    const trail: AuditTrail = [];
    const { harness, document } = await authorizedMdfe(trail, carregamentoPosteriorInput);
    const preview = await harness.events.previewAddDocuments(fiscalCtx(trail), document.id, dfeInput);
    expect(preview.data).toEqual({
      nProt: document.protocol, cMunCarrega: APARECIDA, xMunCarrega: 'Aparecida de Goiania',
      infDoc: [{ cMunDescarga: GOIANIA, xMunDescarga: 'Goiania', chNFe: NFE_1 }, { cMunDescarga: GOIANIA, xMunDescarga: 'Goiania', chNFe: NFE_2 }],
    });
    const result = await harness.events.addDocuments(fiscalCtx(trail), document.id, { ...dfeInput, previewHash: preview.previewHash, idempotencyKey: 'incluir-dfe-1-SINTETICO' });
    expect(result.event).toMatchObject({ kind: 'inclusao_dfe', result: 'registrado' });
    expect(result.event.protocol).toMatch(/^\d{15}$/u);
    expect(harness.provider.events[0]).toMatchObject({ kind: 'inclusao_dfe', data: preview.data });
    const status = await harness.events.status(fiscalCtx(), document.id);
    expect(status.includedDocuments).toEqual([{ loadingCityIbge: APARECIDA, cityIbge: GOIANIA, keys: [NFE_1, NFE_2], protocol: result.event.protocol }]);
    expect((await harness.issuance.get(fiscalCtx(), document.id)).timeline.map((event) => event.kind)).toContain('inclusao_dfe');
    expect(trail.map((event) => event.action)).toContain('fiscal.mdfe.add_documents');
    // Mesma chave → o mesmo evento; NF-e já incluída de novo → 409.
    const replay = await harness.events.addDocuments(fiscalCtx(), document.id, { ...dfeInput, previewHash: preview.previewHash, idempotencyKey: 'incluir-dfe-1-SINTETICO' });
    expect(replay.replayed).toBe(true);
    expect(harness.provider.events).toHaveLength(1);
    expect((await rejection<ManifestError>(harness.events.previewAddDocuments(fiscalCtx(), document.id, { ...dfeInput, keys: [NFE_2] }))).code).toBe('MDFE_DFE_ALREADY_INCLUDED');
  });

  it('regras: carregamento da UF de início (K06), descarregamento da UF de fim (K08), NF-e modelo 55 com DV (K10), prévia vinculada', async () => {
    const { harness, document } = await authorizedMdfe([], carregamentoPosteriorInput);
    const failure = async (input: typeof dfeInput) => rejection<ManifestError>(harness.events.previewAddDocuments(fiscalCtx(), document.id, input));
    expect(JSON.stringify((await failure({ ...dfeInput, loadingCityIbge: '5300108' })).details)).toContain('K06');
    expect(JSON.stringify((await failure({ ...dfeInput, cityIbge: '5300108' })).details)).toContain('K08');
    const badKey = await failure({ ...dfeInput, keys: [`${NFE_1.slice(0, 43)}${(Number(NFE_1.at(-1)) + 1) % 10}`] });
    expect(badKey.code).toBe('FISCAL_ACCESS_KEY_INVALID');
    expect(JSON.stringify(badKey.details)).toContain('K10');
    expect((await failure({ ...dfeInput, keys: [] })).code).toBe('MDFE_EVENT_INVALID');
    const stale = await rejection<ManifestError>(harness.events.addDocuments(fiscalCtx(), document.id, { ...dfeInput, previewHash: 'ab'.repeat(32), idempotencyKey: 'incluir-dfe-velha-SINTETICO' }));
    expect(stale.code).toBe('MDFE_EVENT_PREVIEW_STALE');
    expect(harness.provider.events).toHaveLength(0);
  });

  it('sem protocolo fica pendente e a rotina reenvia com a mesma chave; a NF-e só conta depois do protocolo', async () => {
    const { harness, document } = await authorizedMdfe([], carregamentoPosteriorInput);
    harness.provider.eventScript = (kind, call) => (call === 1 ? { status: 'processando', raw: { estado: 'processando' } } : registeredEvent(kind));
    const preview = await harness.events.previewAddDocuments(fiscalCtx(), document.id, dfeInput);
    const pending = await harness.events.addDocuments(fiscalCtx(), document.id, { ...dfeInput, previewHash: preview.previewHash, idempotencyKey: 'incluir-dfe-pendente-SINTETICO' });
    expect(pending.event.result).toBe('processando');
    expect((await harness.events.status(fiscalCtx(), document.id)).includedDocuments).toEqual([]);
    const report = await harness.events.reconcilePending(scope, { audit: async () => undefined });
    expect(report).toEqual({ processed: 1, registered: 1, failed: 0 });
    expect(harness.provider.events[1]).toMatchObject({ kind: 'inclusao_dfe', idempotencyKey: harness.provider.events[0]!.idempotencyKey, data: harness.provider.events[0]!.data });
    expect((await harness.events.status(fiscalCtx(), document.id)).includedDocuments.map((item) => item.keys)).toEqual([[NFE_1, NFE_2]]);
  });

  it('encerrar MDF-e com carregamento posterior sem inclusão de DF-e → 409 (K10 do encerramento, rej. 715); depois da inclusão, encerra', async () => {
    const { harness, document } = await authorizedMdfe([], carregamentoPosteriorInput);
    const close = { uf: 'GO', cityIbge: GOIANIA, closedOn: '2026-12-11' };
    const blocked = await rejection<ManifestError>(harness.events.previewClose(fiscalCtx(), document.id, close));
    expect(blocked.code).toBe('MDFE_CLOSE_WITHOUT_DFE');
    expect(JSON.stringify(blocked.details)).toContain('715');
    const preview = await harness.events.previewAddDocuments(fiscalCtx(), document.id, dfeInput);
    await harness.events.addDocuments(fiscalCtx(), document.id, { ...dfeInput, previewHash: preview.previewHash, idempotencyKey: 'incluir-dfe-antes-encerrar-SINTETICO' });
    const closePreview = await harness.events.previewClose(fiscalCtx(), document.id, close);
    const closed = await harness.events.close(fiscalCtx(), document.id, { ...close, previewHash: closePreview.previewHash, idempotencyKey: 'encerrar-depois-dfe-SINTETICO' });
    expect(closed.closure.state).toBe('encerrado');
    // Encerrado não recebe DF-e (K04, rej. 609).
    expect((await rejection<ManifestError>(harness.events.previewAddDocuments(fiscalCtx(), document.id, { ...dfeInput, keys: [NFE_1] }))).code).toBe('MDFE_ALREADY_CLOSED');
  });
});

describe('cancelamento do MDF-e (E1) com o encerramento da M3', () => {
  const cancellation = (harness: ReturnType<typeof mdfeHarness>) => new FiscalCancellationService({ backend: harness.backend, providers: harness.providers, clock: harness.clock });
  const justification = 'Cancelamento SINTETICO de teste do MDF-e';

  it('cancelar MDF-e encerrado → 409 FISCAL_CANCEL_NOT_ALLOWED', async () => {
    const { harness, document } = await authorizedMdfe();
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, closeInput);
    await harness.events.close(fiscalCtx(), document.id, { ...closeInput, previewHash: preview.previewHash, idempotencyKey: 'encerrar-antes-cancelar-SINTETICO' });
    const error = await rejection<FiscalCancellationError>(cancellation(harness).cancel(fiscalCtx(), document.id, {
      justification, previewHash: 'ab'.repeat(32), idempotencyKey: 'cancelar-encerrado-SINTETICO',
    }));
    expect(error.code).toBe('FISCAL_CANCEL_NOT_ALLOWED');
    expect(error.statusCode).toBe(409);
  });

  it('cancelar com 25 h → 409 FISCAL_CANCEL_DEADLINE_PASSED', async () => {
    const { harness, document } = await authorizedMdfe();
    harness.setNow(new Date(Date.parse(document.authorizedAt!) + 25 * 3_600_000));
    const error = await rejection<FiscalCancellationError>(cancellation(harness).cancel(fiscalCtx(), document.id, {
      justification, previewHash: 'ab'.repeat(32), idempotencyKey: 'cancelar-25h-SINTETICO',
    }));
    expect(error.code).toBe('FISCAL_CANCEL_DEADLINE_PASSED');
  });

});
