import { createServer } from 'node:http';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { canTransition } from '../api/src/fiscal/issuance/state-machine.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { eventoPublico } from './helpers/open-notas-contrato.js';
import { SINTETICO_CANCEL_AT, cancelRegistered, cancelledConsult, eventProtocol } from './helpers/fiscal-cancellation-fakes.js';
import { FakeFiscalProvider, SINTETICO_CNPJ, SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { ProviderContext, ProviderEventOutcome } from '../api/src/fiscal/providers/index.js';

/*
 * F4-FIX-O16 (I-3 da revisão independente): de "cancelamento pendente" a nota só volta a "autorizada" com resposta EXPLÍCITA do
 * EVENTO de cancelamento (recusado). A consulta do DOCUMENTO dizendo "autorizada" não basta (a Focus não tem "cancelamento
 * pendente" no documento; a SEFAZ pode registrar o evento depois): a nota fica pendente e a reconsulta continua. Ao voltar por
 * recusa explícita, o pedido é limpo: um novo cancelamento (até com a mesma chave) vai de fato ao emissor. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico-o16c' };
const JUST = 'Pedido SINTETICO cancelado a pedido do cliente';

type EventReader = { cancellationEvent?: (ctx: ProviderContext, req: { type: string; reference: string }) => Promise<ProviderEventOutcome | null> };

function setup() {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider() as FakeFiscalProvider & EventReader;
  const resolver = fakeResolver(provider);
  const composer = fakeComposer();
  const logs: Array<{ context: Record<string, unknown>; message: string }> = [];
  const issuance = new FiscalIssuanceService({
    backend, origins: fakeOrigins(), composer, calculations: calculations(), providers: resolver, quota: fakeQuota(), clock,
    logger: { error: (context, message) => { logs.push({ context, message }); } },
  });
  const cancellation = new FiscalCancellationService({ backend, providers: resolver, clock });
  const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, requestId: 'req-sintetico', audit: async () => undefined });
  const system = { audit: async () => undefined };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const issueAuthorized = async () => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind);
    return (await issuance.issue(actor(), {
      origin: { kind: 'manual', id: 'origem-o16-cancel' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: 'chave-emissao-o16-cancel-sintetico',
    })).document;
  };
  const cancel = async (documentId: string, idempotencyKey: string, justification = JUST) => {
    const preview = await cancellation.preview(actor(), documentId);
    return cancellation.cancel(actor(), documentId, { justification, previewHash: preview.previewHash, idempotencyKey });
  };
  const get = (id: string) => issuance.get(actor(), id);
  /** Roda a reconsulta até ela consultar de novo (passa o tempo até a próxima). */
  const recheck = async (id: string) => {
    const current = await get(id);
    if (current.recheck.nextCheckAt) now = new Date(Date.parse(current.recheck.nextCheckAt) + 1_000);
    await issuance.recheckDue(SCOPE, system);
    return get(id);
  };
  return { provider, issuance, cancellation, actor, advance, issueAuthorized, cancel, get, recheck, logs };
}

describe('FIX-O16 (I-3): máquina de estados', () => {
  it('cancelamento_pendente → autorizada só pelo resultado do evento de cancelamento, nunca pela consulta do documento', () => {
    expect(canTransition('cancelamento_pendente', 'autorizada', 'consulta')).toBe(false);
    expect(canTransition('cancelamento_pendente', 'autorizada', 'resultado_cancelamento')).toBe(true);
    // A tabela de transições NÃO confere prova: `cancelada` só é gravada com a prova do evento, conferida no `applyResult`
    // (`cancellationProofFromOutcome`; sem ela a nota fica em `cancelamento_pendente`).
    expect(canTransition('cancelamento_pendente', 'cancelada', 'consulta')).toBe(true);
  });
});

describe('FIX-O16 (I-3): reconsulta de nota em cancelamento pendente', () => {
  it('pedido em tempo esgotado + consulta do documento "autorizada" → continua pendente e a reconsulta segue', async () => {
    const env = setup();
    const document = await env.issueAuthorized();
    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    expect((await env.cancel(document.id, 'chave-cancelamento-o16-a-sintetico')).status).toBe('cancelamento_pendente');
    env.provider.consultScript = (_reference, kind) => authorizedOutcome(kind);
    const after = await env.recheck(document.id);
    expect(after.status).toBe('cancelamento_pendente');
    expect(after.recheck.nextCheckAt).not.toBeNull();
    // Mais tarde a SEFAZ registra o evento: a reconsulta ainda está viva e conclui "cancelada" (com a prova do EVENTO).
    // FIX-O18 (R2): a consulta traz `prova_evento` (contrato v2, ONB-031) — antes a fixture punha a prova em `raw.prova` e a
    // asserção aceitava pendente OU cancelada.
    env.provider.consultScript = (_reference, kind) => cancelledConsult(kind);
    const later = await env.recheck(document.id);
    expect(later.status).toBe('cancelada');
    expect(later.cancelledAt).toBe(SINTETICO_CANCEL_AT);
    expect(later.timeline.at(-1)).toMatchObject({ kind: 'cancelamento', result: 'sucesso', protocol: eventProtocol('nfe') });
  });

  it('consulta diz "cancelada" SEM a prova do evento → continua cancelamento_pendente (nunca cancelada sem protocolo)', async () => {
    const env = setup();
    const document = await env.issueAuthorized();
    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    await env.cancel(document.id, 'chave-cancelamento-o18-r2-sintetico');
    env.provider.consultScript = (_reference, kind) => ({ ...cancelledConsult(kind, 1, { withEventProof: false }), status: 'cancelada' });
    const after = await env.recheck(document.id);
    expect(after.status).toBe('cancelamento_pendente');
    expect(after.cancelledAt).toBeNull();
    expect(after.recheck.nextCheckAt).not.toBeNull();
  });

  it('recusa EXPLÍCITA do evento (lida na reconsulta) → volta a autorizada e limpa o pedido: cancelar de novo, mesma chave, vai ao emissor', async () => {
    const env = setup();
    const document = await env.issueAuthorized();
    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    await env.cancel(document.id, 'chave-cancelamento-o16-b-sintetico');
    env.provider.consultScript = (_reference, kind) => authorizedOutcome(kind);
    env.provider.cancellationEvent = vi.fn(async () => ({
      status: 'rejeitado' as const, rejection: { code: '501', message: 'Rejeição SINTETICA: prazo de cancelamento superado.' }, raw: {},
    }));
    const after = await env.recheck(document.id);
    expect(after.status).toBe('autorizada');
    expect(after.recheck.nextCheckAt).toBeNull();
    expect(after.timeline.some((event) => event.kind === 'cancelamento' && event.result === 'rejeitado')).toBe(true);

    const sentBefore = env.provider.cancelled.length;
    env.provider.cancelScript = (_reference, type) => cancelRegistered(type);
    const again = await env.cancel(document.id, 'chave-cancelamento-o16-b-sintetico');
    expect(env.provider.cancelled.length).toBe(sentBefore + 1);
    expect(again.status).toBe('cancelada');
  });

  it('o leitor do evento sem informação (null) ou com erro mantém a nota pendente', async () => {
    const env = setup();
    const document = await env.issueAuthorized();
    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    await env.cancel(document.id, 'chave-cancelamento-o16-c-sintetico');
    env.provider.consultScript = (_reference, kind) => authorizedOutcome(kind);
    env.provider.cancellationEvent = vi.fn(async () => null);
    expect((await env.recheck(document.id)).status).toBe('cancelamento_pendente');
    env.provider.cancellationEvent = vi.fn(async () => { throw new ProviderError('FISCAL_PROVIDER_TIMEOUT', { message: 'detalhe interno SINTETICO do emissor' }); });
    expect((await env.recheck(document.id)).status).toBe('cancelamento_pendente');
    // FIX-O18 (R4): a falha da leitura do evento vira aviso no log, só com o código (antes era engolida em silêncio).
    expect(env.logs.filter((entry) => entry.context.event === 'fiscal.recheck.cancellation_event_unavailable').map((entry) => entry.context))
      .toEqual([{ event: 'fiscal.recheck.cancellation_event_unavailable', documentId: document.id, code: 'FISCAL_PROVIDER_TIMEOUT' }]);
    expect(JSON.stringify(env.logs)).not.toContain('detalhe interno');
  });
});

describe('FIX-O16 (I-3): open_notas_br v2 lê o evento de cancelamento em GET …/eventos', () => {
  let server: Server;
  let url = '';
  let eventos: Array<Record<string, unknown>> = [];
  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.method === 'GET' && /\/v2\/nfe\/documentos\/[^/]+\/eventos$/u.test(request.url ?? '')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        // FIX-O22 (P5): cada item declara a sua `idempotencia` (a chave do pedido a que pertence); o servidor devolve como veio.
        // R27-B0: no contrato publicado a lista é um arranjo puro e o documento é lido na rota dele.
        response.end(JSON.stringify(eventos.map(eventoPublico)));
        return;
      }
      const documento = eventos.map((item) => item.documento).find((item) => item !== undefined);
      if (request.method === 'GET' && /\/v2\/nfe\/documentos\/[^/]+$/u.test(request.url ?? '') && documento) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(documento));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>((done) => server.close(() => done())); });

  const CURRENT = 'canc-pedido-atual-sintetico-o21';
  const ctx = (): ProviderContext => ({
    tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-o16', emitterCnpj: SINTETICO_CNPJ, environment: 'simulacao',
    credential: { apiKey: 'onb-SINTETICO-o16-eventos-0001', baseUrl: url },
  });
  const read = (eventKey: string | null = CURRENT) => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: url })
    .cancellationEvent(ctx(), { type: 'nfe', reference: 'O16EVENTOSSINT'.padEnd(32, 'X'), ...(eventKey === null ? {} : { eventKey }) });

  it('FIX-O21 (V1): recusa de OUTRO pedido (chave diferente), recusa sem a chave na lista, ou leitura sem a chave do pedido → nada a dizer (pendente)', async () => {
    const refusal = { tipo: 'cancelamento', estado: 'rejeitado', nSeqEvento: 1, rejeicao: { cStat: '501', xMotivo: 'Recusa SINTETICA de um pedido antigo' } };
    eventos = [{ ...refusal, idempotencia: 'canc-pedido-antigo-sintetico-o21' }];
    expect(await read()).toBeNull();
    eventos = [refusal];
    expect(await read()).toBeNull();
    eventos = [{ ...refusal, idempotencia: CURRENT }];
    expect(await read(null)).toBeNull();
    // A recusa DO PEDIDO ATUAL vale, mesmo com a de um pedido antigo de número maior.
    eventos = [{ ...refusal, nSeqEvento: 3, idempotencia: 'canc-pedido-antigo-sintetico-o21' }, { ...refusal, nSeqEvento: 2, idempotencia: CURRENT, rejeicao: { cStat: '573', xMotivo: 'Recusa SINTETICA do pedido atual' } }];
    expect(await read()).toMatchObject({ status: 'rejeitado', rejection: { code: '573' } });
    // Registrado com prova vence, de qualquer pedido (regra mantida).
    eventos = [{ ...refusal, nSeqEvento: 2, idempotencia: CURRENT }, { ...registered(1), idempotencia: 'canc-pedido-antigo-sintetico-o21' }];
    expect(await read()).toMatchObject({ status: 'registrado', sequence: 1 });
  });

  it('cancelamento recusado → rejeitado com o motivo; sem evento de cancelamento → null; outro evento não conta', async () => {
    eventos = [{ tipo: 'carta_correcao', estado: 'registrado', nSeqEvento: 1 }];
    expect(await read()).toBeNull();
    eventos = [{ tipo: 'cancelamento', idempotencia: CURRENT, estado: 'rejeitado', nSeqEvento: 1, rejeicao: { cStat: '501', xMotivo: 'Prazo de cancelamento superado (SINTETICO)' } }];
    expect(await read()).toMatchObject({ status: 'rejeitado', rejection: { code: '501' } });
    eventos = [{ tipo: 'cancelamento', idempotencia: CURRENT, estado: 'processando', nSeqEvento: 1 }];
    expect(await read()).toMatchObject({ status: 'processando' });
  });

  it('FIX-O18 (R3): vale o evento de cancelamento de MAIOR nSeqEvento, não o último da lista (ordem do array só desempata)', async () => {
    eventos = [
      { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'rejeitado', nSeqEvento: 2, rejeicao: { cStat: '501', xMotivo: 'Prazo superado (SINTETICO)' } },
      { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'processando', nSeqEvento: 1 },
    ];
    expect(await read()).toMatchObject({ status: 'rejeitado', rejection: { code: '501' } });
    eventos = [
      { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'processando', nSeqEvento: '10' },
      { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'rejeitado', nSeqEvento: '9', rejeicao: { cStat: '501', xMotivo: 'Prazo superado (SINTETICO)' } },
    ];
    expect(await read()).toMatchObject({ status: 'processando' });
    // Mesmo nSeqEvento (ou sem ele): vale o que vem depois na lista.
    eventos = [
      { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'processando', nSeqEvento: 1 },
      { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'rejeitado', nSeqEvento: 1, rejeicao: { cStat: '501', xMotivo: 'Prazo superado (SINTETICO)' } },
    ];
    expect(await read()).toMatchObject({ status: 'rejeitado' });
  });

  const KEY = '35261212345678000195550010000000011000000011';
  const registered = (nSeqEvento: number, options: { withDocument?: boolean } = {}) => ({
    tipo: 'cancelamento', idempotencia: CURRENT, estado: 'registrado', nSeqEvento,
    prova: { tpEvento: '110111', nSeqEvento, nProt: '135260000000001', cStat: '135', dhRegEvento: '2026-12-12T10:00:00-03:00', chave: KEY, tpAmb: '2' },
    ...(options.withDocument === false ? {} : { documento: { chave: KEY, ambiente: 'simulacao' } }),
  });
  const refused = (nSeqEvento?: number) => ({ tipo: 'cancelamento', idempotencia: CURRENT, estado: 'rejeitado', ...(nSeqEvento === undefined ? {} : { nSeqEvento }),
    rejeicao: { cStat: '573', xMotivo: 'Rejeição: duplicidade de evento (SINTETICO)' } });

  it('FIX-O19 (T7): cancelamento registrado com prova vence a recusa posterior (duplicidade, seq maior): a nota não volta a autorizada', async () => {
    eventos = [registered(1), refused(2)];
    expect(await read()).toMatchObject({ status: 'registrado', sequence: 1 });
    eventos = [refused(2), registered(1)];
    expect(await read()).toMatchObject({ status: 'registrado', sequence: 1 });
    // Registrado com prova que não dá para conferir aqui (sem o documento): incerto — nunca a recusa.
    eventos = [registered(1, { withDocument: false }), refused(2)];
    expect(await read()).toMatchObject({ status: 'situacao_incerta' });
    // Só a recusa: recusa.
    eventos = [refused(1), refused(2)];
    expect(await read()).toMatchObject({ status: 'rejeitado', rejection: { code: '573' } });
  });

  it('FIX-O20: cancelamento dito "registrado" SEM a prova, ou com estado nulo e prova, também vence a recusa — fica incerto/registrado, nunca recusado', async () => {
    // O emissor diz que registrou mas não mandou a prova: não dá para confirmar nem para voltar a nota a "autorizada".
    eventos = [{ tipo: 'cancelamento', idempotencia: CURRENT, estado: 'registrado', nSeqEvento: 1 }, refused(2)];
    expect(await read()).toMatchObject({ status: 'situacao_incerta' });
    eventos = [refused(2), { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'registrado', nSeqEvento: 1 }];
    expect(await read()).toMatchObject({ status: 'situacao_incerta' });
    // `estado: null` vale como ausente: com a prova, é o registrado.
    eventos = [{ ...registered(1), estado: null }, refused(2)];
    expect(await read()).toMatchObject({ status: 'registrado', sequence: 1 });
  });

  it('FIX-O20: entre os registrados, o que TEM a prova vence o que não tem, de qualquer número (a prova já disponível não se perde)', async () => {
    eventos = [registered(1), { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'registrado', nSeqEvento: 2 }];
    expect(await read()).toMatchObject({ status: 'registrado', sequence: 1 });
    eventos = [{ tipo: 'cancelamento', idempotencia: CURRENT, estado: 'registrado', nSeqEvento: 2 }, registered(1), refused(3)];
    expect(await read()).toMatchObject({ status: 'registrado', sequence: 1 });
  });

  it('FIX-O19 (T7): evento sem número não vence um numerado só por vir depois', async () => {
    eventos = [{ tipo: 'cancelamento', idempotencia: CURRENT, estado: 'processando', nSeqEvento: 1 }, refused()];
    expect(await read()).toMatchObject({ status: 'processando' });
    eventos = [refused(), { tipo: 'cancelamento', idempotencia: CURRENT, estado: 'processando', nSeqEvento: 1 }];
    expect(await read()).toMatchObject({ status: 'processando' });
  });
});

describe('FIX-O21 (V1): vários pedidos de cancelamento da mesma nota — a recusa só vale se for DO PEDIDO ATUAL', () => {
  // A lista de eventos do emissor (o mesmo formato do open_notas_br v2), lida pelo adaptador de verdade (`OpenNotasV2Adapter`).
  let server: Server;
  let url = '';
  let eventos: Array<Record<string, unknown>> = [];
  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(eventos.map(eventoPublico)));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>((done) => server.close(() => done())); });

  const JUST_1 = 'Primeiro pedido SINTETICO: MDF-e vinculado ainda aberto';
  const JUST_2 = 'Segundo pedido SINTETICO: MDF-e encerrado, cancelar a nota';
  const refusal = (nSeqEvento: number, idempotencia: string | undefined) => ({
    tipo: 'cancelamento', estado: 'rejeitado', nSeqEvento, ...(idempotencia === undefined ? {} : { idempotencia }),
    rejeicao: { cStat: '218', xMotivo: 'Rejeição SINTETICA: NF-e com MDF-e vinculado' },
  });

  function envWithEventList() {
    const env = setup();
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: url });
    // FIX-O22 (P5): repassa o modelo e a referência da nota (e a chave), como o serviço manda.
    env.provider.cancellationEvent = (ctx: ProviderContext, req: { type: string; reference: string; eventKey?: string }) => adapter.cancellationEvent(
      { ...ctx, credential: { ...ctx.credential, baseUrl: url } }, { type: req.type as 'nfe', reference: req.reference, ...(req.eventKey ? { eventKey: req.eventKey } : {}) });
    return env;
  }
  /** Pedido nº 1 recusado na resposta (a nota volta a autorizada); a recusa fica na lista do emissor com a chave dele. */
  async function firstRefused(env: ReturnType<typeof envWithEventList>, documentId: string) {
    env.provider.cancelScript = () => ({ status: 'rejeitado', rejection: { code: '218', message: 'Rejeição SINTETICA: NF-e com MDF-e vinculado' }, raw: {}, documentStatus: 'autorizada' });
    await expect(env.cancel(documentId, 'chave-cancelamento-o21-pedido-1', JUST_1)).rejects.toMatchObject({ code: 'FISCAL_CANCEL_REJECTED' });
    expect((await env.get(documentId)).status).toBe('autorizada');
    return env.provider.cancelled.at(-1)!.eventKey!;
  }
  /** Pedido nº 2 (outra justificativa) com tempo esgotado: cancelamento pendente. */
  async function secondTimedOut(env: ReturnType<typeof envWithEventList>, documentId: string, justification = JUST_2) {
    env.provider.cancelScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    expect((await env.cancel(documentId, 'chave-cancelamento-o21-pedido-2', justification)).status).toBe('cancelamento_pendente');
    env.provider.consultScript = (_reference, kind) => authorizedOutcome(kind);
    return env.provider.cancelled.at(-1)!.eventKey!;
  }

  it('(a) recusa do pedido nº 1 na lista + pedido nº 2 em tempo esgotado → continua pendente, a reconsulta segue e depois conclui cancelada', async () => {
    const env = envWithEventList();
    const document = await env.issueAuthorized();
    const key1 = await firstRefused(env, document.id);
    const key2 = await secondTimedOut(env, document.id);
    expect(key1).toMatch(/^canc-[0-9a-f]{32}$/u);
    expect(key2).not.toBe(key1);
    eventos = [refusal(1, key1)];
    const after = await env.recheck(document.id);
    expect(after.status).toBe('cancelamento_pendente');
    expect(after.recheck.nextCheckAt).not.toBeNull();
    expect(after.timeline.filter((event) => event.kind === 'cancelamento' && event.result === 'rejeitado')).toHaveLength(1);
    // A autoridade registra o pedido nº 2: a reconsulta ainda está viva e conclui com a prova do evento.
    env.provider.consultScript = (_reference, kind) => cancelledConsult(kind);
    expect((await env.recheck(document.id)).status).toBe('cancelada');
  });

  it('(b) recusa DO PEDIDO ATUAL na lista → volta a autorizada e limpa o pedido (pedir de novo vai ao emissor)', async () => {
    const env = envWithEventList();
    const document = await env.issueAuthorized();
    const key1 = await firstRefused(env, document.id);
    const key2 = await secondTimedOut(env, document.id);
    eventos = [refusal(1, key1), refusal(2, key2)];
    const after = await env.recheck(document.id);
    expect(after.status).toBe('autorizada');
    expect(after.recheck.nextCheckAt).toBeNull();
    const sentBefore = env.provider.cancelled.length;
    env.provider.cancelScript = (_reference, type) => cancelRegistered(type);
    expect((await env.cancel(document.id, 'chave-cancelamento-o21-pedido-2', JUST_2)).status).toBe('cancelada');
    expect(env.provider.cancelled.length).toBe(sentBefore + 1);
  });

  it('(c) lista sem identificador nenhum → a nota continua pendente (falha fechada)', async () => {
    const env = envWithEventList();
    const document = await env.issueAuthorized();
    await firstRefused(env, document.id);
    await secondTimedOut(env, document.id);
    eventos = [refusal(1, undefined), refusal(2, undefined)];
    const after = await env.recheck(document.id);
    expect(after.status).toBe('cancelamento_pendente');
    expect(after.recheck.nextCheckAt).not.toBeNull();
  });
  it('(d) pedido nº 2 com a MESMA justificativa do nº 1 recusado → chave nova; a recusa nº 1 na lista não devolve a nota a autorizada', async () => {
    const env = envWithEventList();
    const document = await env.issueAuthorized();
    const key1 = await firstRefused(env, document.id);
    env.advance(60_000);
    const key2 = await secondTimedOut(env, document.id, JUST_1);
    eventos = [refusal(1, key1)];
    const after = await env.recheck(document.id);
    expect(after.status).toBe('cancelamento_pendente');
    expect(after.recheck.nextCheckAt).not.toBeNull();
    expect(key2).toMatch(/^canc-[0-9a-f]{32}$/u);
    expect(key2).not.toBe(key1);
    // A recusa DO pedido nº 2 (chave nova) devolve a autorizada.
    eventos = [refusal(1, key1), refusal(2, key2)];
    expect((await env.recheck(document.id)).status).toBe('autorizada');
  });

  it('(e) repetir o MESMO pedido (mesma chave do DZ23) com o cancelamento pendente não manda outro evento; a reconsulta usa a chave enviada', async () => {
    const env = envWithEventList();
    const document = await env.issueAuthorized();
    const key1 = await firstRefused(env, document.id);
    const key2 = await secondTimedOut(env, document.id);
    const sent = env.provider.cancelled.length;
    expect((await env.cancel(document.id, 'chave-cancelamento-o21-pedido-2', JUST_2)).status).toBe('cancelamento_pendente');
    expect(env.provider.cancelled.length).toBe(sent);
    // Duas reconsultas seguidas leem com a MESMA chave (a do pedido enviado).
    eventos = [refusal(1, key1)];
    expect((await env.recheck(document.id)).status).toBe('cancelamento_pendente');
    eventos = [refusal(1, key1), refusal(2, key2)];
    expect((await env.recheck(document.id)).status).toBe('autorizada');
  });
});
