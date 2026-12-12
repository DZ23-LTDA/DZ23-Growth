import { describe, expect, it } from 'vitest';

import {
  CCE_CONDITION_OF_USE,
  FiscalCancellationService,
  FiscalCorrectionLetterError,
  FiscalCorrectionLetterService,
  inMemoryCorrectionLetterBackend,
} from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import {
  SINTETICO_CCE_AT,
  cceFakeProvider,
  cceProcessing,
  cceProtocol,
  cceRegistered,
  cceRejected,
  cceWithoutProtocol,
} from './helpers/fiscal-correction-letter-fakes.js';
import { SINTETICO_EST, authorizedOutcome, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome, rejectedOutcome } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalAuditEventInput, FiscalDocumentType, FiscalScope } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-E2: carta de correção (CC-e) com os limites oficiais e a sequência (REQ-F4-007; adendo DEC-69: REQ-F4-110 CT-e e CT-e OS).
 * Serviço sem banco e sem rede (a "autoridade" é o provedor falso, que numera e é idempotente pela chave do evento).
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const TEXT = 'Corrigir o endereço de entrega: Rua SINTETICA, 100, bairro Centro';
const letterText = (n: number) => `Correção SINTETICA número ${n} do endereço de entrega, sem mudar valor nem data.`;

function setup(options: { archive?: boolean } = {}) {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const documents = inMemoryFiscalIssuanceBackend();
  const backend = inMemoryCorrectionLetterBackend(documents);
  const provider = cceFakeProvider();
  const resolver = fakeResolver(provider);
  const forDocumentCalls: Array<{ providerId: string; environment: string }> = [];
  const providers = {
    ...resolver,
    forIssue: resolver.forIssue.bind(resolver),
    async forDocument(scope: FiscalScope, doc: Parameters<typeof resolver.forDocument>[1]) {
      forDocumentCalls.push({ providerId: doc.providerId, environment: doc.environment });
      return resolver.forDocument(scope, doc);
    },
  };
  const composer = fakeComposer();
  const issuance = new FiscalIssuanceService({
    backend: documents, origins: fakeOrigins({ 'origem-de-outro': 'vendedor-2' }), composer, calculations: calculations(), providers, quota: fakeQuota(), clock,
  });
  const stored: Array<{ documentId?: string; kind: string; eventId?: string; source: string; bytes: number }> = [];
  const archive = {
    failNext: false,
    async store(_tx: unknown, _ctx: unknown, input: { documentId?: string; kind: string; eventId?: string; body: Uint8Array; source: string }) {
      if (archive.failNext) throw Object.assign(new Error('armazenamento fora (SINTETICO)'), { code: 'STORAGE_UNAVAILABLE' });
      stored.push({ ...(input.documentId ? { documentId: input.documentId } : {}), kind: input.kind, ...(input.eventId ? { eventId: input.eventId } : {}), source: input.source, bytes: input.body.byteLength });
      return { fileId: `arquivo-${stored.length}`, sha256: 'a'.repeat(64), replay: false };
    },
  };
  const logged: Array<Record<string, unknown>> = [];
  const service = new FiscalCorrectionLetterService({
    backend, providers, clock, ...(options.archive === false ? {} : { archive }), logger: { error: (payload) => { logged.push(payload); } },
  });
  const audits: FiscalAuditEventInput[] = [];
  const actor = (actorId = 'dono-1', ownOnly = false): FiscalActorContext => ({
    ...SCOPE, actorId, actorKind: 'pessoa', ownOnly, requestId: 'req-sintetico', audit: async (event) => { audits.push(event); },
  });
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  let seq = 0;
  const issue = async (type: FiscalDocumentType = 'nfe', overrides: { originId?: string; authorized?: Parameters<typeof authorizedOutcome>[2] } = {}) => {
    provider.issueScript = (_reference, kind) => authorizedOutcome(kind, 1, overrides.authorized ?? {});
    const { document } = await issuance.issue(actor(), {
      origin: { kind: 'manual', id: overrides.originId ?? `origem-${++seq}` }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: `chave-emissao-e2-${seq}-sintetico`,
    });
    return document;
  };
  /** Prévia + envio (chave nova por padrão). */
  const correct = async (
    documentId: string,
    overrides: { text?: string; changes?: Array<{ group: string; field: string; value: string; itemNumber?: number }>; idempotencyKey?: string; who?: FiscalActorContext } = {},
  ) => {
    const who = overrides.who ?? actor();
    const text = overrides.text ?? TEXT;
    const preview = await service.preview(who, documentId, { text, ...(overrides.changes ? { changes: overrides.changes } : {}) });
    return service.correct(who, documentId, {
      text, ...(overrides.changes ? { changes: overrides.changes } : {}), previewHash: preview.previewHash, idempotencyKey: overrides.idempotencyKey ?? `chave-cce-e2-${++seq}-sintetico`,
    });
  };
  const events = (documentId: string) => documents.memory.events().filter((event) => event.documentId === documentId && event.kind === 'cce');
  return { documents, backend, provider, issuance, service, audits, actor, advance, issue, correct, events, stored, archive, logged, forDocumentCalls, composer, providers, clock };
}

async function failure(promise: Promise<unknown>): Promise<FiscalCorrectionLetterError | ProviderError | Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}
const codeOf = (error: unknown) => (error as FiscalCorrectionLetterError).code;

describe('F4-E2: modelos sem carta de correção', () => {
  it('NFS-e e NFC-e recusam CC-e com FISCAL_CCE_NOT_AVAILABLE (e o emissor nem é chamado)', async () => {
    const env = setup();
    const nfce = await env.issue('nfce');
    const nfse = await env.issue('nfse', { authorized: { verificationCode: 'COD-SINTETICO-1', accessKey: '' } });
    for (const document of [nfce, nfse]) {
      const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
      expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_CCE_NOT_AVAILABLE', nextSequence: null, model: null, conditionOfUse: null });
      const error = await failure(env.service.correct(env.actor(), document.id, { text: TEXT, previewHash: preview.previewHash, idempotencyKey: `chave-cce-nao-disponivel-${document.type}` }));
      expect(error).toBeInstanceOf(FiscalCorrectionLetterError);
      expect(codeOf(error)).toBe('FISCAL_CCE_NOT_AVAILABLE');
      expect((error as FiscalCorrectionLetterError).statusCode).toBe(409);
    }
    // A orientação diz o que fazer em cada modelo.
    const nfceError = await failure(env.service.correct(env.actor(), nfce.id, { text: TEXT, previewHash: 'a'.repeat(64), idempotencyKey: 'chave-cce-orientacao-nfce-1' }));
    expect((nfceError as Error).message).toMatch(/NFC-e não tem carta de correção.*cancele/u);
    expect(env.provider.cceCalls).toHaveLength(0);
    expect(env.backend.memory.letters()).toHaveLength(0);
  });

  it('MDF-e, DC-e, NFCom, NFGas e CT-e Simplificado também recusam (só NF-e, CT-e e CT-e OS têm o evento 110110)', async () => {
    const env = setup();
    for (const type of ['mdfe', 'dce', 'nfcom', 'nfgas', 'cte_simplificado'] as const) {
      const document = await env.issue(type);
      const error = await failure(env.correct(document.id));
      expect(codeOf(error), type).toBe('FISCAL_CCE_NOT_AVAILABLE');
      expect(String((error as FiscalCorrectionLetterError).details?.source), type).not.toBe('');
    }
    expect(env.provider.cceCalls).toHaveLength(0);
  });
});

describe('F4-E2: sequência controlada pelo DZ23 e conferida com o emissor', () => {
  it('sequência 1, 2, 3 por nota', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const other = await env.issue('nfe');
    const first = await env.correct(document.id, { text: letterText(1) });
    const second = await env.correct(document.id, { text: letterText(2) });
    const third = await env.correct(document.id, { text: letterText(3) });
    expect([first, second, third].map((result) => [result.letter.sequence, result.letter.state, result.letter.protocol])).toEqual([
      [1, 'registrada', cceProtocol('nfe', 1)], [2, 'registrada', cceProtocol('nfe', 2)], [3, 'registrada', cceProtocol('nfe', 3)],
    ]);
    // Linha do tempo só-inserção: uma linha `cce` por carta registrada, com o protocolo e a sequência = nSeqEvento.
    expect(env.events(document.id).map((event) => [event.sequence, event.result, event.protocol, event.statusBefore, event.statusAfter]))
      .toEqual([[1, 'registrado', cceProtocol('nfe', 1), 'autorizada', 'autorizada'], [2, 'registrado', cceProtocol('nfe', 2), 'autorizada', 'autorizada'], [3, 'registrado', cceProtocol('nfe', 3), 'autorizada', 'autorizada']]);
    expect(first.letter.registeredAt).toBe(SINTETICO_CCE_AT);
    // Outra nota começa de novo no 1.
    expect((await env.correct(other.id, { text: letterText(1) })).letter.sequence).toBe(1);
    // A prévia mostra o número da próxima carta e as anteriores.
    const preview = await env.service.preview(env.actor(), document.id);
    expect(preview).toMatchObject({ allowed: true, nextSequence: 4, maxSequence: 20, model: 'nfe', requiresChanges: false });
    expect(preview.previousLetters.map((letter) => letter.sequence)).toEqual([1, 2, 3]);
    expect(preview.consolidationNotice).toMatch(/TODAS as correções/u);
    // A NF-e usa `correctionLetter` da porta (nunca `registerEvent`).
    expect(env.provider.cceCalls.every((call) => call.via === 'correctionLetter')).toBe(true);
    // O número do emissor confere com o do DZ23: nada de divergência.
    expect(env.audits.some((event) => event.action === 'fiscal.cce.sequence_diverged')).toBe(false);
  });

  it('a 21ª carta → 409 FISCAL_CCE_LIMIT_REACHED (a autoridade aceita até 20)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    for (let number = 1; number <= 20; number += 1) {
      expect((await env.correct(document.id, { text: letterText(number) })).letter.sequence).toBe(number);
    }
    const preview = await env.service.preview(env.actor(), document.id, { text: letterText(21) });
    expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_CCE_LIMIT_REACHED', nextSequence: null });
    const error = await failure(env.correct(document.id, { text: letterText(21) }));
    expect(codeOf(error)).toBe('FISCAL_CCE_LIMIT_REACHED');
    expect((error as FiscalCorrectionLetterError).statusCode).toBe(409);
    expect(env.provider.cceCalls).toHaveLength(20);
  });

  it('número do emissor diferente do esperado: a carta fica registrada, o alerta vai à trilha e as próximas ficam bloqueadas', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceRegistered('nfe', 3);
    const result = await env.correct(document.id, { text: letterText(1) });
    expect(result.letter).toMatchObject({ sequence: 1, state: 'registrada', providerSequence: 3 });
    expect(result.sequenceDivergence).toEqual({ expected: 1, provider: 3 });
    expect(env.audits.filter((event) => event.action === 'fiscal.cce.sequence_diverged')).toHaveLength(1);
    // O XML do evento é baixado pelo número do EMISSOR (3), não pelo do DZ23.
    expect(env.provider.xmlCalls.at(-1)).toMatchObject({ event: { kind: 'carta_correcao', sequence: 3 } });
    env.provider.cceScript = () => undefined;
    const preview = await env.service.preview(env.actor(), document.id, { text: letterText(2) });
    expect(preview).toMatchObject({ allowed: false, code: 'FISCAL_CCE_SEQUENCE_DIVERGED' });
    expect(codeOf(await failure(env.correct(document.id, { text: letterText(2) })))).toBe('FISCAL_CCE_SEQUENCE_DIVERGED');
    expect(env.provider.cceCalls).toHaveLength(1);
  });
});

describe('F4-E2: limites oficiais do texto', () => {
  it('texto fora do tamanho oficial → 422', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    for (const text of ['curto demais!!', 'x'.repeat(1001), `${'texto válido mas com'}\u0000controle`, '               ']) {
      const error = await failure(env.service.correct(env.actor(), document.id, { text, previewHash: 'b'.repeat(64), idempotencyKey: 'chave-cce-texto-invalido-1' }));
      expect(codeOf(error), text.slice(0, 20)).toBe('FISCAL_CCE_TEXT_INVALID');
      expect((error as FiscalCorrectionLetterError).statusCode).toBe(422);
    }
    // A prévia mostra o problema sem lançar.
    expect((await env.service.preview(env.actor(), document.id, { text: 'curto' })).textProblem).toMatch(/de 15 a 1000 caracteres/u);
    expect(env.provider.cceCalls).toHaveLength(0);
    expect(env.backend.memory.letters()).toHaveLength(0);
  });

  it('15 e 1000 caracteres (depois de aparar) passam', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    expect((await env.correct(document.id, { text: `  ${'a'.repeat(15)}  ` })).letter.state).toBe('registrada');
    expect((await env.correct(document.id, { text: 'b'.repeat(1000) })).letter.state).toBe('registrada');
    expect(env.provider.cceCalls.map((call) => call.text?.length)).toEqual([15, 1000]);
  });

  it('prévia avisa quando o texto fala de valor, imposto, cadastro ou data (e traz a condição de uso do MOC)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const value = await env.service.preview(env.actor(), document.id, { text: 'Corrigir o valor do item 1 de R$ 100,00 para R$ 90,00' });
    expect(value.warnings.map((warning) => warning.kind)).toContain('valor_imposto');
    expect(value.warnings.find((warning) => warning.kind === 'valor_imposto')!.message).toMatch(/nota complementar/u);
    expect(value.allowed).toBe(true); // só avisa: quem decide é a pessoa e a autoridade
    expect((await env.service.preview(env.actor(), document.id, { text: 'Alterar a alíquota de ICMS para 12%' })).warnings.map((warning) => warning.kind)).toContain('valor_imposto');
    expect((await env.service.preview(env.actor(), document.id, { text: 'Trocar o CNPJ do destinatário informado na nota' })).warnings.map((warning) => warning.kind)).toContain('cadastro');
    expect((await env.service.preview(env.actor(), document.id, { text: 'Corrigir a data de saída da mercadoria' })).warnings.map((warning) => warning.kind)).toContain('data');
    const clean = await env.service.preview(env.actor(), document.id, { text: TEXT });
    expect(clean.warnings).toEqual([]);
    expect(clean.conditionOfUse).toEqual({ text: CCE_CONDITION_OF_USE.nfe.text, source: CCE_CONDITION_OF_USE.nfe.source, version: 'MOC 7.0' });
    expect(clean.conditionOfUse!.text).toMatch(/^A Carta de Correção é disciplinada pelo § 1º-A do art\. 7º do Convênio S\/N, de 15 de dezembro de 1970/u);
    expect(clean.forbidden.map((item) => item.id)).toEqual(['valores', 'cadastro', 'datas', 'exportacao', 'parcelas']);
    expect(clean.textLimits).toEqual({ min: 15, max: 1000 });
    // O aviso também volta no envio (a pessoa já viu e confirmou).
    const sent = await env.correct(document.id, { text: 'Corrigir o valor do item 1 de R$ 100,00 para R$ 90,00' });
    expect(sent.warnings.map((warning) => warning.kind)).toContain('valor_imposto');
  });
});

describe('F4-E2: CT-e e CT-e OS (evento 110110 com grupo/campo alterado)', () => {
  const change = { group: 'infCarga', field: 'proPred', value: 'Produto SINTETICO corrigido' };

  it('CT-e usa registerEvent (kind carta_correcao) com grupo, campo e valor; nunca a correctionLetter da NF-e', async () => {
    const env = setup();
    const document = await env.issue('cte');
    const result = await env.correct(document.id, { text: 'Correção SINTETICA do produto predominante da carga', changes: [change, { group: 'infCarga', field: 'xOutCat', value: 'Outras', itemNumber: 2 }] });
    expect(result.letter).toMatchObject({ sequence: 1, state: 'registrada', protocol: cceProtocol('cte', 1) });
    expect(result.letter.changes).toHaveLength(2);
    expect(env.provider.cceCalls).toHaveLength(1);
    const call = env.provider.cceCalls[0]!;
    expect(call).toMatchObject({ via: 'registerEvent', type: 'cte', kind: 'carta_correcao' });
    expect(call.idempotencyKey).toMatch(/^cce-[A-Za-z0-9]+-1-[0-9a-f]{16}$/u);
    expect(call.data).toEqual({
      xCorrecao: 'Correção SINTETICA do produto predominante da carga',
      infCorrecao: [
        { grupoAlterado: 'infCarga', campoAlterado: 'proPred', valorAlterado: 'Produto SINTETICO corrigido' },
        { grupoAlterado: 'infCarga', campoAlterado: 'xOutCat', valorAlterado: 'Outras', nroItemAlterado: 2 },
      ],
    });
    const preview = await env.service.preview(env.actor(), document.id);
    expect(preview).toMatchObject({ model: 'cte', requiresChanges: true, nextSequence: 2 });
    expect(preview.conditionOfUse!.text).toMatch(/^A Carta de Correção é disciplinada pelo Art\. 58-B do CONVÊNIO\/SINIEF 06\/89/u);
    expect(preview.conditionOfUse!.source).toMatch(/MOC CT-e 4\.00/u);
  });

  it('CT-e OS também; sem grupo/campo → 422 FISCAL_CCE_CHANGES_INVALID', async () => {
    const env = setup();
    const document = await env.issue('cteos');
    expect(codeOf(await failure(env.service.correct(env.actor(), document.id, { text: TEXT, previewHash: 'c'.repeat(64), idempotencyKey: 'chave-cce-sem-campos-1' })))).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(codeOf(await failure(env.correct(document.id, { changes: [] })))).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(codeOf(await failure(env.correct(document.id, { changes: [{ group: 'infCarga', field: 'x'.repeat(21), value: 'ok' }] })))).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(codeOf(await failure(env.correct(document.id, { changes: [{ group: 'infCarga', field: 'proPred', value: 'v'.repeat(501) }] })))).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect((await env.correct(document.id, { changes: [{ group: 'infServico', field: 'xDescServ', value: 'Serviço SINTETICO' }] })).letter.state).toBe('registrada');
    expect(env.provider.cceCalls).toHaveLength(1);
  });

  it('campo impedido pelo MOC CT-e 4.00 (item 13) → 422 FISCAL_CCE_FIELD_NOT_ALLOWED e nada é enviado', async () => {
    const env = setup();
    const cte = await env.issue('cte');
    const cteos = await env.issue('cteos');
    for (const blocked of [{ group: 'vPrest', field: 'vTPrest', value: '10.00' }, { group: 'ide', field: 'dhEmi', value: '2026-12-10T10:00:00-03:00' }, { group: 'ICMS00', field: 'vICMS', value: '1.00' }, { group: 'rem', field: 'CNPJ', value: '12345678000195' }]) {
      const error = await failure(env.correct(cte.id, { changes: [change, blocked] }));
      expect(codeOf(error), blocked.field).toBe('FISCAL_CCE_FIELD_NOT_ALLOWED');
      expect((error as FiscalCorrectionLetterError).statusCode).toBe(422);
      expect((error as FiscalCorrectionLetterError).details).toEqual({ group: blocked.group, field: blocked.field });
    }
    // O CT-e OS tem a lista do 13.2 (toma, sem rem/dest).
    expect(codeOf(await failure(env.correct(cteos.id, { changes: [{ group: 'toma', field: 'CNPJ', value: '12345678000195' }] })))).toBe('FISCAL_CCE_FIELD_NOT_ALLOWED');
    expect((await env.correct(cteos.id, { changes: [{ group: 'rem', field: 'CNPJ', value: '12345678000195' }] })).letter.state).toBe('registrada');
    expect(env.provider.cceCalls).toHaveLength(1);
  });

  it('NF-e com grupo/campo → 422 (a carta da NF-e é só o texto)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    expect(codeOf(await failure(env.service.correct(env.actor(), document.id, { text: TEXT, changes: [change], previewHash: 'd'.repeat(64), idempotencyKey: 'chave-cce-nfe-com-campos-1' })))).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(env.provider.cceCalls).toHaveLength(0);
  });
});

describe('F4-E2: idempotência', () => {
  it('repetir com a mesma chave não cria 2ª sequência (nem fala de novo com o emissor)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-repetida-1-sintetico' };
    const first = await env.service.correct(env.actor(), document.id, input);
    const second = await env.service.correct(env.actor(), document.id, input);
    expect(second.letter).toEqual(first.letter);
    expect(second.letter.sequence).toBe(1);
    expect(env.provider.cceCalls).toHaveLength(1);
    expect(env.events(document.id)).toHaveLength(1);
    expect(env.backend.memory.letters()).toHaveLength(1);
    // Outro perfil com a mesma chave e o mesmo pedido também recebe a mesma carta.
    expect((await env.service.correct(env.actor('administrador-1'), document.id, input)).letter.id).toBe(first.letter.id);
  });

  it('mesma chave com outro texto, ou em outra nota → 409 FISCAL_CCE_IDEMPOTENCY_CONFLICT', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const other = await env.issue('nfe');
    await env.correct(document.id, { text: letterText(1), idempotencyKey: 'chave-cce-conflito-1-sintetico' });
    const sameKeyOtherText = await failure(env.correct(document.id, { text: letterText(2), idempotencyKey: 'chave-cce-conflito-1-sintetico' }));
    expect(codeOf(sameKeyOtherText)).toBe('FISCAL_CCE_IDEMPOTENCY_CONFLICT');
    const otherDocument = await failure(env.correct(other.id, { text: letterText(1), idempotencyKey: 'chave-cce-conflito-1-sintetico' }));
    expect(codeOf(otherDocument)).toBe('FISCAL_CCE_IDEMPOTENCY_CONFLICT');
    expect(env.provider.cceCalls).toHaveLength(1);
  });

  it('texto igual ao de uma carta anterior, com chave nova → 409 FISCAL_CCE_DUPLICATE (o emissor devolveria a mesma carta)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    await env.correct(document.id, { text: letterText(1) });
    const error = await failure(env.correct(document.id, { text: letterText(1) }));
    expect(codeOf(error)).toBe('FISCAL_CCE_DUPLICATE');
    expect(env.provider.cceCalls).toHaveLength(1);
  });

  it('clique duplo (duas chamadas ao mesmo tempo, mesma chave): uma carta, um evento, mesma resposta', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-clique-duplo-sintetico' };
    const [a, b] = await Promise.all([env.service.correct(env.actor(), document.id, input), env.service.correct(env.actor(), document.id, input)]);
    expect(a.letter.id).toBe(b.letter.id);
    expect(a.letter.state).toBe('registrada');
    expect(env.backend.memory.letters()).toHaveLength(1);
    expect(env.events(document.id)).toHaveLength(1);
    expect(env.provider.authorityLetters.get(document.reference)).toHaveLength(1);
  });

  it('chave curta → 400 FISCAL_CCE_KEY_INVALID', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const error = await failure(env.service.correct(env.actor(), document.id, { text: TEXT, previewHash: 'e'.repeat(64), idempotencyKey: 'curta' }));
    expect(codeOf(error)).toBe('FISCAL_CCE_KEY_INVALID');
    expect((error as FiscalCorrectionLetterError).statusCode).toBe(400);
  });
});

describe('F4-E2: só nota autorizada e "registrada" só com a prova do evento', () => {
  it('nota rejeitada, em processamento, cancelada ou em cancelamento → 409 FISCAL_CCE_NOT_ALLOWED', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome();
    const rejected = (await env.issuance.issue(env.actor(), {
      origin: { kind: 'manual', id: 'origem-rejeitada' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: 'chave-emissao-e2-rejeitada',
    })).document;
    env.provider.issueScript = () => outcome('processando');
    const processing = (await env.issuance.issue(env.actor(), {
      origin: { kind: 'manual', id: 'origem-processando' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: 'chave-emissao-e2-processando',
    })).document;
    const cancelled = await env.issue('nfe');
    const cancellation = new FiscalCancellationService({ backend: env.documents, providers: env.providers, clock: env.clock });
    env.provider.cancelScript = (_reference, type) => cancelRegistered(type);
    const preview = await cancellation.preview(env.actor(), cancelled.id);
    await cancellation.cancel(env.actor(), cancelled.id, { justification: 'Pedido SINTETICO cancelado a pedido do cliente', previewHash: preview.previewHash, idempotencyKey: 'chave-cancelamento-e2-1' });
    for (const document of [rejected, processing, cancelled]) {
      const error = await failure(env.correct(document.id));
      expect(codeOf(error), document.status).toBe('FISCAL_CCE_NOT_ALLOWED');
      expect((error as FiscalCorrectionLetterError).statusCode).toBe(409);
    }
    expect(env.provider.cceCalls).toHaveLength(0);
  });

  it('2xx sem protocolo do evento, protocolo de outro tamanho ou "processando": carta pendente, sem evento na linha do tempo', async () => {
    const env = setup();
    for (const [script, label] of [
      [() => cceWithoutProtocol(), 'sem protocolo'],
      [() => cceRegistered('nfe', 1, { protocol: '81234567890123' }), 'protocolo de 14 dígitos'],
      [() => cceProcessing(), 'processando'],
    ] as const) {
      const fresh = await env.issue('nfe');
      env.provider.cceScript = script;
      const result = await env.correct(fresh.id, { idempotencyKey: `chave-cce-pendente-${label.replace(/\W/gu, '')}-1` });
      expect(result.letter, label).toMatchObject({ state: 'pendente', protocol: null, registeredAt: null });
      expect(result.message, label).toMatch(/só conta como registrada com esse protocolo/u);
      expect(env.events(fresh.id), label).toEqual([]);
    }
  });

  it('a mesma chave volta a perguntar ao emissor e, com a prova, a carta fica registrada (uma só vez)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-retomada-1-sintetico' };
    env.provider.cceScript = () => cceWithoutProtocol();
    const pending = await env.service.correct(env.actor(), document.id, input);
    expect(pending.letter.state).toBe('pendente');
    // Outra carta nova enquanto a primeira está pendente: 409 (uma por vez).
    expect(codeOf(await failure(env.correct(document.id, { text: letterText(2) })))).toBe('FISCAL_CCE_PENDING');
    env.provider.cceScript = () => undefined;
    const done = await env.service.correct(env.actor(), document.id, input);
    expect(done.letter).toMatchObject({ id: pending.letter.id, sequence: 1, state: 'registrada', protocol: cceProtocol('nfe', 1) });
    expect(env.events(document.id)).toHaveLength(1);
    expect(env.backend.memory.letters()).toHaveLength(1);
    // Depois de registrada, a próxima segue a numeração (2).
    expect((await env.correct(document.id, { text: letterText(2) })).letter.sequence).toBe(2);
  });

  it('chave perdida: o mesmo pedido com chave nova retoma a carta pendente (não cria outra nem trava a nota)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceWithoutProtocol();
    const pending = await env.correct(document.id, { idempotencyKey: 'chave-cce-perdida-1-sintetico' });
    expect(pending.letter.state).toBe('pendente');
    env.provider.cceScript = () => undefined;
    // Outro texto com a carta pendente → 409; o MESMO texto com chave nova → retoma a pendente.
    expect(codeOf(await failure(env.correct(document.id, { text: letterText(2) })))).toBe('FISCAL_CCE_PENDING');
    const resumed = await env.correct(document.id, { idempotencyKey: 'chave-cce-perdida-2-sintetico' });
    expect(resumed.letter).toMatchObject({ id: pending.letter.id, sequence: 1, state: 'registrada', protocol: cceProtocol('nfe', 1) });
    expect(env.backend.memory.letters()).toHaveLength(1);
    expect(env.events(document.id)).toHaveLength(1);
    expect(env.provider.authorityLetters.get(document.reference)).toHaveLength(1);
  });

  it('recusa da autoridade: carta rejeitada (422), nada na linha do tempo e a sequência fica livre para a próxima', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceRejected();
    const error = await failure(env.correct(document.id, { text: letterText(1), idempotencyKey: 'chave-cce-recusada-1-sintetico' }));
    expect(codeOf(error)).toBe('FISCAL_CCE_REJECTED');
    expect((error as FiscalCorrectionLetterError).statusCode).toBe(422);
    expect((error as FiscalCorrectionLetterError).details).toMatchObject({ authorityCode: '594' });
    expect(env.backend.memory.letters().map((letter) => [letter.sequence, letter.state, letter.rejection?.code])).toEqual([[1, 'rejeitada', '594']]);
    expect(env.events(document.id)).toEqual([]);
    // A mesma chave devolve o mesmo resultado sem falar de novo com o emissor.
    const preview = await env.service.preview(env.actor(), document.id, { text: letterText(1) });
    expect(codeOf(await failure(env.service.correct(env.actor(), document.id, { text: letterText(1), previewHash: preview.previewHash, idempotencyKey: 'chave-cce-recusada-1-sintetico' })))).toBe('FISCAL_CCE_REJECTED');
    expect(env.provider.cceCalls).toHaveLength(1);
    // Carta nova (outro texto, chave nova) ocupa o número 1 de novo.
    env.provider.cceScript = () => undefined;
    expect((await env.correct(document.id, { text: letterText(2) })).letter.sequence).toBe(1);
  });

  it('erro que NÃO chegou ao emissor: carta não enviada (503) e a mesma chave pode tentar de novo', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-nao-saiu-1-sintetico' };
    const error = await failure(env.service.correct(env.actor(), document.id, input));
    expect(codeOf(error)).toBe('FISCAL_CCE_NOT_SENT');
    expect((error as FiscalCorrectionLetterError).statusCode).toBe(503);
    expect(env.backend.memory.letters().map((letter) => letter.state)).toEqual(['nao_enviada']);
    expect(env.events(document.id)).toEqual([]);
    env.provider.cceScript = () => undefined;
    const retried = await env.service.correct(env.actor(), document.id, { ...input, previewHash: (await env.service.preview(env.actor(), document.id, { text: TEXT })).previewHash });
    expect(retried.letter).toMatchObject({ sequence: 1, state: 'registrada' });
    expect(env.backend.memory.letters()).toHaveLength(1);
  });

  it('erro que PODE ter chegado (tempo esgotado): carta pendente; a repetição com a mesma chave resolve', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    const input = { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-timeout-1-sintetico' };
    expect((await env.service.correct(env.actor(), document.id, input)).letter.state).toBe('pendente');
    env.provider.cceScript = () => undefined;
    expect((await env.service.correct(env.actor(), document.id, input)).letter.state).toBe('registrada');
  });

  it('emissor que não declara carta de correção → 409 FISCAL_CCE_CAPABILITY_UNAVAILABLE e nada fica gravado', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.declareCce = false;
    const error = await failure(env.correct(document.id));
    expect(codeOf(error)).toBe('FISCAL_CCE_CAPABILITY_UNAVAILABLE');
    expect(env.backend.memory.letters()).toEqual([]);
    expect(env.provider.cceCalls).toHaveLength(0);
  });
});

describe('F4-E2: confirmação vinculada, arquivo da G1, trilha e "só os seus"', () => {
  it('previewHash de outra nota, de outro texto ou velho (carta nova registrada depois) → 409 FISCAL_CCE_PREVIEW_STALE', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const other = await env.issue('nfe');
    const otherPreview = await env.service.preview(env.actor(), other.id, { text: TEXT });
    expect(codeOf(await failure(env.service.correct(env.actor(), document.id, { text: TEXT, previewHash: otherPreview.previewHash, idempotencyKey: 'chave-cce-previa-1-sintetico' })))).toBe('FISCAL_CCE_PREVIEW_STALE');
    const preview = await env.service.preview(env.actor(), document.id, { text: TEXT });
    expect(codeOf(await failure(env.service.correct(env.actor(), document.id, { text: `${TEXT} (outro texto)`, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-previa-2-sintetico' })))).toBe('FISCAL_CCE_PREVIEW_STALE');
    await env.correct(document.id, { text: letterText(1) });
    expect(codeOf(await failure(env.service.correct(env.actor(), document.id, { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-previa-3-sintetico' })))).toBe('FISCAL_CCE_PREVIEW_STALE');
    expect(codeOf(await failure(env.service.correct(env.actor(), document.id, { text: TEXT, previewHash: 'não-é-hash', idempotencyKey: 'chave-cce-previa-4-sintetico' })))).toBe('FISCAL_CCE_PREVIEW_STALE');
    expect(env.provider.cceCalls).toHaveLength(1);
  });

  it('XML do evento baixado do provedor que emitiu e guardado pela G1 (xml_evento, com o evento da linha do tempo)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const result = await env.correct(document.id, { text: letterText(1) });
    expect(result.archived).toBe(true);
    expect(env.provider.xmlCalls).toEqual([{ reference: document.reference, event: { kind: 'carta_correcao', sequence: 1 } }]);
    const event = env.events(document.id)[0]!;
    expect(env.stored).toEqual([{ documentId: document.id, kind: 'xml_evento', eventId: event.id, source: 'open_notas_br', bytes: expect.any(Number) }]);
    expect(env.forDocumentCalls.every((call) => call.providerId === 'open_notas_br' && call.environment === 'simulacao')).toBe(true);
  });

  it('XML que não pôde ser guardado agora não desfaz a carta (a rotina de arquivo tenta de novo)', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.archive.failNext = true;
    const result = await env.correct(document.id, { text: letterText(1) });
    expect(result.letter.state).toBe('registrada');
    expect(result.archived).toBe(false);
    expect(env.logged).toEqual([expect.objectContaining({ event: 'fiscal.cce.archive_failed', documentId: document.id })]);
    // Sem o XML do emissor também (download falhou): carta igualmente registrada.
    const second = await env.issue('nfe');
    env.provider.xmlScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    env.archive.failNext = false;
    const result2 = await env.correct(second.id, { text: letterText(1) });
    expect(result2).toMatchObject({ archived: false, letter: { state: 'registrada' } });
  });

  it('trilha fiscal.cce.request e fiscal.cce.result na mesma operação, sem texto nem chave em claro', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    await env.correct(document.id, { text: TEXT, idempotencyKey: 'chave-cce-trilha-1-sintetico-segredo' });
    const actions = env.audits.map((event) => event.action);
    expect(actions).toEqual(expect.arrayContaining(['fiscal.cce.request', 'fiscal.cce.result']));
    const body = JSON.stringify(env.audits.filter((event) => event.action.startsWith('fiscal.cce.')));
    expect(body).not.toContain('chave-cce-trilha-1-sintetico-segredo');
    expect(body).not.toContain('Rua SINTETICA');
    expect(env.audits.find((event) => event.action === 'fiscal.cce.result')).toMatchObject({ recordId: document.id, after: { sequence: 1, state: 'registrada', protocol: cceProtocol('nfe', 1) } });
  });

  it('só os seus: nota de outro vendedor → 404 FISCAL_DOCUMENT_NOT_FOUND; o dono da operação e quem vê tudo seguem', async () => {
    const env = setup();
    const mine = await env.issue('nfe', { originId: 'origem-de-outro' });
    const vendedor1 = env.actor('vendedor-1', true);
    expect(codeOf(await failure(env.service.preview(vendedor1, mine.id, { text: TEXT })))).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect(codeOf(await failure(env.correct(mine.id, { who: vendedor1 })))).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect(env.provider.cceCalls).toHaveLength(0);
    expect((await env.correct(mine.id, { who: env.actor('vendedor-2', true) })).letter.state).toBe('registrada');
    expect(codeOf(await failure(env.service.preview(env.actor(), 'não-é-uuid')))).toBe('FISCAL_DOCUMENT_NOT_FOUND');
  });

  it('emissor não conectado: o erro do roteador sobe e nada fica gravado', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const service = new FiscalCorrectionLetterService({ backend: env.backend, providers: fakeResolver(env.provider, 'simulacao', { notConnected: true }), clock: env.clock });
    const preview = await service.preview(env.actor(), document.id, { text: TEXT });
    const error = await failure(service.correct(env.actor(), document.id, { text: TEXT, previewHash: preview.previewHash, idempotencyKey: 'chave-cce-sem-emissor-1' }));
    expect((error as ProviderError).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(env.backend.memory.letters()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * FIX-DS-B (item 4, PEND-75): rotina de reconsulta da carta de correção pendente (reconcilePending)
 * ---------------------------------------------------------------------------------------------- */

/** XML SINTETICO do evento da CC-e como a autoridade devolve (procEventoNFe → retEvento com cStat 135 e nProt). */
function cceEventXml(type: FiscalDocumentType, seq: number, cStat = '135'): Uint8Array {
  return new Uint8Array(Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><procEventoNFe versao="1.00"><evento versao="1.00"><infEvento Id="ID110110SINTETICO">`
    + `<tpAmb>2</tpAmb><tpEvento>110110</tpEvento><nSeqEvento>${seq}</nSeqEvento></infEvento></evento><retEvento versao="1.00"><infEvento><tpAmb>2</tpAmb>`
    + `<cStat>${cStat}</cStat><xMotivo>Evento registrado SINTETICO</xMotivo><tpEvento>110110</tpEvento><nSeqEvento>${seq}</nSeqEvento>`
    + `<dhRegEvento>2026-12-10T13:30:00-03:00</dhRegEvento><nProt>${cceProtocol(type, seq)}</nProt></infEvento></retEvento></procEventoNFe>`, 'utf8'));
}

describe('FIX-DS-B (item 4, PEND-75): rotina de reconsulta da carta de correção pendente', () => {
  const systemAudits: Array<{ scope: unknown; action: string; recordId: string }> = [];
  const audit = async (scope: unknown, event: FiscalAuditEventInput) => { systemAudits.push({ scope, action: event.action, recordId: event.recordId }); };

  it('pendente há mais de 2 min: consulta o XML do evento no emissor; com a prova → registrada SEM reenviar, evento na linha do tempo e XML guardado', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceProcessing();
    const first = await env.correct(document.id);
    expect(first.letter.state).toBe('pendente');
    env.advance(3 * 60_000);
    env.provider.xmlScript = (_reference, event) => (event?.kind === 'carta_correcao' && event.sequence === 1 ? cceEventXml('nfe', 1) : new ProviderError('FISCAL_PROVIDER_REJECTED'));
    systemAudits.length = 0;
    const report = await env.service.reconcilePending(SCOPE, { audit });
    expect(report).toMatchObject({ processed: 1, concluded: 1, failed: 0 });
    const letter = env.backend.memory.letters()[0]!;
    expect(letter).toMatchObject({ state: 'registrada', protocol: cceProtocol('nfe', 1), providerSequence: 1 });
    expect(env.provider.cceCalls).toHaveLength(1);
    expect(env.events(document.id).map((event) => [event.result, event.protocol])).toEqual([['registrado', cceProtocol('nfe', 1)]]);
    expect(env.stored).toEqual([expect.objectContaining({ documentId: document.id, kind: 'xml_evento', eventId: letter.eventId })]);
    expect(systemAudits).toEqual([{ scope: SCOPE, action: 'fiscal.cce.result', recordId: document.id }]);
  });

  it('o emissor não tem o XML da carta (a autoridade não a registrou) → reenvia o MESMO pedido com a mesma chave do evento e conclui', async () => {
    const env = setup();
    const document = await env.issue('cte');
    env.provider.cceScript = () => cceWithoutProtocol();
    const changes = [{ group: 'ide', field: 'xObs', value: 'Observação SINTETICA corrigida' }];
    await env.correct(document.id, { changes });
    env.advance(5 * 60_000);
    env.provider.xmlScript = () => new ProviderError('FISCAL_PROVIDER_REJECTED');
    env.provider.cceScript = () => undefined;
    const report = await env.service.reconcilePending(SCOPE, { audit });
    expect(report).toMatchObject({ processed: 1, concluded: 1 });
    expect(env.backend.memory.letters()[0]).toMatchObject({ state: 'registrada', protocol: cceProtocol('cte', 1) });
    expect(env.provider.cceCalls).toHaveLength(2);
    expect(env.provider.cceCalls[1]!.idempotencyKey).toBe(env.provider.cceCalls[0]!.idempotencyKey);
  });

  it('consulta que falha na rede deixa a carta pendente (nada de reenviar na dúvida); XML de outro evento ou sem cStat 135 não é prova', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceProcessing();
    await env.correct(document.id);
    env.advance(5 * 60_000);
    env.provider.xmlScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    expect(await env.service.reconcilePending(SCOPE, { audit })).toMatchObject({ processed: 1, concluded: 0, failed: 0 });
    env.provider.xmlScript = () => cceEventXml('nfe', 1, '573');
    expect(await env.service.reconcilePending(SCOPE, { audit })).toMatchObject({ processed: 1, concluded: 0 });
    expect(env.backend.memory.letters()[0]!.state).toBe('pendente');
    expect(env.provider.cceCalls).toHaveLength(1);
  });

  it('carta recente (menos de 2 min) fica para a próxima rodada; recusa no reenvio → rejeitada', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    env.provider.cceScript = () => cceProcessing();
    await env.correct(document.id);
    env.provider.xmlScript = () => new ProviderError('FISCAL_PROVIDER_REJECTED');
    expect(await env.service.reconcilePending(SCOPE, { audit })).toMatchObject({ processed: 0 });
    env.advance(5 * 60_000);
    env.provider.cceScript = () => cceRejected();
    expect(await env.service.reconcilePending(SCOPE, { audit })).toMatchObject({ processed: 1, concluded: 1 });
    expect(env.backend.memory.letters()[0]).toMatchObject({ state: 'rejeitada', rejection: { code: '594' } });
  });
});
