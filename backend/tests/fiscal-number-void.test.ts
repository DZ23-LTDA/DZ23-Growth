import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  FiscalNumberVoidService,
  inMemoryNumberVoidBackend,
  seriesGapsFromProvider,
} from '../api/src/fiscal/events/void-numbers.index.js';
import { createCorrectionLetterRecheckJob } from '../api/src/fiscal/events/correction-letter-recheck.job.js';
import { createNumberVoidRecheckJob } from '../api/src/fiscal/events/void-numbers-recheck.job.js';
import {
  voidFakeProvider,
  voidProcessing,
  voidProtocol,
  voidRegistered,
  voidRejected,
  voidWithoutProtocol,
  voidWrongStatus,
} from './helpers/fiscal-number-void-fakes.js';
import {
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  outcome,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';
import type { FiscalNumberVoidError, NumberVoidActorContext, NumberVoidAuditEvent, NumberVoidInput } from '../api/src/fiscal/events/void-numbers.index.js';
import type { FiscalEnvironment } from '../api/src/fiscal/providers/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F4-E3: inutilização de numeração (REQ-F4-008; adendo DEC-69: REQ-F4-118, PEND-42 do lado técnico). Serviço sem banco e sem rede
 * (provedor falso no papel da autoridade), relógio injetado. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const OTHER_EST = '22222222-2222-4222-8222-222222222222';
const JUST = 'Numeração SINTETICA pulada por falha de energia no caixa';
let keySeq = 0;
const newKey = () => `chave-inutilizacao-e3-${String(++keySeq).padStart(4, '0')}`;

function setup(options: { environment?: FiscalEnvironment; establishments?: string[] } = {}) {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const documents = inMemoryFiscalIssuanceBackend();
  const backend = inMemoryNumberVoidBackend(documents, { establishments: options.establishments ?? [SINTETICO_EST, OTHER_EST] });
  const provider = voidFakeProvider();
  const resolver = fakeResolver(provider, options.environment ?? 'simulacao');
  const service = new FiscalNumberVoidService({ backend, providers: resolver, clock, gaps: seriesGapsFromProvider });
  const composer = fakeComposer();
  const issuance = new FiscalIssuanceService({
    backend: documents, origins: fakeOrigins(), composer, calculations: calculations(), providers: fakeResolver(provider, 'simulacao'), quota: fakeQuota(), clock,
  });
  const audits: NumberVoidAuditEvent[] = [];
  const actor = (actorId = 'dono-1', ownOnly = false, scope = SCOPE): NumberVoidActorContext => ({
    ...scope, actorId, actorKind: 'pessoa', ownOnly, requestId: 'req-sintetico', audit: async (event) => { audits.push(event); },
  });
  const issuer: FiscalActorContext = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
  let seq = 0;
  /** Emite uma nota SINTETICA autorizada com o número e a série pedidos. */
  const issueNumber = async (number: number, type: FiscalDocumentType = 'nfe', series = '1', establishmentId = SINTETICO_EST) => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind, number, { series });
    const { document } = await issuance.issue(issuer, {
      origin: { kind: 'manual', id: `origem-e3-${++seq}` }, type, establishmentId, previewHash: composer.previewHash(), idempotencyKey: `chave-emissao-e3-${seq}-sintetico`,
    });
    return document;
  };
  const request = (overrides: Partial<NumberVoidInput> = {}) => ({
    establishmentId: SINTETICO_EST, type: 'nfe' as const, series: '1', from: 10, to: 12, ...overrides,
  });
  const voidIt = async (overrides: Partial<NumberVoidInput> = {}, who = actor()) => {
    const base = request(overrides);
    const preview = await service.preview(who, base);
    return service.voidRange(who, { ...base, justification: JUST, previewHash: preview.previewHash ?? '0'.repeat(64), idempotencyKey: newKey(), ...overrides });
  };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  return { backend, documents, provider, service, resolver, audits, actor, issuer, issueNumber, request, voidIt, advance, issuance };
}

async function failure(promise: Promise<unknown>): Promise<FiscalNumberVoidError | ProviderError | Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

const codeOf = (error: unknown) => (error as { code?: string }).code;

describe('F4-E3: faixa com nota viva e faixa sobreposta', () => {
  it('faixa com nota viva do DZ23 → 409 FISCAL_VOID_RANGE_HAS_DOCUMENT e nada é enviado', async () => {
    const env = setup();
    await env.issueNumber(11);
    const preview = await env.service.preview(env.actor(), env.request());
    expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_VOID_RANGE_HAS_DOCUMENT', liveNumbers: [11] });
    const error = await failure(env.voidIt());
    expect(codeOf(error)).toBe('FISCAL_VOID_RANGE_HAS_DOCUMENT');
    expect((error as FiscalNumberVoidError).statusCode).toBe(409);
    expect((error as FiscalNumberVoidError).details).toMatchObject({ numbers: [11] });
    expect(env.provider.voidCalls).toHaveLength(0);
    expect(env.backend.memory.voids()).toEqual([]);
  });

  it('número de nota cancelada ou em cancelamento também conta como vivo; rejeitada e outro modelo, série ou estabelecimento não', async () => {
    const env = setup();
    // O DZ23 só guarda o número das notas da família autorizada (autorizada, cancelamento pendente, cancelada).
    const cancelled = await env.issueNumber(20);
    env.documents.memory.put({ ...env.documents.memory.documents().find((row) => row.id === cancelled.id)!, status: 'cancelada' });
    const cancelling = await env.issueNumber(21);
    env.documents.memory.put({ ...env.documents.memory.documents().find((row) => row.id === cancelling.id)!, status: 'cancelamento_pendente' });
    for (const [from, to] of [[20, 20], [21, 21]] as const) {
      expect((await env.service.preview(env.actor(), env.request({ from, to }))).code, `${from}`).toBe('FISCAL_VOID_RANGE_HAS_DOCUMENT');
    }
    // Rejeitada: o número não foi consumido na autoridade (ONB-022); é o caso típico da lacuna.
    env.provider.issueScript = () => outcome('rejeitada', { number: '30', series: '1', providerStatus: 'rejeitado', rejection: { code: '999', message: 'Rejeição SINTETICO' } });
    await env.issuance.issue(env.issuer, {
      origin: { kind: 'manual', id: 'origem-e3-rejeitada' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: fakeComposer().previewHash(), idempotencyKey: 'chave-emissao-e3-rejeitada-1',
    });
    expect((await env.service.preview(env.actor(), env.request({ from: 30, to: 30 }))).allowed).toBe(true);
    // Outra série, outro estabelecimento e outro modelo não colidem.
    expect((await env.service.preview(env.actor(), env.request({ from: 20, to: 20, series: '2' }))).allowed).toBe(true);
    expect((await env.service.preview(env.actor(), env.request({ from: 20, to: 20, establishmentId: OTHER_EST }))).allowed).toBe(true);
    expect((await env.service.preview(env.actor(), env.request({ from: 20, to: 20, type: 'nfce' }))).allowed).toBe(true);
    // Série com zeros à esquerda é a mesma série.
    expect((await env.service.preview(env.actor(), env.request({ from: 20, to: 20, series: '001' }))).code).toBe('FISCAL_VOID_RANGE_HAS_DOCUMENT');
  });

  it('nota em outro ambiente (simulação) não bloqueia a inutilização em produção', async () => {
    const env = setup({ environment: 'producao' });
    await env.issueNumber(11); // emitida em simulação
    const preview = await env.service.preview(env.actor(), env.request());
    expect(preview).toMatchObject({ allowed: true, environment: 'producao', liveNumbers: [] });
  });

  it('faixa sobreposta a outra inutilização → 409 FISCAL_VOID_RANGE_OVERLAP; faixa vizinha e a recusada pela autoridade não bloqueiam', async () => {
    const env = setup();
    const first = await env.voidIt({ from: 10, to: 12 });
    expect(first.state).toBe('homologada');
    for (const [from, to] of [[12, 15], [5, 10], [9, 13], [11, 11]] as const) {
      const error = await failure(env.voidIt({ from, to }));
      expect(codeOf(error), `${from}-${to}`).toBe('FISCAL_VOID_RANGE_OVERLAP');
      expect((error as FiscalNumberVoidError).statusCode).toBe(409);
    }
    expect(env.provider.voidCalls).toHaveLength(1);
    // Vizinha (13–14) passa; outra série também.
    expect((await env.voidIt({ from: 13, to: 14 })).state).toBe('homologada');
    expect((await env.voidIt({ from: 10, to: 12, series: '2' })).state).toBe('homologada');
    // Recusada pela autoridade deixa a faixa livre.
    env.provider.voidScript = () => voidRejected();
    expect(codeOf(await failure(env.voidIt({ from: 40, to: 41 })))).toBe('FISCAL_VOID_REJECTED');
    env.provider.voidScript = () => undefined;
    // (Faixa diferente que cruza a recusada: o emissor é idempotente por faixa, então repetir 40–41 devolveria a recusa guardada.)
    expect((await env.voidIt({ from: 40, to: 42 })).state).toBe('homologada');
  });
});

describe('F4-E3: só homologada com a prova (protocolo)', () => {
  it('protocolo devolvido → homologada com o protocolo, a prova e a série/faixa; trilha fiscal.void.* sem justificativa nem chave', async () => {
    const env = setup();
    const result = await env.voidIt({ from: 10, to: 12 });
    expect(result).toMatchObject({
      state: 'homologada', protocol: voidProtocol(1), model: '55', type: 'nfe', series: '1', from: 10, to: 12, count: 3, origin: 'pedido_dono',
      environment: 'simulacao', providerId: 'open_notas_br', requestedBy: 'dono-1', registeredAt: '2026-12-10T16:30:00.000Z', rejection: null, justification: JUST,
    });
    expect(result).not.toHaveProperty('keyHash');
    expect(result).not.toHaveProperty('requestHash');
    expect(env.provider.voidCalls).toEqual([{ model: '55', series: '1', from: 10, to: 12, justification: JUST, environment: 'simulacao', requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/u) }]);
    expect(env.audits.map((event) => event.action)).toEqual(['fiscal.void.request', 'fiscal.void.result']);
    expect(env.audits.every((event) => event.resource === 'fiscal_number_void' && event.recordId === result.id)).toBe(true);
    const trail = JSON.stringify(env.audits);
    expect(trail).not.toContain(JUST);
    expect(trail).not.toContain('chave-inutilizacao-e3');
  });

  it('NFC-e usa o modelo 65', async () => {
    const env = setup();
    const result = await env.voidIt({ type: 'nfce', from: 5, to: 5 });
    expect(result).toMatchObject({ state: 'homologada', model: '65', type: 'nfce', count: 1 });
    expect(env.provider.voidCalls[0]).toMatchObject({ model: '65', from: 5, to: 5 });
  });

  it('resposta 2xx sem protocolo, com protocolo malformado ou cStat que não é 102 NÃO homologa; a mesma chave conclui', async () => {
    const env = setup();
    for (const [index, script] of [voidWithoutProtocol, voidWrongStatus, voidProcessing, () => voidRegistered(1, { protocol: '12345' })].entries()) {
      const from = 100 + index * 10;
      env.provider.voidScript = () => script();
      const base = env.request({ from, to: from + 1 });
      const preview = await env.service.preview(env.actor(), base);
      const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
      const first = await env.service.voidRange(env.actor(), input);
      expect(first.state, `${index}`).toBe('pendente');
      expect(first.protocol).toBeNull();
      expect(first.registeredAt).toBeNull();
      // A faixa continua ocupada (outro pedido não passa) e o histórico mostra pendente.
      expect(codeOf(await failure(env.voidIt({ from, to: from + 1 })))).toBe('FISCAL_VOID_RANGE_OVERLAP');
      // Repetir a MESMA chave volta a perguntar ao emissor, que agora responde com a prova.
      env.provider.voidScript = () => undefined;
      const second = await env.service.voidRange(env.actor(), input);
      expect(second).toMatchObject({ id: first.id, state: 'homologada' });
      expect(second.protocol).toMatch(/^\d{15}$/u);
    }
    expect(env.backend.memory.voids().every((row) => row.state === 'homologada')).toBe(true);
  });

  it('repetida com a mesma chave devolve o mesmo resultado e o emissor recebe 1 pedido', async () => {
    const env = setup();
    const base = env.request();
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    const first = await env.service.voidRange(env.actor(), input);
    const again = await env.service.voidRange(env.actor('admin-1'), input);
    expect(again).toEqual(first);
    // Mesmo com a prévia velha (a série mudou depois) a repetição devolve o resultado gravado.
    await env.voidIt({ from: 50, to: 51 });
    expect(await env.service.voidRange(env.actor(), input)).toEqual(first);
    expect(env.provider.voidCalls.filter((call) => call.from === 10)).toHaveLength(1);
    expect(env.backend.memory.voids().filter((row) => row.from === 10)).toHaveLength(1);
    expect(env.audits.filter((event) => event.action === 'fiscal.void.request' && event.recordId === first.id)).toHaveLength(1);
  });

  it('chamadas simultâneas com a mesma chave gravam uma inutilização só', async () => {
    const env = setup();
    const base = env.request();
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    const [a, b] = await Promise.all([env.service.voidRange(env.actor(), input), env.service.voidRange(env.actor(), input)]);
    expect(a.id).toBe(b.id);
    expect(a.state).toBe('homologada');
    expect(env.backend.memory.voids()).toHaveLength(1);
  });

  it('chave reusada com outro pedido → 409 FISCAL_VOID_IDEMPOTENCY_CONFLICT', async () => {
    const env = setup();
    const base = env.request();
    const preview = await env.service.preview(env.actor(), base);
    const key = newKey();
    await env.service.voidRange(env.actor(), { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: key });
    const other = env.request({ from: 60, to: 61 });
    const otherPreview = await env.service.preview(env.actor(), other);
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...other, justification: JUST, previewHash: otherPreview.previewHash!, idempotencyKey: key }))))
      .toBe('FISCAL_VOID_IDEMPOTENCY_CONFLICT');
    // Mesma chave e mesma faixa com OUTRA justificativa também é outro pedido.
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...base, justification: 'Outra justificativa SINTETICA qualquer', previewHash: preview.previewHash!, idempotencyKey: key }))))
      .toBe('FISCAL_VOID_IDEMPOTENCY_CONFLICT');
  });

  it('recusa da autoridade → rejeitada, 422 com o motivo; a mesma chave devolve a mesma recusa sem falar de novo; a faixa fica livre', async () => {
    const env = setup();
    env.provider.voidScript = () => voidRejected('256', 'Rejeição SINTETICO: Numeração já inutilizada');
    const base = env.request();
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    const error = await failure(env.service.voidRange(env.actor(), input));
    expect(codeOf(error)).toBe('FISCAL_VOID_REJECTED');
    expect((error as FiscalNumberVoidError).statusCode).toBe(422);
    expect(error.message).toContain('Numeração já inutilizada');
    expect(codeOf(await failure(env.service.voidRange(env.actor(), input)))).toBe('FISCAL_VOID_REJECTED');
    expect(env.provider.voidCalls).toHaveLength(1);
    expect(env.backend.memory.voids().map((row) => [row.state, row.rejection?.code, row.protocol])).toEqual([['rejeitada', '256', null]]);
  });

  it('rejeição 998 "Serviço Desativado" → 422 FISCAL_VOID_SERVICE_DISABLED citando a NT 2023.002; sem protocolo', async () => {
    const env = setup();
    env.provider.voidScript = () => voidRejected('998', 'Rejeição: Serviço Desativado');
    const error = await failure(env.voidIt());
    expect(codeOf(error)).toBe('FISCAL_VOID_SERVICE_DISABLED');
    expect((error as FiscalNumberVoidError).statusCode).toBe(422);
    expect(error.message).toContain('NT 2023.002');
    expect(env.backend.memory.voids()[0]).toMatchObject({ state: 'rejeitada', protocol: null });
  });

  it('o pedido não chegou ao emissor → nao_enviada, 503; a mesma chave tenta de novo e conclui', async () => {
    const env = setup();
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const base = env.request();
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    const error = await failure(env.service.voidRange(env.actor(), input));
    expect(codeOf(error)).toBe('FISCAL_VOID_NOT_SENT');
    expect((error as FiscalNumberVoidError).statusCode).toBe(503);
    expect(env.backend.memory.voids().map((row) => row.state)).toEqual(['nao_enviada']);
    // A faixa não fica presa: outro pedido da mesma faixa (outra chave) também passa.
    env.provider.voidScript = () => undefined;
    const retried = await env.service.voidRange(env.actor(), input);
    expect(retried.state).toBe('homologada');
    expect(env.backend.memory.voids()).toHaveLength(1);
  });

  it('tempo esgotado (pode ter chegado) fica pendente, nunca nao_enviada', async () => {
    const env = setup();
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const result = await env.voidIt();
    expect(result).toMatchObject({ state: 'pendente', protocol: null });
  });
});

describe('F4-E3: só onde o serviço existe (REQ-F4-118, PEND-42)', () => {
  it('CT-e, CT-e OS, CT-e simplificado, MDF-e e os demais modelos recusam com FISCAL_VOID_NOT_AVAILABLE citando a fonte; nada é enviado nem gravado', async () => {
    const env = setup();
    env.provider.capabilityOptions = { everywhere: true };
    const sources: Record<string, RegExp> = { cte: /MOC CT-e 4\.00/u, cteos: /MOC CT-e 4\.00/u, cte_simplificado: /MOC CT-e 4\.00/u, mdfe: /MOC MDF-e 3\.00b/u };
    for (const type of ['cte', 'cteos', 'cte_simplificado', 'mdfe', 'nfse', 'nfse_nacional', 'dce', 'nfcom', 'nfgas'] as const) {
      const preview = await env.service.preview(env.actor(), env.request({ type }));
      expect(preview, type).toMatchObject({ allowed: false, code: 'FISCAL_VOID_NOT_AVAILABLE', model: null, previewHash: null });
      expect(preview.availability.available, type).toBe(false);
      const error = await failure(env.service.voidRange(env.actor(), { ...env.request({ type }), justification: JUST, previewHash: '0'.repeat(64), idempotencyKey: newKey() }));
      expect(codeOf(error), type).toBe('FISCAL_VOID_NOT_AVAILABLE');
      expect((error as FiscalNumberVoidError).statusCode, type).toBe(409);
      if (sources[type]) {
        expect(error.message, type).toMatch(sources[type]!);
        expect(preview.availability.source, type).toMatch(sources[type]!);
      }
    }
    expect(env.provider.voidCalls).toHaveLength(0);
    expect(env.resolver.issueCalls).toBe(0);
    expect(env.backend.memory.voids()).toEqual([]);
  });

  it('o emissor diz que não há mais inutilização → a prévia mostra o motivo (NT 2023.002 v1.02) e nada é enviado', async () => {
    const env = setup();
    env.provider.capabilityOptions = { nfe: { available: false, until: null } };
    const preview = await env.service.preview(env.actor(), env.request());
    expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_VOID_NOT_AVAILABLE' });
    expect(preview.availability).toMatchObject({ available: false });
    expect(preview.reason).toMatch(/não está mais disponível/u);
    expect(preview.reason).toContain('NT 2023.002');
    expect(preview.notice).toMatch(/Acre, da Bahia e de São Paulo/u);
    const error = await failure(env.voidIt());
    expect(codeOf(error)).toBe('FISCAL_VOID_NOT_AVAILABLE');
    expect(error.message).toContain('NT 2023.002');
    expect(env.provider.voidCalls).toHaveLength(0);
    expect(env.backend.memory.voids()).toEqual([]);
    // A NFC-e é outro modelo: se o emissor ainda a faz, vale.
    expect((await env.voidIt({ type: 'nfce', from: 1, to: 1 })).state).toBe('homologada');
  });

  it('data final informada pelo emissor: no último dia ainda vale; no dia seguinte não (nunca chutada: sem data, vale o "disponível")', async () => {
    const env = setup();
    env.provider.capabilityOptions = { nfe: { available: true, until: '2026-12-10' } };
    expect((await env.service.availability(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe' }))).toMatchObject({ available: true, until: '2026-12-10' });
    expect((await env.voidIt({ from: 1, to: 1 })).state).toBe('homologada');
    env.advance(24 * 3_600_000);
    const availability = await env.service.availability(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe' });
    expect(availability).toMatchObject({ available: false, until: '2026-12-10' });
    expect(availability.reason).toMatch(/terminou em 2026-12-10/u);
    const calls = env.provider.voidCalls.length;
    expect(codeOf(await failure(env.voidIt({ from: 2, to: 2 })))).toBe('FISCAL_VOID_NOT_AVAILABLE');
    expect(env.provider.voidCalls).toHaveLength(calls);
    // Sem `until`: vale o "disponível" que o emissor informa, em qualquer data.
    env.provider.capabilityOptions = { nfe: { available: true, until: null } };
    expect((await env.service.availability(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe' })).available).toBe(true);
  });

  it('a data do cronograma usa o dia de São Paulo (23h de 10/12 em Brasília ainda é 10/12)', async () => {
    const env = setup();
    env.provider.capabilityOptions = { nfe: { available: true, until: '2026-12-10' } };
    env.advance(7 * 3_600_000 + 59 * 60_000); // 22h59 UTC = 19h59 em São Paulo
    expect((await env.service.availability(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe' })).available).toBe(true);
    env.advance(3 * 3_600_000); // 01h59 UTC de 11/12 = 22h59 em São Paulo ainda 10/12
    expect((await env.service.availability(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe' })).available).toBe(true);
    env.advance(2 * 3_600_000); // 03h59 UTC de 11/12 = 00h59 de 11/12 em São Paulo
    expect((await env.service.availability(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe' })).available).toBe(false);
  });

  it('a prévia traz o aviso da NT, as consequências, a conexão e o previewHash', async () => {
    const env = setup();
    const preview = await env.service.preview(env.actor(), env.request());
    expect(preview).toMatchObject({
      allowed: true, model: '55', series: '1', from: 10, to: 12, count: 3, environment: 'simulacao', providerId: 'open_notas_br', liveNumbers: [], overlaps: [],
      availability: { available: true, until: null, reason: null },
    });
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.noticeSource).toContain('NT 2023.002 v1.02');
    expect(preview.consequences.join(' ')).toMatch(/não se desfaz/u);
    expect(env.provider.voidCalls).toHaveLength(0);
  });

  it('a prévia avisa de notas sem número definido (em envio ou em dúvida) no estabelecimento, sem bloquear', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('situacao_incerta', { providerStatus: 'timeout' });
    await env.issuance.issue(env.issuer, {
      origin: { kind: 'manual', id: 'origem-e3-incerta' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: fakeComposer().previewHash(), idempotencyKey: 'chave-emissao-e3-incerta-1',
    });
    const preview = await env.service.preview(env.actor(), env.request());
    expect(preview).toMatchObject({ allowed: true, unresolvedDocuments: 1 });
  });
});

describe('F4-E3: entradas, prévia e lacunas', () => {
  it('justificativa fora de 15–255 ou com caractere de controle → 400 FISCAL_VOID_JUSTIFICATION_INVALID', async () => {
    const env = setup();
    for (const justification of ['curta demais', 'x'.repeat(256), 'Justificativa SINTETICA\ncom quebra de linha', '   ', 12 as unknown as string]) {
      expect(codeOf(await failure(env.voidIt({ justification }))), String(justification)).toBe('FISCAL_VOID_JUSTIFICATION_INVALID');
    }
    expect((await env.voidIt({ justification: 'x'.repeat(255), from: 70, to: 70 })).state).toBe('homologada');
    expect((await env.voidIt({ justification: 'x'.repeat(15), from: 71, to: 71 })).justification).toBe('x'.repeat(15));
    expect(env.provider.voidCalls).toHaveLength(2);
  });

  it('série e faixa inválidas → 400 FISCAL_VOID_RANGE_INVALID', async () => {
    const env = setup();
    const invalid: Array<Partial<NumberVoidInput>> = [
      { from: 12, to: 10 }, { from: 0, to: 5 }, { from: -1, to: 5 }, { from: 1.5, to: 5 }, { from: 1, to: 1_000_000_000 }, { series: '1000' }, { series: '' }, { series: 'A1' },
    ];
    for (const overrides of invalid) {
      expect(codeOf(await failure(env.service.preview(env.actor(), env.request(overrides)))), JSON.stringify(overrides)).toBe('FISCAL_VOID_RANGE_INVALID');
    }
    expect((await env.service.preview(env.actor(), env.request({ from: 999_999_999, to: 999_999_999, series: '0' }))).allowed).toBe(true);
    expect(env.provider.voidCalls).toHaveLength(0);
  });

  it('chave de envio fora de 16–128 → 400; prévia ausente ou malformada → 409 FISCAL_VOID_PREVIEW_STALE', async () => {
    const env = setup();
    const preview = await env.service.preview(env.actor(), env.request());
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...env.request(), justification: JUST, previewHash: preview.previewHash!, idempotencyKey: 'curta' }))))
      .toBe('FISCAL_VOID_KEY_INVALID');
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...env.request(), justification: JUST, previewHash: preview.previewHash!, idempotencyKey: 'x'.repeat(129) }))))
      .toBe('FISCAL_VOID_KEY_INVALID');
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...env.request(), justification: JUST, previewHash: 'nao-e-hash', idempotencyKey: newKey() }))))
      .toBe('FISCAL_VOID_PREVIEW_STALE');
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...env.request(), justification: JUST, previewHash: 'f'.repeat(64), idempotencyKey: newKey() }))))
      .toBe('FISCAL_VOID_PREVIEW_STALE');
    expect(env.provider.voidCalls).toHaveLength(0);
  });

  it('prévia velha: outra inutilização da série depois da prévia, ou o serviço mudou de disponibilidade → 409 FISCAL_VOID_PREVIEW_STALE', async () => {
    const env = setup();
    const base = env.request({ from: 100, to: 110 });
    const preview = await env.service.preview(env.actor(), base);
    await env.voidIt({ from: 200, to: 201 }); // outra inutilização da mesma série depois da prévia
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() }))))
      .toBe('FISCAL_VOID_PREVIEW_STALE');
    const fresh = await env.service.preview(env.actor(), base);
    env.provider.capabilityOptions = { nfe: { available: true, until: '2027-01-31' } };
    expect(codeOf(await failure(env.service.voidRange(env.actor(), { ...base, justification: JUST, previewHash: fresh.previewHash!, idempotencyKey: newKey() }))))
      .toBe('FISCAL_VOID_PREVIEW_STALE');
    const again = await env.service.preview(env.actor(), base);
    expect((await env.service.voidRange(env.actor(), { ...base, justification: JUST, previewHash: again.previewHash!, idempotencyKey: newKey() })).state).toBe('homologada');
  });

  it('estabelecimento de outra empresa ou inexistente → 404 FISCAL_VOID_ESTABLISHMENT_NOT_FOUND', async () => {
    const env = setup();
    for (const establishmentId of ['33333333-3333-4333-8333-333333333333', 'nao-e-uuid']) {
      expect(codeOf(await failure(env.service.preview(env.actor(), env.request({ establishmentId }))))).toBe('FISCAL_VOID_ESTABLISHMENT_NOT_FOUND');
      expect(codeOf(await failure(env.voidIt({ establishmentId })))).toBe('FISCAL_VOID_ESTABLISHMENT_NOT_FOUND');
    }
    expect(env.provider.voidCalls).toHaveLength(0);
  });

  it('emissor não conectado → erro do roteador, nada gravado', async () => {
    const env = setup();
    const service = new FiscalNumberVoidService({
      backend: env.backend, providers: fakeResolver(env.provider, 'simulacao', { notConnected: true }), clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
    });
    const error = await failure(service.preview(env.actor(), env.request()));
    expect(codeOf(error)).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(env.backend.memory.voids()).toEqual([]);
  });

  it('perfil "só os seus" → 403 FISCAL_VOID_OWN_ONLY (a inutilização é da empresa)', async () => {
    const env = setup();
    const own = env.actor('vendedor-1', true);
    expect(codeOf(await failure(env.service.preview(own, env.request())))).toBe('FISCAL_VOID_OWN_ONLY');
    expect(codeOf(await failure(env.voidIt({}, own)))).toBe('FISCAL_VOID_OWN_ONLY');
    expect(codeOf(await failure(env.service.list(own)))).toBe('FISCAL_VOID_OWN_ONLY');
  });

  it('faixa longa: todo número com nota viva sai das lacunas, e as faixas são conferidas numa leitura só', async () => {
    const env = setup();
    env.provider.gapNumbers = [2, ...Array.from({ length: 31 }, (_, i) => 100 + i)];
    for (let number = 100; number < 130; number += 1) await env.issueNumber(number);
    expect((await env.service.gaps(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe', series: '1' })).ranges)
      .toEqual([{ from: 2, to: 2, count: 1 }, { from: 130, to: 130, count: 1 }]);
  });

  it('lacunas do emissor: ficam só as que o DZ23 ainda não inutilizou nem emitiu; origem lacuna_emissor só aceita faixa dentro de lacuna', async () => {
    const env = setup();
    env.provider.gapNumbers = [3, 4, 5, 9, 10, 11, 12];
    await env.issueNumber(11); // o DZ23 tem nota com o 11 (o emissor está atrasado)
    await env.voidIt({ from: 4, to: 4 }); // já inutilizado
    const gaps = await env.service.gaps(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe', series: '1' });
    expect(gaps.ranges).toEqual([{ from: 3, to: 3, count: 1 }, { from: 5, to: 5, count: 1 }, { from: 9, to: 10, count: 2 }, { from: 12, to: 12, count: 1 }]);
    expect(gaps.availability.available).toBe(true);
    expect((await env.voidIt({ from: 9, to: 10, origin: 'lacuna_emissor' })).origin).toBe('lacuna_emissor');
    expect(codeOf(await failure(env.voidIt({ from: 6, to: 7, origin: 'lacuna_emissor' })))).toBe('FISCAL_VOID_RANGE_NOT_GAP');
    expect(codeOf(await failure(env.voidIt({ from: 5, to: 6, origin: 'lacuna_emissor' })))).toBe('FISCAL_VOID_RANGE_NOT_GAP');
    // O mesmo pedido, como pedido explícito da pessoa, vale (a numeração fora de lacuna é decisão dela).
    expect((await env.voidIt({ from: 6, to: 7 })).origin).toBe('pedido_dono');
  });

  it('emissor sem lacunas (cliente sem o método) → 409 FISCAL_VOID_GAPS_UNAVAILABLE; o pedido explícito continua valendo', async () => {
    const env = setup();
    env.provider.gapNumbers = null;
    expect(codeOf(await failure(env.service.gaps(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe', series: '1' })))).toBe('FISCAL_VOID_GAPS_UNAVAILABLE');
    expect(codeOf(await failure(env.voidIt({ origin: 'lacuna_emissor' })))).toBe('FISCAL_VOID_GAPS_UNAVAILABLE');
    expect((await env.voidIt()).state).toBe('homologada');
  });

  it('sem inutilização no emissor, as lacunas vêm vazias com o motivo', async () => {
    const env = setup();
    env.provider.gapNumbers = [3];
    env.provider.capabilityOptions = { nfe: { available: false, until: null } };
    const gaps = await env.service.gaps(env.actor(), { establishmentId: SINTETICO_EST, type: 'nfe', series: '1' });
    expect(gaps.ranges).toEqual([]);
    expect(gaps.availability.available).toBe(false);
    expect(env.provider.seriesCalls).toEqual([]);
  });

  it('histórico: só a empresa da sessão enxerga; filtros por estabelecimento, modelo e série', async () => {
    const env = setup();
    await env.voidIt({ from: 1, to: 1 });
    env.advance(1000);
    await env.voidIt({ from: 2, to: 2, type: 'nfce' });
    env.advance(1000);
    await env.voidIt({ from: 3, to: 3, series: '2' });
    const all = await env.service.list(env.actor());
    expect(all.total).toBe(3);
    // Do mais novo para o mais antigo.
    expect(all.items.map((item) => [item.type, item.series, item.from])).toEqual([['nfe', '2', 3], ['nfce', '1', 2], ['nfe', '1', 1]]);
    expect((await env.service.list(env.actor(), { type: 'nfce' })).items.map((item) => item.from)).toEqual([2]);
    expect((await env.service.list(env.actor(), { series: '2' })).items.map((item) => item.from)).toEqual([3]);
    expect((await env.service.list(env.actor(), { establishmentId: OTHER_EST })).total).toBe(0);
    const other = env.actor('dono-b', false, { tenantId: 'tenant-sintetico', companyId: 'company-outra' });
    expect((await env.service.list(other)).total).toBe(0);
    // Faixa igual na outra empresa não colide com a da primeira.
    expect((await env.service.preview(other, env.request({ from: 1, to: 1 }))).allowed).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * FIX-DS-B: B-02 (reconsulta antes de reenviar), B-09 (reabertura concorrente), B-12 (dublê) e a rotina de reconsulta
 * ---------------------------------------------------------------------------------------------- */

type VoidKeyed = { model: '55' | '65'; series: string; from: number; to: number };
const keyOf = (req: VoidKeyed) => `${req.model}|${req.series}|${req.from}|${req.to}`;

/** Emissor no papel da Focus: tem a consulta das inutilizações e responde 563 (mesma faixa) ao reenvio. */
function withConsult(env: ReturnType<typeof setup>) {
  const atAuthority = new Map<string, ReturnType<typeof voidRegistered>>();
  const consults: VoidKeyed[] = [];
  Object.assign(env.provider, {
    consultVoidNumbers: async (_ctx: unknown, req: VoidKeyed) => {
      consults.push(req);
      return atAuthority.get(keyOf(req)) ?? null;
    },
  });
  return { atAuthority, consults };
}

describe('FIX-DS-B (B-02): pendente nunca reenvia às cegas', () => {
  it('mesma chave com pedido pendente: o DZ23 CONSULTA o emissor antes; achou a prova → homologada, sem reenviar (o reenvio daria 563)', async () => {
    const env = setup();
    const { atAuthority, consults } = withConsult(env);
    // 1ª chamada: a resposta se perde (pode ter chegado) → pendente.
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const base = env.request({ from: 300, to: 302 });
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    expect((await env.service.voidRange(env.actor(), input)).state).toBe('pendente');
    // A autoridade tinha registrado; um reenvio agora seria recusado como "mesma faixa" (563).
    atAuthority.set(keyOf({ model: '55', series: '1', from: 300, to: 302 }), voidRegistered(9));
    env.provider.voidScript = () => voidRejected('563', 'Rejeição: Já existe pedido de Inutilização com a mesma faixa de inutilização');
    const again = await env.service.voidRange(env.actor(), input);
    expect(again).toMatchObject({ state: 'homologada', protocol: voidProtocol(9) });
    expect(consults).toHaveLength(1);
    expect(env.provider.voidCalls).toHaveLength(1);
    // Repetir o pedido não grava um novo `fiscal.void.request`.
    expect(env.audits.filter((event) => event.action === 'fiscal.void.request')).toHaveLength(1);
  });

  it('mesma chave com pendente e a consulta diz que a autoridade NÃO tem a inutilização → reenvia (o mesmo pedido confirmado) e conclui', async () => {
    const env = setup();
    const { consults } = withConsult(env);
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const base = env.request({ from: 310, to: 310 });
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    expect((await env.service.voidRange(env.actor(), input)).state).toBe('pendente');
    env.provider.voidScript = () => undefined;
    expect((await env.service.voidRange(env.actor(), input)).state).toBe('homologada');
    expect(consults).toHaveLength(1);
    expect(env.provider.voidCalls).toHaveLength(2);
  });

  it('consulta que falha deixa a inutilização pendente (nada de reenviar na dúvida)', async () => {
    const env = setup();
    withConsult(env);
    Object.assign(env.provider, { consultVoidNumbers: async () => { throw new ProviderError('FISCAL_PROVIDER_TIMEOUT'); } });
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const base = env.request({ from: 320, to: 320 });
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    await env.service.voidRange(env.actor(), input);
    expect((await env.service.voidRange(env.actor(), input)).state).toBe('pendente');
    expect(env.provider.voidCalls).toHaveLength(1);
  });
});

describe('FIX-DS-B (B-09): reabertura de "não enviada" que perde a corrida', () => {
  it('reopen nulo porque OUTRA chamada com a mesma chave reabriu → relê e segue (não é sobreposição)', async () => {
    const env = setup();
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const base = env.request({ from: 400, to: 401 });
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    expect(codeOf(await failure(env.service.voidRange(env.actor(), input)))).toBe('FISCAL_VOID_NOT_SENT');
    // A outra chamada reabre primeiro (a linha volta a pendente) e esta recebe null do repositório.
    const repository = env.backend.voids;
    const original = repository.reopen.bind(repository);
    repository.reopen = async (tx, scope, id) => {
      await original(tx, scope, id);
      return null;
    };
    env.provider.voidScript = () => undefined;
    const result = await env.service.voidRange(env.actor(), input);
    expect(result).toMatchObject({ state: 'homologada', from: 400, to: 401 });
    expect(env.backend.memory.voids()).toHaveLength(1);
  });

  it('reopen nulo porque a linha já foi homologada por outra chamada → devolve a homologada; faixa realmente tomada → 409 sobreposição', async () => {
    const env = setup();
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const base = env.request({ from: 410, to: 410 });
    const preview = await env.service.preview(env.actor(), base);
    const input = { ...base, justification: JUST, previewHash: preview.previewHash!, idempotencyKey: newKey() };
    await failure(env.service.voidRange(env.actor(), input));
    const row = env.backend.memory.voids()[0]!;
    const repository = env.backend.voids;
    const original = repository.reopen.bind(repository);
    // A outra chamada reabriu e já concluiu (homologada) entre a leitura desta e a reabertura.
    repository.reopen = async (tx, scope, id) => {
      await original(tx, scope, id);
      await repository.conclude(tx, scope, id, { state: 'homologada', protocol: voidProtocol(7), registeredAt: '2026-12-10T16:00:00.000Z', proof: { cStat: '102' }, concludedAt: '2026-12-10T16:00:00.000Z' });
      return null;
    };
    const done = await env.service.voidRange(env.actor(), input);
    expect(done).toMatchObject({ id: row.id, state: 'homologada', protocol: voidProtocol(7) });
    expect(env.provider.voidCalls).toHaveLength(1);
  });
});

describe('FIX-DS-B (B-12): dublê do repositório sem lista de estabelecimentos', () => {
  it('sem a lista configurada, nenhum estabelecimento existe (antes aceitava qualquer um)', async () => {
    const documents = inMemoryFiscalIssuanceBackend();
    const backend = inMemoryNumberVoidBackend(documents);
    expect(await backend.voids.establishmentExists(undefined, SCOPE, SINTETICO_EST)).toBe(false);
    const service = new FiscalNumberVoidService({ backend, providers: fakeResolver(voidFakeProvider()), clock: { now: () => new Date('2026-12-10T15:00:00.000Z') } });
    const actor: NumberVoidActorContext = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    expect(codeOf(await failure(service.preview(actor, { establishmentId: SINTETICO_EST, type: 'nfe', series: '1', from: 1, to: 1 })))).toBe('FISCAL_VOID_ESTABLISHMENT_NOT_FOUND');
  });
});

describe('FIX-DS-B: rotina de reconsulta das inutilizações pendentes (reconcilePending)', () => {
  const systemAudits: Array<{ scope: unknown; event: NumberVoidAuditEvent }> = [];
  const audit = async (scope: unknown, event: NumberVoidAuditEvent) => { systemAudits.push({ scope, event }); };

  it('pendente há mais de 2 min: consulta; com a prova → homologada pela rotina (trilha fiscal.void.result); recente fica para a próxima rodada', async () => {
    const env = setup();
    const { atAuthority } = withConsult(env);
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const old = await env.voidIt({ from: 500, to: 500 });
    env.advance(3 * 60_000);
    const recent = await env.voidIt({ from: 510, to: 510 });
    atAuthority.set(keyOf({ model: '55', series: '1', from: 500, to: 500 }), voidRegistered(11));
    atAuthority.set(keyOf({ model: '55', series: '1', from: 510, to: 510 }), voidRegistered(12));
    systemAudits.length = 0;
    const report = await env.service.reconcilePending(SCOPE, { audit });
    expect(report).toMatchObject({ processed: 1, concluded: 1, failed: 0, skipped: 0 });
    const rows = new Map(env.backend.memory.voids().map((row) => [row.id, row]));
    expect(rows.get(old.id)).toMatchObject({ state: 'homologada', protocol: voidProtocol(11) });
    expect(rows.get(recent.id)?.state).toBe('pendente');
    expect(systemAudits.map((item) => item.event.action)).toEqual(['fiscal.void.result']);
    expect(systemAudits[0]!.scope).toEqual(SCOPE);
    expect(env.provider.voidCalls).toHaveLength(2);
  });

  it('a autoridade não tem a inutilização → a rotina reenvia o MESMO pedido; sem consulta no emissor (idempotente pela faixa) também', async () => {
    const env = setup();
    withConsult(env);
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const pending = await env.voidIt({ from: 520, to: 521 });
    env.advance(5 * 60_000);
    env.provider.voidScript = () => undefined;
    const report = await env.service.reconcilePending(SCOPE, { audit });
    expect(report).toMatchObject({ processed: 1, concluded: 1 });
    expect(env.backend.memory.voids().find((row) => row.id === pending.id)?.state).toBe('homologada');
    expect(env.provider.voidCalls.at(-1)).toMatchObject({ from: 520, to: 521, justification: JUST });
  });

  it('a conexão do estabelecimento mudou de emissor ou de ambiente → não mexe (fica pendente para a pessoa ver)', async () => {
    const env = setup();
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const pending = await env.voidIt({ from: 530, to: 530 });
    env.advance(5 * 60_000);
    const other = new FiscalNumberVoidService({ backend: env.backend, providers: fakeResolver(env.provider, 'producao'), clock: { now: () => new Date('2026-12-10T16:00:00.000Z') } });
    const report = await other.reconcilePending(SCOPE, { audit });
    expect(report).toMatchObject({ processed: 0, skipped: 1 });
    expect(env.backend.memory.voids().find((row) => row.id === pending.id)?.state).toBe('pendente');
    expect(env.provider.voidCalls).toHaveLength(1);
  });

  it('recusa conclusiva na rotina → rejeitada (a faixa volta a ficar livre); erro de rede conta como falha e segue com as outras', async () => {
    const env = setup();
    env.provider.voidScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const a = await env.voidIt({ from: 540, to: 540 });
    const b = await env.voidIt({ from: 550, to: 550 });
    env.advance(5 * 60_000);
    env.provider.voidScript = (call) => (call.from === 540 ? voidRejected('241', 'Rejeição: Um número da faixa já foi utilizado') : new ProviderError('FISCAL_PROVIDER_TIMEOUT'));
    const report = await env.service.reconcilePending(SCOPE, { audit });
    expect(report).toMatchObject({ processed: 2, concluded: 1, failed: 0 });
    const rows = new Map(env.backend.memory.voids().map((row) => [row.id, row]));
    expect(rows.get(a.id)).toMatchObject({ state: 'rejeitada', rejection: { code: '241' } });
    expect(rows.get(b.id)?.state).toBe('pendente');
  });
});

describe('FIX-DS-B: rotinas inutilizacao-pendente e carta-correcao-pendente (worker fiscal)', () => {
  const ctx = { scope: SCOPE, now: new Date('2026-12-10T16:00:00.000Z') } as unknown as FinanceJobContext;

  it('nome e frequência estáveis; repassam o relatório da reconsulta; sem runtime (roteador desligado) não roda', async () => {
    const calls: unknown[] = [];
    const voids = createNumberVoidRecheckJob(async () => ({
      service: { reconcilePending: async (scope) => { calls.push(scope); return { processed: 3, concluded: 2, failed: 1, skipped: 0 }; } },
      audit: async () => undefined,
    }));
    expect([voids.name, voids.everyMs]).toEqual(['inutilizacao-pendente', 10 * 60_000]);
    expect(await voids.run(ctx)).toEqual({ processed: 3, failed: 1 });
    const letters = createCorrectionLetterRecheckJob(async () => ({
      service: { reconcilePending: async (scope) => { calls.push(scope); return { processed: 1, concluded: 1, failed: 0 }; } },
      audit: async () => undefined,
    }));
    expect([letters.name, letters.everyMs]).toEqual(['carta-correcao-pendente', 10 * 60_000]);
    expect(await letters.run(ctx)).toEqual({ processed: 1, failed: 0 });
    expect(calls).toEqual([SCOPE, SCOPE]);
    expect(await createNumberVoidRecheckJob(async () => null).run(ctx)).toEqual({ processed: 0, failed: 0 });
    expect(await createCorrectionLetterRecheckJob(async () => null).run(ctx)).toEqual({ processed: 0, failed: 0 });
  });
});
