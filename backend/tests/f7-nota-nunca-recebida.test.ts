import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { OpenNotasV2Error } from '../api/src/fiscal/providers/open-notas/v2/errors-v2.js';
import {
  FakeFiscalProvider, SINTETICO_CONNECTION_REF, SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome,
  rejectedOutcome, syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalDocumentRow, FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';
import type { ProviderOutcome } from '../api/src/fiscal/providers/index.js';

/*
 * F7-K4I: emitir de novo a nota que não saiu. O emissor falso segue o contrato do open_notas_br: a mesma referência com o mesmo corpo (a substituição
 * conta) devolve o mesmo documento, com outro corpo é conflito, e só substitui o que ele tem e recusou. Sem banco e sem rede. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const ORIGIN = '77777777-7777-4777-8777-777777777777';
const OTHER_ACCOUNT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210';
const TYPES: FiscalDocumentType[] = ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas'];
let seq = 0;
const key = () => `chave-k4i-${++seq}-sintetico`;
const neverSeen = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'SINTETICO' } });
const authorize = (type: FiscalDocumentType): ProviderOutcome => {
  if (type === 'nfse') return authorizedOutcome(type, 1, { verificationCode: 'VERIF-SINTETICO' });
  if (type === 'nfse_nacional') return authorizedOutcome(type, 1, { accessKey: '35503081212345678000195000000000000126120000000017', processedAt: '2026-12-10T15:00:01.000Z' });
  return authorizedOutcome(type);
};

function setup() {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const memory = inMemoryFiscalIssuanceBackend();
  // A memória desfaz a transação recusada voltando a foto inteira: uma de cada vez, para não apagar a de outra pessoa (a corrida de verdade é no Postgres).
  let last: Promise<unknown> = Promise.resolve();
  const backend: typeof memory = { ...memory, transaction: (scope, work) => { const turn = last.then(() => memory.transaction(scope, work)); last = turn.catch(() => undefined); return turn; } };
  const provider = new FakeFiscalProvider();
  const resolver = fakeResolver(provider);
  const composer = fakeComposer();
  const compose = composer.compose.bind(composer);
  // A venda mudou: muda a prévia e também o corpo.
  composer.compose = async (tx, input) => { const made = await compose(tx, input); return { ...made, totals: { ...made.totals, documentCents: 10_000 * composer.state.version }, document: { ...made.document, versao: composer.state.version } }; };
  const quota = fakeQuota();
  const service = new FiscalIssuanceService({
    backend, origins: fakeOrigins(), composer, calculations: calculations(), providers: resolver, quota, clock: { now: () => new Date(now.getTime()) }, requestVault: syntheticRequestVault(),
  });
  const actor = (actorId = 'financeiro-1'): FiscalActorContext => ({ ...SCOPE, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
  const issue = (type: FiscalDocumentType = 'nfe', who = 'financeiro-1') => service.issue(actor(who), { origin: { kind: 'manual', id: ORIGIN }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: key() });
  const code = (attempt: Promise<unknown>) => attempt.then(() => 'emitiu', (error: { code?: string }) => error.code ?? String(error));

  const book = new Map<string, { body: string; said: ProviderOutcome }>();
  const emitter = { offline: false, mute: false, answer: authorize as (type: FiscalDocumentType) => ProviderOutcome, received: [] as string[], replaced: [] as Array<string | null>, before: async (_reference: string): Promise<void> => undefined };
  provider.issue = async (_ctx, request) => {
    if (emitter.offline) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const replaces = (request as { replacesReference?: string | null }).replacesReference ?? null;
    const body = JSON.stringify([request.document, replaces]);
    await emitter.before(request.reference);
    (request as { beforeSend?: () => void }).beforeSend?.();
    const had = book.get(request.reference);
    if (had && had.body !== body) throw new OpenNotasV2Error('IDEMPOTENCIA_CONFLITO');
    if (had) return had.said;
    if (replaces !== null) {
      const old = book.get(replaces);
      if (!old) throw new OpenNotasV2Error('PEDIDO_INVALIDO');
      if (!['rejeitada', 'erro_envio'].includes(old.said.status)) throw new OpenNotasV2Error('TENTATIVA_ANTERIOR_NAO_FINAL');
    }
    const said = emitter.answer(request.type);
    book.set(request.reference, { body, said }); emitter.received.push(request.reference); emitter.replaced.push(replaces);
    return said;
  };
  provider.consultScript = (reference) => (emitter.mute ? new ProviderError('FISCAL_PROVIDER_TIMEOUT') : book.get(reference)?.said ?? neverSeen());
  const authorized = () => [...book.values()].filter(({ said }) => said.status === 'autorizada').length;
  const documents = () => (backend.memory.documents() as FiscalDocumentRow[]).sort((a, b) => a.attempt - b.attempt);
  /** Uma nota que não saiu, como as gravadas antes desta mudança. */
  const lost = async (type: FiscalDocumentType = 'nfe') => { emitter.offline = true; const { document } = await issue(type); emitter.offline = false; expect(document.status).toBe('erro_envio'); return document; };
  return { backend, provider, resolver, composer, quota, service, actor, issue, code, book, emitter, authorized, documents, lost, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

describe('F7-K4I: a nota que não saiu é emitida de novo', () => {
  it.each(TYPES)('%s: o emissor estava fora do ar e voltou sem ter recebido: a mesma nota, com a mesma referência', async (type) => {
    const env = setup();
    const first = await env.lost(type);
    const { document } = await env.issue(type);
    expect(document).toMatchObject({ id: first.id, reference: first.reference, attempt: 1, status: 'autorizada', replacesReference: null });
    expect([env.emitter.received, env.emitter.replaced, env.authorized()]).toEqual([[first.reference], [null], 1]);
    expect([env.quota.consumed, env.quota.refunded]).toEqual([2, 1]);
  });

  it('a venda mudou no meio: a mesma referência, com os dados novos na nota e no pedido', async () => {
    const env = setup();
    const first = await env.lost();
    env.composer.state.version = 2;
    const { document } = await env.issue();
    expect(document).toMatchObject({ id: first.id, reference: first.reference, attempt: 1, status: 'autorizada', previewHash: env.composer.previewHash(), totals: { documentCents: 20_000 } });
    expect(document.calculationId).not.toBe(first.calculationId);
    expect(env.book.get(first.reference)!.body).toContain('"versao":2');
    const { timeline } = await env.service.get(env.actor(), first.id);
    expect(timeline.map(({ kind, statusAfter }) => `${kind}:${statusAfter}`)).toEqual(['emissao:erro_envio', 'consulta:erro_envio', 'reenvio:enviando', 'emissao:autorizada']);
  });

  it.each([['autorizada', authorize], ['processando', () => outcome('processando')], ['em_contingencia', () => outcome('em_contingencia')], ['situacao_incerta', () => outcome('situacao_incerta')]] as const)(
    'voltou tendo recebido (%s): nada é enviado, e a pessoa recebe a nota que já existe', async (status, answer) => {
      const env = setup();
      const first = await env.lost();
      env.book.set(first.reference, { body: 'o primeiro envio', said: answer('nfe') });
      await expect(env.issue()).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', details: { documentId: first.id } });
      expect(env.emitter.received).toEqual([]);
      expect(env.documents()).toMatchObject([{ id: first.id, status }]);
      // A cota tinha voltado, e a nota existe.
      expect(env.quota.consumed - env.quota.refunded).toBe(1);
      expect(await env.code(env.issue())).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
    });

  it('voltou tendo recebido e recusado: tentativa nova, que diz substituir a recusada', async () => {
    const env = setup();
    const first = await env.lost();
    env.book.set(first.reference, { body: 'o primeiro envio', said: rejectedOutcome() });
    const { document } = await env.issue();
    expect(document).toMatchObject({ attempt: 2, status: 'autorizada', replacesReference: first.reference });
    expect(env.emitter.replaced).toEqual([first.reference]);
  });

  it.each([
    ['não responde', () => new ProviderError('FISCAL_PROVIDER_TIMEOUT')], ['erro inesperado', () => new TypeError('SINTETICO')],
    ['404 sem garantia', () => outcome('situacao_incerta', { providerStatus: 'nao_localizada', httpStatus: 404 })], ['erro 503', () => outcome('situacao_incerta', { httpStatus: 503 })],
    ['recusa da consulta', () => outcome('erro_envio', { providerStatus: 'requisicao_invalida', httpStatus: 400 })],
  ] as const)('não dá para saber (%s): nada é enviado nem inventado; quando o emissor responde, a nota sai', async (_name, script) => {
    const env = setup();
    const first = await env.lost();
    const answers = env.provider.consultScript;
    env.provider.consultScript = script;
    for (let turn = 0; turn < 2; turn += 1) expect(await env.code(env.issue())).toBe('FISCAL_LAST_ATTEMPT_UNCONFIRMED');
    expect(env.emitter.received).toEqual([]);
    expect(env.documents()).toMatchObject([{ id: first.id, status: 'erro_envio', attempt: 1 }]);
    expect(env.quota.consumed - env.quota.refunded).toBe(0);
    env.provider.consultScript = answers;
    expect((await env.issue()).document).toMatchObject({ id: first.id, status: 'autorizada' });
    expect(env.authorized()).toBe(1);
  });

  it('duas pessoas ao mesmo tempo: uma envia, a outra recebe a nota que já existe', async () => {
    const env = setup();
    await env.lost();
    const ends = await Promise.all([env.code(env.issue('nfe', 'ana')), env.code(env.issue('nfe', 'bia')), env.code(env.issue('nfe', 'caio'))]);
    expect(ends.filter((end) => end === 'emitiu')).toHaveLength(1);
    expect(ends.filter((end) => end !== 'emitiu').every((end) => ['FISCAL_DOCUMENT_ALREADY_ISSUED', 'FISCAL_DOCUMENT_CONCURRENT_UPDATE'].includes(end)), ends.join()).toBe(true);
    expect([env.emitter.received.length, env.authorized(), env.documents().length]).toEqual([1, 1, 1]);
    expect(env.quota.consumed - env.quota.refunded).toBe(1);
  });

  it('a venda que já estava presa (três tentativas que o emissor nunca teve) se solta na próxima', async () => {
    const env = setup();
    const first = await env.lost();
    const [row] = env.documents();
    let previous = row!;
    for (const attempt of [2, 3]) {
      const next: FiscalDocumentRow = { ...row!, id: `00000000-0000-4000-8000-00000000000${attempt}`, attempt, reference: `${first.reference}-${attempt}`, replacesReference: previous.reference, replacesDocumentId: previous.id, issueIdempotencyKeyHash: `antiga-${attempt}` };
      expect(await env.backend.repository.insertReservation(undefined, next)).toBe(true);
      previous = next;
    }
    const { document } = await env.issue();
    expect(document).toMatchObject({ id: previous.id, attempt: 3, status: 'autorizada' });
    expect([env.emitter.received, env.emitter.replaced]).toEqual([[previous.reference], [null]]);
    expect(env.provider.consulted.map(({ reference }) => reference)).toEqual([previous.reference, `${first.reference}-2`, first.reference]);
  });

  it('presa, e o emissor tem uma das antigas de pé: nada é enviado e essa volta a valer', async () => {
    const env = setup();
    const first = await env.lost();
    const [row] = env.documents();
    await env.backend.repository.insertReservation(undefined, { ...row!, id: '00000000-0000-4000-8000-000000000002', attempt: 2, reference: `${first.reference}-2`, replacesReference: first.reference, replacesDocumentId: first.id, issueIdempotencyKeyHash: 'antiga-2' });
    env.book.set(first.reference, { body: 'o primeiro envio', said: authorize('nfe') });
    await expect(env.issue()).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', details: { documentId: first.id } });
    expect(env.emitter.received).toEqual([]);
    expect(env.documents().map(({ status }) => status)).toEqual(['autorizada', 'erro_envio']);
  });

  it('recusada, e a segunda não saiu: a segunda vai de novo com a referência dela, substituindo a recusada', async () => {
    const env = setup();
    env.emitter.answer = () => rejectedOutcome();
    const { document: refused } = await env.issue();
    env.emitter.answer = authorize;
    const second = await env.lost();
    expect(second.attempt).toBe(2);
    const { document } = await env.issue();
    expect(document).toMatchObject({ id: second.id, attempt: 2, status: 'autorizada' });
    expect(env.emitter.replaced).toEqual([null, refused.reference]);
  });

  it('a anterior foi cancelada: a nota seguinte não diz substituir nada', async () => {
    const env = setup();
    const { document } = await env.issue();
    const [row] = env.documents();
    env.backend.memory.put({ ...row!, status: 'cancelada', cancelledAt: '2026-12-10T15:30:00.000Z' });
    expect((await env.issue()).document).toMatchObject({ attempt: 2, status: 'autorizada', replacesReference: null });
    expect(env.emitter.received).toHaveLength(2);
    expect(env.emitter.replaced, document.reference).toEqual([null, null]);
  });

  // MOC 7.0, §5.1.6: a denegada consumiu o número. O emissor não a substitui (`TENTATIVA_ANTERIOR_NAO_FINAL`); a nota seguinte é outro documento.
  it('uso denegado: a venda não fica presa; a próxima é outra nota, e não diz substituir a denegada', async () => {
    const env = setup();
    env.emitter.answer = () => outcome('denegada', { rejection: { code: '302', message: 'Uso Denegado (SINTETICO)' } });
    const { document: denied } = await env.issue();
    expect(denied.status).toBe('denegada');
    env.emitter.answer = authorize;
    const { document } = await env.issue();
    expect(document).toMatchObject({ attempt: 2, status: 'autorizada', replacesReference: denied.reference });
    expect(document.reference).not.toBe(denied.reference);
    expect(env.emitter.replaced).toEqual([null, null]);
    expect(env.documents().map(({ status }) => status)).toEqual(['denegada', 'autorizada']);
  });

  it('uso denegado que só se soube ao perguntar: a próxima também é outra nota', async () => {
    const env = setup();
    const first = await env.lost();
    env.book.set(first.reference, { body: 'o primeiro envio', said: outcome('denegada', { rejection: { code: '302', message: 'Uso Denegado (SINTETICO)' } }) });
    expect((await env.issue()).document).toMatchObject({ attempt: 2, status: 'autorizada' });
    expect(env.emitter.replaced).toEqual([null]);
  });

  it('a conta do emissor mudou depois da recusa: a tentativa nova não diz substituir o que a conta nova nunca viu', async () => {
    const env = setup();
    env.emitter.answer = () => rejectedOutcome();
    await env.issue();
    env.emitter.answer = authorize;
    env.resolver.connectionRef = OTHER_ACCOUNT;
    env.book.clear();
    expect((await env.issue()).document).toMatchObject({ attempt: 2, status: 'autorizada' });
    expect(env.emitter.replaced).toEqual([null, null]);
    env.resolver.connectionRef = SINTETICO_CONNECTION_REF;
  });

  it('o primeiro envio chega entre a pergunta e o reenvio com dados novos: a nota fica com o que o emissor recebeu, e a consulta termina', async () => {
    const env = setup();
    const first = await env.lost();
    env.composer.state.version = 2;
    env.emitter.before = async (reference) => { env.book.set(reference, { body: 'o primeiro envio', said: authorize('nfe') }); };
    const { document } = await env.issue();
    expect(document).toMatchObject({ id: first.id, status: 'situacao_incerta', calculationId: first.calculationId, totals: { documentCents: 10_000 } });
    env.advance(2 * 60_000);
    expect(await env.service.refresh(env.actor(), first.id)).toMatchObject({ status: 'autorizada', totals: { documentCents: 10_000 } });
    expect(env.authorized()).toBe(1);
  });
});

/** O primeiro POST fica preso; a reconsulta diz "não tenho" e a nota vira não enviada. */
async function frozen(env: ReturnType<typeof setup>) {
  let [release, arrive] = [() => undefined as void, () => undefined as void];
  const free = new Promise<void>((done) => { release = done; });
  const arrived = new Promise<void>((done) => { arrive = done; });
  let held = false;
  const real = env.provider.issue.bind(env.provider);
  const stuck = { fail: false };
  env.provider.issue = async (ctx, request) => {
    if (!held) { held = true; arrive(); await free; if (stuck.fail) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE'); return real(ctx, { ...request, beforeSend: undefined } as never); }
    return real(ctx, request);
  };
  const first = env.issue().then(({ document }) => document as { status: string }, (error: { code: string; statusCode: number }) => ({ status: `${error.code} ${error.statusCode}` }));
  await arrived;
  env.advance(6 * 60_000);
  const [note] = env.documents();
  expect((await env.service.refresh(env.actor(), note!.id)).status).toBe('erro_envio');
  return { note: note!, first, stuck, release: () => { release(); return first; } };
}

describe('F7-K4I: a resposta que chega tarde', () => {
  it('autorizada depois de a nota ser dada como não enviada: fica em dúvida, e a consulta confirma', async () => {
    const env = setup();
    const held = await frozen(env);
    expect((await held.release()).status).toBe('situacao_incerta');
    expect(env.quota.consumed - env.quota.refunded).toBe(1);
    env.advance(2 * 60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    expect(env.documents()).toMatchObject([{ id: held.note.id, status: 'autorizada' }]);
    expect(env.emitter.received).toHaveLength(1);
  });

  it.each([['a mesma venda', 1], ['a venda mudou', 2]])('outra pessoa reenviou antes (%s): uma nota só no emissor', async (_name, version) => {
    const env = setup();
    const held = await frozen(env);
    env.composer.state.version = version;
    expect((await env.issue()).document).toMatchObject({ id: held.note.id, status: 'autorizada' });
    expect((await held.release()).status).toBe('autorizada');
    expect([env.emitter.received.length, env.authorized(), env.documents().length]).toEqual([1, 1, 1]);
  });

  it('a falha do envio antigo não encerra o reenvio que está no ar', async () => {
    const env = setup();
    const held = await frozen(env);
    held.stuck.fail = true;
    env.emitter.before = async () => { env.emitter.before = async () => undefined; await held.release(); expect(env.documents()[0]!.status).toBe('enviando'); };
    expect((await env.issue()).document).toMatchObject({ id: held.note.id, status: 'autorizada' });
  });

  it('o envio antigo chega primeiro, com a nota já reenviada com outros dados: a nota volta ao que o emissor recebeu', async () => {
    const env = setup();
    const held = await frozen(env);
    env.composer.state.version = 2;
    env.emitter.before = async () => { env.emitter.before = async () => undefined; expect((await held.release()).status).toBe('situacao_incerta'); };
    await env.issue();
    env.advance(2 * 60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    expect(env.documents()).toMatchObject([{ status: 'autorizada', totals: { documentCents: 10_000 } }]);
    expect(env.authorized()).toBe(1);
  });

  it('a nota já terminou de outro jeito aqui: quem espera recebe dúvida, nunca "não foi feito"', async () => {
    const env = setup();
    const held = await frozen(env);
    env.resolver.connectionRef = OTHER_ACCOUNT;
    env.emitter.answer = () => rejectedOutcome();
    expect((await env.issue()).document.status).toBe('rejeitada');
    env.emitter.answer = authorize;
    env.book.clear();
    expect((await held.release()).status).toBe('FISCAL_PROVIDER_UNAVAILABLE 503');
    expect(env.documents()).toMatchObject([{ status: 'rejeitada' }]);
  });

  it('montar o pedido demorou mais que o prazo: a conferência de antes do POST segura a nota', async () => {
    const env = setup();
    env.emitter.before = async () => { env.advance(3 * 60_000); };
    const { document } = await env.issue();
    expect(document).toMatchObject({ status: 'erro_envio', rejection: { message: expect.stringContaining('não sai em dobro') as string } });
    expect(env.emitter.received).toEqual([]);
  });
});
