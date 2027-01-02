import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { dhEmiFor } from '../api/src/fiscal/dh-emi.js';
import { contingencyFromOutcome, resendBody, sameReferenceResendReason } from '../api/src/fiscal/events/contingency.js';
import { FiscalIssuanceService, fiscalReference, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FocusProviderAdapter, type FocusNfeDocumentInput } from '../api/src/fiscal/providers/focus/index.js';
import { ProviderError, mapProviderStatus } from '../api/src/fiscal/providers/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { OpenNotasV2Error } from '../api/src/fiscal/providers/open-notas/v2/errors-v2.js';
import { FOCUS_SIMULATOR_DEFAULT_TOKEN, startFocusNfeSimulator, type FocusNfeSimulator } from '../scripts/simuladores/focus-nfe-simulador.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import {
  FakeFiscalProvider,
  SINTETICO_CONNECTION_REF,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  outcome,
  syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalDocumentComposer, FiscalDocumentType, FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';
import type { FiscalProviderClientV2, ProviderContext, ProviderDocument } from '../api/src/fiscal/providers/index.js';

/*
 * F4-E5 (REQ-F4-011, REQ-F4-031; adendo DEC-69: REQ-F4-119): contingência e situação incerta — só a do emissor/SEFAZ.
 *   - `em_contingencia` só quando o emissor INFORMA (o DZ23 não cria contingência própria); a reconsulta acompanha até a
 *     autorização normal e a linha do tempo grava a entrada e a saída (evento `contingencia`);
 *   - situação incerta sai por reconsulta: "existe" → o estado do emissor, sem reenviar; "não existe" (pela mesma conexão
 *     do envio, A-02 + FIX-DS-D) → `erro_envio`, e a reemissão usa a MESMA referência e o MESMO corpo (o emissor
 *     deduplica; nunca referência nova sem consulta);
 *   - os dois simuladores (open_notas_br 4680 e Focus 4670) reproduzem a contingência e a incerteza testadas aqui.
 * Sem banco, sem rede real. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const ORIGIN = '55555555-5555-4555-8555-555555555555';
let seq = 0;
const key = () => `chave-e5-contingencia-${++seq}-sintetico`;

function setup() {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const resolver = fakeResolver(provider);
  const composer = fakeComposer();
  const quota = fakeQuota();
  const service = new FiscalIssuanceService({
    backend, origins: fakeOrigins(), composer, calculations: calculations(), providers: resolver, quota, clock: { now: () => new Date(now.getTime()) },
    requestVault: syntheticRequestVault(),
  });
  const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, requestId: 'req-e5', audit: async () => undefined });
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const recheck = async () => { advance(61 * 60_000); return service.recheckDue(SCOPE, { audit: async () => undefined }); };
  const issue = (type: FiscalDocumentType = 'nfe', previewHash = composer.previewHash()) => service.issue(actor(), {
    origin: { kind: 'manual', id: ORIGIN }, type, establishmentId: SINTETICO_EST, previewHash, idempotencyKey: key(),
  });
  return { backend, provider, resolver, composer, quota, service, actor, advance, recheck, issue };
}

const contingencyOutcome = (block: Record<string, unknown> | null = { modalidade: 'offline', dhCont: '2026-12-10T12:00:00-03:00', xJust: 'SEFAZ fora do ar (SINTETICO)' }) =>
  outcome('em_contingencia', { providerStatus: 'em_contingencia', raw: { estado: 'em_contingencia', ...(block ? { contingencia: block } : {}), marca: 'SINTETICO' } });

const notFound = () => outcome('erro_envio', {
  providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'O emissor não tem documento com esta referência (SINTETICO).' },
});

const notReceivedByAuthority = () => outcome('erro_envio', {
  providerStatus: 'erro_envio', httpStatus: 200,
  rejection: { code: 'NAO_RECEBIDO_PELA_AUTORIDADE', message: 'A autoridade não recebeu o documento (SINTETICO).' },
  raw: { estado: 'erro_envio', erro: { codigo: 'NAO_RECEBIDO_PELA_AUTORIDADE', mensagem: 'reenvie com a mesma referência', reenvio_mesma_referencia: true } },
});

describe('F4-E5: contingência informada pelo emissor', () => {
  it('provedor informa contingência → em_contingencia e depois autorizada', async () => {
    const env = setup();
    env.provider.issueScript = () => contingencyOutcome();
    const { document } = await env.issue('nfce');
    expect(document.status).toBe('em_contingencia');
    // A rotina reconsulta: enquanto o emissor diz contingência, nada muda e nada é registrado de novo.
    env.provider.consultScript = () => contingencyOutcome();
    await env.recheck();
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type);
    await env.recheck();
    const after = await env.service.get(env.actor(), document.id);
    expect(after.status).toBe('autorizada');
    const contingency = after.timeline.filter((event) => event.kind === 'contingencia');
    expect(contingency).toHaveLength(2);
    expect(contingency[0]).toMatchObject({ result: 'registrado', statusBefore: 'enviando', statusAfter: 'em_contingencia' });
    expect(contingency[0]!.message).toContain('offline');
    expect(contingency[0]!.message).toContain('SEFAZ fora do ar (SINTETICO)');
    expect(contingency[1]).toMatchObject({ result: 'sucesso', statusBefore: 'em_contingencia', statusAfter: 'autorizada' });
    expect(env.provider.issued).toHaveLength(1);
    expect(env.provider.consulted.every((call) => call.reference === document.reference)).toBe(true);
  });

  it('sem informação do provedor nunca vira contingência', async () => {
    // Estado que não é contingência nunca traz informação de contingência, mesmo com o bloco no corpo.
    expect(contingencyFromOutcome(authorizedOutcome('nfce', 1, { raw: { estado: 'autorizado', contingencia: { modalidade: 'offline' } } }))).toBeNull();
    expect(contingencyFromOutcome(outcome('processando'))).toBeNull();
    // A Focus só diz contingência com a marca explícita da NFC-e offline (documentação oficial); sem ela, é autorização.
    const focusNfce = { status: 'autorizado', status_sefaz: '100', chave_nfe: 'NFe', protocolo: '935260000000001' };
    expect(mapProviderStatus('focus_nfe', 'nfce', { ...focusNfce, contingencia_offline: false }, 200, 'simulacao').status).not.toBe('em_contingencia');
    expect(mapProviderStatus('focus_nfe', 'nfe', { ...focusNfce, contingencia_offline: true }, 200, 'simulacao').status).not.toBe('em_contingencia');
    expect(mapProviderStatus('focus_nfe', 'nfce', { ...focusNfce, contingencia_offline: true, contingencia_offline_efetivada: false }, 200, 'simulacao').status)
      .toBe('em_contingencia');

    // Timeout, conexão caída, processando e falha do emissor: incerta/processando — nunca contingência inventada.
    for (const script of [() => new ProviderError('FISCAL_PROVIDER_TIMEOUT'), () => new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST'), () => outcome('processando')]) {
      const env = setup();
      env.provider.issueScript = script;
      const { document } = await env.issue('nfce');
      expect(document.status).not.toBe('em_contingencia');
      env.provider.consultScript = () => outcome('processando');
      await env.recheck();
      const after = await env.service.get(env.actor(), document.id);
      expect(after.status).not.toBe('em_contingencia');
      expect(after.timeline.some((event) => event.kind === 'contingencia')).toBe(false);
    }
  });

  it('contingência sem o bloco da modalidade: registra a entrada dizendo que o emissor não informou a modalidade', async () => {
    const env = setup();
    env.provider.issueScript = () => contingencyOutcome(null);
    const { document } = await env.issue('mdfe');
    const after = await env.service.get(env.actor(), document.id);
    expect(after.status).toBe('em_contingencia');
    expect(contingencyFromOutcome(contingencyOutcome(null))).toEqual({ mode: null, enteredAt: null, reason: null });
    expect(after.timeline.find((event) => event.kind === 'contingencia')!.message).toContain('modalidade não informada');
  });
});

describe('F4-E5: saída da situação incerta', () => {
  it('incerta + não existe no provedor → reenvio com a mesma referência', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.issue();
    expect(document.status).toBe('situacao_incerta');
    env.provider.consultScript = () => notFound();
    await env.recheck();
    const lost = await env.service.get(env.actor(), document.id);
    expect(lost.status).toBe('erro_envio');
    expect(sameReferenceResendReason(lost)).toBe('nao_localizada');

    env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const again = await env.issue();
    expect(again.document).toMatchObject({ id: document.id, attempt: 1, reference: document.reference, replacesReference: null, status: 'autorizada' });
    expect(env.provider.issued.map((call) => call.reference)).toEqual([document.reference, document.reference]);
    // O MESMO corpo da 1ª transmissão (o emissor deduplica por referência e corpo).
    expect(env.provider.issued[1]!.document).toEqual(env.provider.issued[0]!.document);
    expect(env.provider.issued[1]!.replacesReference).toBeNull();
    const timeline = (await env.service.get(env.actor(), document.id)).timeline;
    expect(timeline.find((event) => event.kind === 'reenvio')).toMatchObject({ statusBefore: 'erro_envio', statusAfter: 'enviando', result: 'processando' });
    // A cota voltou no "não existe" e foi gasta de novo no reenvio.
    expect(env.quota.consumed).toBe(2);
    expect(env.quota.refunded).toBe(1);
  });

  describe('hora do cupom no reenvio (NT 2026.002 v1.11, B09-40, rejeição 704: até 5 minutos de atraso)', () => {
    /** Documento interno com a hora da composição, como o compositor de verdade grava; fuso de Goiás (-03:00). */
    const comHora = (env: ReturnType<typeof setup>) => {
      const compose = env.composer.compose.bind(env.composer);
      env.composer.compose = async (tx, input) => {
        const made = await compose(tx, input);
        return { ...made, document: { ...made.document, identificacao: { dhEmi: dhEmiFor(input.knownAt, 'America/Sao_Paulo'), presenca: 'presencial' } } };
      };
      return env;
    };
    const horaDe = (call: { document: unknown }) => (call.document as { identificacao: { dhEmi: string } }).identificacao.dhEmi;
    /** Resposta perdida, e a consulta diz que o emissor não tem a nota. */
    const perdida = async (type: FiscalDocumentType) => {
      const env = comHora(setup());
      env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
      const { document } = await env.issue(type);
      env.provider.consultScript = () => notFound();
      await env.recheck();
      return { env, document };
    };

    it('NFC-e: mesma referência, mesmo conteúdo e a hora do reenvio', async () => {
      const { env, document } = await perdida('nfce');
      env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
      const again = await env.issue('nfce');
      expect(again.document).toMatchObject({ id: document.id, reference: document.reference, attempt: 1, status: 'autorizada' });
      const [first, second] = env.provider.issued;
      expect(horaDe(first!)).toBe('2026-12-10T12:00:00-03:00');
      expect(horaDe(second!)).toBe('2026-12-10T13:01:00-03:00');
      expect({ ...second!.document, identificacao: null }).toEqual({ ...first!.document, identificacao: null });
      expect((second!.document as { identificacao: { presenca: string } }).identificacao.presenca).toBe('presencial');
    });

    it('em todo segundo de espera, o cupom chega com folga de 1 minuto no limite de 5, e o que ainda está dentro dela não muda', () => {
      const primeiro = Date.parse('2026-12-10T12:00:00-03:00');
      const body = { identificacao: { dhEmi: '2026-12-10T12:00:00-03:00' } };
      for (let segundos = 0; segundos <= 600; segundos += 1) {
        const agora = new Date(primeiro + segundos * 1000);
        const enviado = resendBody('nfce', body, agora, '2027-01-01') as typeof body;
        expect(agora.getTime() - Date.parse(enviado.identificacao.dhEmi), `${segundos} s`).toBe(segundos <= 240 ? segundos * 1000 : 0);
      }
    });

    it('NF-e: a regra não a alcança, e o corpo vai igual ao da primeira transmissão', async () => {
      const { env } = await perdida('nfe');
      env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
      await env.issue('nfe');
      expect(env.provider.issued[1]!.document).toEqual(env.provider.issued[0]!.document);
    });

    it('resposta perdida: antes da consulta nada é reenviado', async () => {
      const env = comHora(setup());
      env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
      await env.issue('nfce');
      env.advance(10 * 60_000);
      await expect(env.issue('nfce')).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED' });
      expect(env.provider.issued).toHaveLength(1);
    });

    it('o primeiro envio chegou atrasado e o emissor já tem a referência: fica incerta, consulta, e sai um cupom só', async () => {
      const { env, document } = await perdida('nfce');
      env.provider.issueScript = () => new OpenNotasV2Error('IDEMPOTENCIA_CONFLITO');
      const again = await env.issue('nfce');
      expect(again.document).toMatchObject({ id: document.id, reference: document.reference, status: 'situacao_incerta' });
      env.provider.consultScript = (_reference, type) => authorizedOutcome(type);
      await env.recheck();
      expect((await env.service.get(env.actor(), document.id)).status).toBe('autorizada');
      await expect(env.issue('nfce')).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED' });
      expect(new Set(env.provider.issued.map((call) => call.reference)).size).toBe(1);
    });
  });

  it('"a autoridade não recebeu, reenvie com a mesma referência" do emissor → o mesmo reenvio, pela tentativa nova da tela', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
    const { document } = await env.issue('cte');
    env.provider.consultScript = () => notReceivedByAuthority();
    await env.recheck();
    expect((await env.service.get(env.actor(), document.id)).status).toBe('erro_envio');
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const again = await env.service.retryAfterRejection(env.actor(), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect(again.document).toMatchObject({ id: document.id, reference: document.reference, attempt: 1, status: 'autorizada' });
  });

  it('não saiu por outro motivo, ou a operação mudou depois → tentativa nova com referência nova (substitui_referencia)', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.issue();
    env.provider.consultScript = () => notFound();
    await env.recheck();
    env.composer.state.version = 2;
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const again = await env.issue();
    expect(again.document).toMatchObject({ attempt: 2, replacesReference: document.reference, status: 'autorizada' });
    expect(again.document.reference).not.toBe(document.reference);

    const other = setup();
    other.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const unreached = await other.issue();
    expect(unreached.document.status).toBe('erro_envio');
    expect(sameReferenceResendReason(unreached.document)).toBeNull();
  });

  it('incerta + existe → estado do provedor, sem reenviar', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.issue();
    env.provider.consultScript = () => outcome('processando');
    await env.recheck();
    expect((await env.service.get(env.actor(), document.id)).status).toBe('processando');
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type);
    await env.recheck();
    const after = await env.service.get(env.actor(), document.id);
    expect(after.status).toBe('autorizada');
    expect(env.provider.issued).toHaveLength(1);
    expect(after.timeline.some((event) => event.kind === 'reenvio')).toBe(false);
    await expect(env.issue()).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED' });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('reenvio pela mesma referência só pela MESMA conexão do envio; outra conta → tentativa nova', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.issue();
    env.provider.consultScript = () => notFound();
    await env.recheck();
    env.resolver.connectionRef = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210';
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const again = await env.issue();
    expect(again.document.attempt).toBe(2);
    expect(again.document.reference).not.toBe(document.reference);
    env.resolver.connectionRef = SINTETICO_CONNECTION_REF;
  });
});


describe('F4-E5: o corpo guardado para o reenvio é dado pessoal — cifrado, nunca devolvido, apagado ao sair da incerteza', () => {
  const CPF = '52998224725';
  function withPersonalData() {
    const env = setup();
    const base = env.composer;
    const composer: FiscalDocumentComposer = {
      async compose(tx, input) {
        const composed = await base.compose(tx, input);
        return { ...composed, document: { ...composed.document, destinatario: { CPF, xNome: 'Pessoa SINTETICA' }, condutor: { CPF } } };
      },
    };
    const logs: unknown[] = [];
    const audits: unknown[] = [];
    let now = new Date('2026-12-10T15:00:00.000Z');
    const vault = syntheticRequestVault();
    const service = new FiscalIssuanceService({
      backend: env.backend, origins: fakeOrigins(), composer, calculations: calculations(), providers: env.resolver, quota: env.quota,
      clock: { now: () => new Date(now.getTime()) }, requestVault: vault, logger: { error: (payload) => { logs.push(payload); } },
    });
    const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async (event) => { audits.push(event); } });
    const recheck = async () => { now = new Date(now.getTime() + 61 * 60_000); return service.recheckDue(SCOPE, { audit: async (_scope, event) => { audits.push(event); } }); };
    const issue = (previewHash = base.previewHash()) => service.issue(actor(), {
      origin: { kind: 'manual', id: ORIGIN }, type: 'mdfe', establishmentId: SINTETICO_EST, previewHash, idempotencyKey: key(),
    });
    return { env, service, actor, recheck, issue, logs, audits, vault };
  }

  it('o corpo não sai em leitura, lista, linha do tempo, trilha, log ou chamada registrada; no repositório só o envelope cifrado', async () => {
    const h = withPersonalData();
    h.env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await h.issue();
    expect(h.env.provider.issued[0]!.document).toMatchObject({ condutor: { CPF } });
    const view = await h.service.get(h.actor(), document.id);
    const list = await h.service.list(h.actor(), {});
    const repository = h.env.backend.repository;
    const row = await repository.findById(undefined, SCOPE, document.id);
    const listed = await repository.list(undefined, SCOPE, {});
    const everything = JSON.stringify({
      document, view, list, row, listed, events: await repository.listEvents(undefined, SCOPE, document.id), audits: h.audits, logs: h.logs,
      memory: h.env.backend.memory.documents(), calls: h.env.backend.memory.providerCalls(),
    });
    expect(everything).not.toContain(CPF);
    expect(everything).not.toContain('providerRequest"');
    expect(row).not.toHaveProperty('providerRequest');
    const sealed = await repository.findProviderRequest(undefined, SCOPE, document.id);
    expect(sealed).toMatchObject({ algorithm: 'AES-256-GCM', keyId: 'fiscal-provider-request-v1' });
    expect(JSON.stringify(sealed)).not.toContain(CPF);
    // Só abre na MESMA empresa e na MESMA nota (contexto amarrado no AAD).
    expect(h.vault.open(SCOPE, document.id, sealed!)).toMatchObject({ condutor: { CPF } });
    expect(h.vault.open({ ...SCOPE, companyId: 'outra-empresa' }, document.id, sealed!)).toBeNull();
    expect(h.vault.open(SCOPE, '99999999-9999-4999-8999-999999999999', sealed!)).toBeNull();
  });

  it('retenção: autorizada, rejeitada ou "não saiu" comum apagam o corpo na mesma gravação; o "não tenho" do emissor o mantém até o reenvio', async () => {
    const authorized = withPersonalData();
    authorized.env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const ok = await authorized.issue();
    expect(await authorized.env.backend.repository.findProviderRequest(undefined, SCOPE, ok.document.id)).toBeNull();

    const rejected = withPersonalData();
    rejected.env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const doc = (await rejected.issue()).document;
    rejected.env.provider.consultScript = () => outcome('rejeitada', { providerStatus: 'rejeitado', rejection: { code: '999', message: 'SINTETICO' } });
    await rejected.recheck();
    expect(await rejected.env.backend.repository.findProviderRequest(undefined, SCOPE, doc.id)).toBeNull();

    const unreached = withPersonalData();
    unreached.env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const notSent = (await unreached.issue()).document;
    expect(notSent.status).toBe('erro_envio');
    expect(await unreached.env.backend.repository.findProviderRequest(undefined, SCOPE, notSent.id)).toBeNull();

    const lost = withPersonalData();
    lost.env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const incerta = (await lost.issue()).document;
    lost.env.provider.consultScript = () => notFound();
    await lost.recheck();
    expect(await lost.env.backend.repository.findProviderRequest(undefined, SCOPE, incerta.id)).not.toBeNull();
    lost.env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const resent = await lost.issue();
    expect(resent.document).toMatchObject({ id: incerta.id, status: 'autorizada' });
    expect(lost.env.provider.issued[1]!.document).toEqual(lost.env.provider.issued[0]!.document);
    expect(await lost.env.backend.repository.findProviderRequest(undefined, SCOPE, incerta.id)).toBeNull();
  });

  it('sem cofre, nada é guardado e a reemissão depois do "não existe" vira tentativa nova (nunca corpo em claro)', async () => {
    const env = setup();
    const service = new FiscalIssuanceService({
      backend: env.backend, origins: fakeOrigins(), composer: env.composer, calculations: calculations(), providers: env.resolver, quota: env.quota,
      clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
    });
    const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await service.issue(actor(), { origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect(await env.backend.repository.findProviderRequest(undefined, SCOPE, document.id)).toBeNull();
    expect((await service.get(actor(), document.id)).sameReferenceResend).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Os dois simuladores reproduzem a contingência e a incerteza (adaptadores reais, serviço real).
 * A referência da D4 é determinística pela origem; o cenário vem por `forceRule(referência, regra)`, que vale como o
 * sufixo da referência nos dois simuladores.
 * ---------------------------------------------------------------------------------------------- */

const ONB_KEY = 'onb-SINTETICO-chave-e5-contingencia-01';
const FOCUS_CNPJ = '11111111000191';
const PREVIEW = 'e5'.repeat(32);

function documentComposer(documentFor: (type: FiscalDocumentType) => ProviderDocument): FiscalDocumentComposer {
  const base = fakeComposer();
  return {
    async compose(tx, input) {
      const composed = await base.compose(tx, input);
      return { ...composed, previewHash: PREVIEW, document: documentFor(input.type) };
    },
  };
}

function realResolver(providerId: 'open_notas_br' | 'focus_nfe', client: () => FiscalProviderClientV2, context: () => ProviderContext): FiscalProviderResolver {
  const resolved = () => ({ client: client(), providerId, environment: 'simulacao' as const, context: context() });
  return { forIssue: async () => resolved(), forDocument: async () => resolved() };
}

function harness(providers: FiscalProviderResolver, documentFor: (type: FiscalDocumentType) => ProviderDocument) {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const service = new FiscalIssuanceService({
    backend: inMemoryFiscalIssuanceBackend(), origins: fakeOrigins(), composer: documentComposer(documentFor), calculations: calculations(), providers,
    quota: fakeQuota(), clock: { now: () => new Date(now.getTime()) }, requestVault: syntheticRequestVault(),
  });
  const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
  const recheck = async () => { now = new Date(now.getTime() + 61 * 60_000); return service.recheckDue(SCOPE, { audit: async () => undefined }); };
  const issue = (originId: string, type: FiscalDocumentType) => service.issue(actor(), {
    origin: { kind: 'manual', id: originId }, type, establishmentId: SINTETICO_EST, previewHash: PREVIEW, idempotencyKey: key(),
  });
  const referenceOf = (originId: string, type: FiscalDocumentType) => fiscalReference({
    companyId: SCOPE.companyId, originKind: 'manual', originId, type, purpose: 'normal', attempt: 1,
  });
  const get = (id: string) => service.get(actor(), id);
  return { service, recheck, issue, referenceOf, get };
}

function focusNfce(): ProviderDocument {
  const doc: FocusNfeDocumentInput = {
    kind: 'nfce', operationNature: 'Venda SINTETICO', issuedAt: '2026-12-10T10:00:00-03:00', destination: 1, buyerPresence: 1, freightMode: 9,
    emitter: { cnpj: FOCUS_CNPJ, stateRegistration: '111111111111', taxRegime: 3 },
    items: [{ number: 1, productCode: 'SKU-1', description: 'Produto SINTETICO', ncm: '12019000', cfop: '5102', unit: 'UN', quantity: '1.0000', unitPriceCents: 12_345,
      grossCents: 12_345, icms: { origin: '0', cst: '00', baseCents: 12_345, ratePpm: 180_000, valueCents: 2_222 } }],
    totals: { productsCents: 12_345, totalCents: 12_345 },
    payments: [{ method: '01', amountCents: 12_345 }],
  };
  return doc as unknown as ProviderDocument;
}

describe('F4-E5: simulador open_notas_br (4680)', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: ONB_KEY, cnpj: CNPJ_SINTETICO, pedidosEmAberto: ['404_declara_nao_processado'] }] });
  });
  afterAll(async () => {
    await simulator.close();
  });

  const onb = () => harness(realResolver('open_notas_br', () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url }), () => ({
    ...SCOPE, establishmentId: SINTETICO_EST, emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao',
    credential: { apiKey: ONB_KEY, connectionRef: SINTETICO_CONNECTION_REF },
  })), (type) => documentoV2(type));

  it('MDF-e em contingência fica em_contingencia até a autorização normal (R27-B0: o contrato não diz a modalidade)', async () => {
    const h = onb();
    simulator.forceRule(h.referenceOf('e5-onb-conting-mdfe', 'mdfe'), 'CONTING');
    const { document } = await h.issue('e5-onb-conting-mdfe', 'mdfe');
    expect(document.status).toBe('em_contingencia');
    await h.recheck();
    expect((await h.get(document.id)).status).toBe('em_contingencia');
    await h.recheck();
    const after = await h.get(document.id);
    expect(after.status).toBe('autorizada');
    expect(after.timeline.filter((event) => event.kind === 'contingencia').map((event) => event.result)).toEqual(['registrado', 'sucesso']);
    expect(after.timeline.find((event) => event.kind === 'contingencia')!.message).toContain('modalidade não informada pelo emissor');
  });

  it('modelo sem contingência no emissor (NFS-e Nacional): o cenário não inventa contingência', async () => {
    const h = onb();
    simulator.forceRule(h.referenceOf('e5-onb-conting-nfsen', 'nfse_nacional'), 'CONTING');
    const { document } = await h.issue('e5-onb-conting-nfsen', 'nfse_nacional');
    expect(document.status).toBe('autorizada');
  });

  it('AMBIGUO: incerta → a autoridade não recebeu → erro_envio → nova tentativa com referência nova que substitui a primeira, no mesmo número (R27-B0)', async () => {
    const h = onb();
    const reference = h.referenceOf('e5-onb-ambiguo', 'nfe');
    simulator.forceRule(reference, 'AMBIGUO');
    const { document } = await h.issue('e5-onb-ambiguo', 'nfe');
    expect(document.status).toBe('situacao_incerta');
    await h.recheck();
    expect((await h.get(document.id)).status).toBe('erro_envio');
    const transmissions = simulator.transmissions;
    const again = await h.issue('e5-onb-ambiguo', 'nfe');
    // No emissor de verdade a referência que terminou em erro_envio (217) não transmite de novo: o DZ23 abre a tentativa 2, que a substitui.
    expect(again.document).toMatchObject({ attempt: 2, status: 'autorizada' });
    expect(again.document.reference).not.toBe(reference);
    expect(simulator.transmissions).toBe(transmissions + 1);
    const posts = simulator.requests.filter((item) => item.method === 'POST' && item.path === '/v2/nfe/documentos');
    expect(posts.filter((item) => item.headers['idempotency-key'] === reference)).toHaveLength(1);
    expect(posts.at(-1)!.body).toMatchObject({ referencia: again.document.reference, substitui_referencia: reference });
  });

  it('PERDIDO: o pedido não chegou → incerta → "não encontrado" → reemissão com a MESMA referência', async () => {
    const h = onb();
    const reference = h.referenceOf('e5-onb-perdido', 'cte');
    simulator.forceRule(reference, 'PERDIDO');
    const { document } = await h.issue('e5-onb-perdido', 'cte');
    expect(document.status).toBe('situacao_incerta');
    await h.recheck();
    expect((await h.get(document.id)).status).toBe('erro_envio');
    const again = await h.issue('e5-onb-perdido', 'cte');
    expect(again.document).toMatchObject({ id: document.id, reference, attempt: 1, status: 'autorizada' });
  });
});

describe('F4-E5: simulador Focus NFe (4670, ponte)', () => {
  let simulator: FocusNfeSimulator;
  beforeAll(async () => {
    simulator = await startFocusNfeSimulator({});
  });
  afterAll(async () => {
    await simulator.close();
  });

  const focus = () => harness(realResolver('focus_nfe', () => new FocusProviderAdapter({ simulatorUrl: simulator.url, nodeEnv: 'test' }), () => ({
    ...SCOPE, establishmentId: SINTETICO_EST, emitterCnpj: FOCUS_CNPJ, environment: 'simulacao',
    credential: { apiKey: FOCUS_SIMULATOR_DEFAULT_TOKEN, connectionRef: SINTETICO_CONNECTION_REF },
  })), () => focusNfce());

  it('NFC-e em contingência offline (marca da Focus) fica em_contingencia até ser efetivada na SEFAZ', async () => {
    const h = focus();
    simulator.forceRule(h.referenceOf('e5-focus-conting', 'nfce'), 'CONTING');
    const { document } = await h.issue('e5-focus-conting', 'nfce');
    expect(document.status).toBe('em_contingencia');
    await h.recheck();
    const after = await h.get(document.id);
    expect(after.status).toBe('autorizada');
    expect(after.timeline.filter((event) => event.kind === 'contingencia').map((event) => event.result)).toEqual(['registrado', 'sucesso']);
    expect(after.timeline.find((event) => event.kind === 'contingencia')!.message).toContain('offline');
  });

  it('NFC-e normal na Focus nunca vira contingência', async () => {
    const h = focus();
    const { document } = await h.issue('e5-focus-normal', 'nfce');
    expect(document.status).toBe('autorizada');
    expect((await h.get(document.id)).timeline.some((event) => event.kind === 'contingencia')).toBe(false);
  });

  it('PERDIDO: o pedido não chegou → incerta → "não encontrado" → reemissão com a MESMA referência', async () => {
    const h = focus();
    const reference = h.referenceOf('e5-focus-perdido', 'nfce');
    simulator.forceRule(reference, 'PERDIDO');
    const { document } = await h.issue('e5-focus-perdido', 'nfce');
    expect(document.status).toBe('situacao_incerta');
    await h.recheck();
    expect((await h.get(document.id)).status).toBe('erro_envio');
    const again = await h.issue('e5-focus-perdido', 'nfce');
    expect(again.document).toMatchObject({ id: document.id, reference, attempt: 1, status: 'autorizada' });
    expect(simulator.requests.filter((item) => item.method === 'POST' && item.query.ref === reference)).toHaveLength(2);
  });
});
