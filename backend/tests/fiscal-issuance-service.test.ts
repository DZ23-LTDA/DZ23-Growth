import { describe, expect, it, vi } from 'vitest';

import {
  FiscalIssuanceError,
  FiscalIssuanceService,
  fiscalReference,
  inMemoryFiscalIssuanceBackend,
} from '../api/src/fiscal/issuance/index.js';
import { calculationSnapshotOf } from '../api/src/fiscal/issuance/tax-composer.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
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
  rejectedOutcome,
  syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalAuditEventInput, FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-D4: serviço de emissão v2 (REQ-F4-001…005, 030, 031, 032; adendo DEC-69: REQ-F4-102/103) — sem banco, sem rede.
 * Provedor falso (a escolha do provedor real é da D5), compositor falso (o cálculo é da C3/C4), relógio injetado.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const ORIGIN = '22222222-2222-4222-8222-222222222222';

function setup(options: { environment?: 'simulacao' | 'homologacao' | 'producao'; owners?: Record<string, string>; notConnected?: boolean } = {}) {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const resolver = fakeResolver(provider, options.environment ?? 'simulacao', { notConnected: options.notConnected ?? false });
  const origins = fakeOrigins(options.owners ?? {});
  const composer = fakeComposer();
  const quota = fakeQuota();
  const calcs = calculations();
  const service = new FiscalIssuanceService({
    backend, origins, composer, calculations: calcs, providers: resolver, quota, clock: { now: () => new Date(now.getTime()) },
    requestVault: syntheticRequestVault(),
  });
  const audits: Array<{ event: FiscalAuditEventInput; tx: unknown }> = [];
  const actor = (actorId = 'financeiro-1', ownOnly = false): FiscalActorContext => ({
    ...SCOPE, actorId, actorKind: 'pessoa', ownOnly, requestId: 'req-sintetico',
    audit: async (event, tx) => { audits.push({ event, tx }); },
  });
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  return { backend, provider, resolver, origins, composer, quota, calcs, service, audits, actor, advance };
}

let seq = 0;
const key = () => `chave-d4-servico-${++seq}-sintetico`;
const issueInput = (env: ReturnType<typeof setup>, overrides: Partial<{ type: FiscalDocumentType; originId: string; previewHash: string; idempotencyKey: string }> = {}) => ({
  origin: { kind: 'manual' as const, id: overrides.originId ?? ORIGIN },
  type: overrides.type ?? 'nfe',
  establishmentId: SINTETICO_EST,
  previewHash: overrides.previewHash ?? env.composer.previewHash(),
  idempotencyKey: overrides.idempotencyKey ?? key(),
});

async function failure(promise: Promise<unknown>): Promise<FiscalIssuanceError | ProviderError | Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

describe('F4-D4: emissão por origem com idempotência', () => {
  it('clique duplo com a mesma chave devolve a mesma nota', async () => {
    const env = setup();
    const input = issueInput(env);
    const first = await env.service.issue(env.actor(), input);
    const second = await env.service.issue(env.actor(), input);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.document.id).toBe(first.document.id);
    expect(first.document).toMatchObject({ status: 'autorizada', attempt: 1, replacesReference: null, origin: { kind: 'manual', id: ORIGIN } });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('cota não é gasta em replay', async () => {
    const env = setup();
    const input = issueInput(env);
    await env.service.issue(env.actor(), input);
    await env.service.issue(env.actor(), input);
    await env.service.issue(env.actor(), input);
    expect(env.quota.consumed).toBe(1);
    expect(env.quota.refunded).toBe(0);
  });

  it('outra chave para a mesma origem viva → 409 FISCAL_DOCUMENT_ALREADY_ISSUED com o id', async () => {
    const env = setup();
    const first = await env.service.issue(env.actor(), issueInput(env));
    const error = await failure(env.service.issue(env.actor(), issueInput(env)));
    expect(error).toBeInstanceOf(FiscalIssuanceError);
    expect((error as FiscalIssuanceError).code).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
    expect((error as FiscalIssuanceError).statusCode).toBe(409);
    expect((error as FiscalIssuanceError).details).toEqual({ documentId: first.document.id });
    expect(env.provider.issued).toHaveLength(1);
    expect(env.quota.consumed).toBe(1);
  });

  it('mesma chave com outro corpo → 409 FISCAL_IDEMPOTENCY_CONFLICT', async () => {
    const env = setup();
    const input = issueInput(env);
    await env.service.issue(env.actor(), input);
    const error = await failure(env.service.issue(env.actor(), { ...input, type: 'nfce' }));
    expect((error as FiscalIssuanceError).code).toBe('FISCAL_IDEMPOTENCY_CONFLICT');
  });

  it('referência determinística de 32 caracteres [A-Za-z0-9], uma por tentativa', async () => {
    const env = setup();
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(document.reference).toMatch(/^[a-f0-9]{32}$/u);
    expect(document.reference).toBe(fiscalReference({ companyId: SCOPE.companyId, originKind: 'manual', originId: ORIGIN, type: 'nfe', purpose: 'normal', attempt: 1 }));
    expect(fiscalReference({ companyId: SCOPE.companyId, originKind: 'manual', originId: ORIGIN, type: 'nfe', purpose: 'normal', attempt: 2 })).not.toBe(document.reference);
    expect(env.provider.issued[0]!.reference).toBe(document.reference);
  });

  it('preview velho → 409 FISCAL_PREVIEW_STALE, nada reservado nem enviado e a cota intacta', async () => {
    const env = setup();
    const stale = env.composer.previewHash();
    env.composer.state.version = 2;
    const error = await failure(env.service.issue(env.actor(), issueInput(env, { previewHash: stale })));
    expect((error as FiscalIssuanceError).code).toBe('FISCAL_PREVIEW_STALE');
    expect(env.backend.memory.documents()).toHaveLength(0);
    expect(env.provider.issued).toHaveLength(0);
    expect(env.quota.consumed).toBe(0);
    expect(env.calcs.size()).toBe(0);
  });

  it('sem emissor conectado → 409 FISCAL_PROVIDER_NOT_CONNECTED e nada reservado', async () => {
    const env = setup({ notConnected: true });
    const error = await failure(env.service.issue(env.actor(), issueInput(env)));
    expect((error as ProviderError).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    expect(env.backend.memory.documents()).toHaveLength(0);
    expect(env.quota.consumed).toBe(0);
  });

  it('os 11 modelos com motor são aceitos; modelo sem motor → 409 FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE', async () => {
    const env = setup();
    const created = await env.service.issue(env.actor(), issueInput(env, { type: 'cte', originId: '33333333-3333-4333-8333-333333333331' }));
    expect(created.document).toMatchObject({ type: 'cte', status: 'autorizada' });
    const error = await failure(env.service.issue(env.actor(), { ...issueInput(env), type: 'nf3e' as FiscalDocumentType }));
    expect((error as FiscalIssuanceError).code).toBe('FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE');
    const unknown = await failure(env.service.issue(env.actor(), { ...issueInput(env), type: 'xpto' as FiscalDocumentType }));
    expect((unknown as FiscalIssuanceError).code).toBe('FISCAL_DOCUMENT_TYPE_INVALID');
  });
});

describe('F4-D4: estado só da fonte', () => {
  it('nota do simulador nasce simulacao/simulador e nunca vale como nota fiscal', async () => {
    const env = setup();
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(document).toMatchObject({ environment: 'simulacao', authority: 'simulador', legallyValid: false });
    expect(document.accessKey).toMatch(/^\d{44}$/u);
    expect(document.protocol).toMatch(/^9\d{14}$/u);
    expect(document.authorityStatusCode).toBe('100');
    expect(document.authorityEnvironment).toBe('2');
  });

  it('autorizada sem protocolo vira situação incerta (o serviço confere a prova de novo)', async () => {
    const env = setup();
    env.provider.issueScript = (_reference, type) => {
      const withoutProtocol = authorizedOutcome(type, 1);
      delete withoutProtocol.protocol;
      return withoutProtocol;
    };
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(document.status).toBe('situacao_incerta');
    expect(document.protocol).toBeNull();
  });

  it('autorizada com chave de outro modelo vira situação incerta', async () => {
    const env = setup();
    env.provider.issueScript = () => authorizedOutcome('nfce');
    const { document } = await env.service.issue(env.actor(), issueInput(env, { type: 'nfe' }));
    expect(document.status).toBe('situacao_incerta');
  });

  it('resposta com ambiente diferente do pedido vira situação incerta (homologação nunca passa por produção)', async () => {
    const env = setup({ environment: 'producao' });
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(document.environment).toBe('producao');
    expect(document.status).toBe('situacao_incerta');
  });

  it('timeout depois de enviar fica situacao_incerta e não reemite', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const input = issueInput(env);
    const { document } = await env.service.issue(env.actor(), input);
    expect(document.status).toBe('situacao_incerta');
    expect(document.recheck.nextCheckAt).toBe('2026-12-10T15:01:00.000Z');
    // Repetir com a mesma chave não reenvia; com outra chave, a nota incerta ainda é a viva.
    expect((await env.service.issue(env.actor(), input)).replayed).toBe(true);
    expect(((await failure(env.service.issue(env.actor(), issueInput(env)))) as FiscalIssuanceError).code).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
    // Nova tentativa só depois de reconsultar: incerta não aceita retry.
    expect(((await failure(env.service.retryAfterRejection(env.actor(), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() }))) as FiscalIssuanceError).code)
      .toBe('FISCAL_RETRY_NOT_ALLOWED');
    // A reconsulta resolve, com a MESMA referência, sem emitir de novo; a cota não volta (pode ter saído).
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type);
    const refreshed = await env.service.refresh(env.actor('contador-1'), document.id);
    expect(refreshed.status).toBe('autorizada');
    expect(env.provider.issued).toHaveLength(1);
    expect(env.provider.consulted.map((call) => call.reference)).toEqual([document.reference]);
    expect(env.quota.refunded).toBe(0);
  });

  it('erro que não saiu do DZ23 vira erro_envio e devolve a cota', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(document.status).toBe('erro_envio');
    expect(document.rejection?.code).toBe('FISCAL_PROVIDER_UNREACHABLE');
    expect(document.recheck.nextCheckAt).toBeNull();
    expect(env.quota.consumed).toBe(1);
    expect(env.quota.refunded).toBe(1);
  });

  it('erro inesperado do adaptador é tratado como "pode ter saído"', async () => {
    const env = setup();
    env.provider.issueScript = () => new TypeError('falha SINTETICO no adaptador');
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(document.status).toBe('situacao_incerta');
    expect(env.quota.refunded).toBe(0);
  });
});

describe('A-02: nota incerta que o emissor diz não ter recebido', () => {
  const notFound = () => outcome('erro_envio', {
    providerStatus: 'nao_localizada', httpStatus: 404,
    rejection: { code: 'nao_localizada', message: 'O emissor não tem documento com esta referência: o envio não chegou.' },
  });

  it('reconsulta com 404 "não encontrado" tira de situacao_incerta para erro_envio, devolve a cota e libera a tentativa nova', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(document.status).toBe('situacao_incerta');
    env.provider.consultScript = () => notFound();
    env.advance(60_000);
    const report = await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    expect(report).toMatchObject({ processed: 1, failed: 0 });
    const after = await env.service.get(env.actor(), document.id);
    expect(after).toMatchObject({ status: 'erro_envio', rejection: { code: 'nao_localizada' }, recheck: { nextCheckAt: null } });
    expect(after.timeline.at(-1)).toMatchObject({ kind: 'consulta', statusBefore: 'situacao_incerta', statusAfter: 'erro_envio', result: 'falha' });
    expect(env.quota.refunded).toBe(1);
    // F4-E5: a origem reemite com segurança reenviando ESTA nota com a MESMA referência e o mesmo corpo (o emissor deduplica;
    // nunca referência nova depois do "não existe"). A tentativa nova com referência nova continua para o que não é isso.
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const retry = await env.service.retryAfterRejection(env.actor(), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect(retry.document).toMatchObject({ id: document.id, status: 'autorizada', attempt: 1, reference: document.reference, replacesReference: null });
  });

  it.each([
    ['timeout da consulta', () => new ProviderError('FISCAL_PROVIDER_TIMEOUT')],
    ['erro genérico', () => new TypeError('falha SINTETICO')],
    // F4-FIX-DS-D (item 8): o `erro_envio` explícito do open_notas_br (estado `erro_envio`, HTTP 200) agora tira da incerteza
    // (bloco abaixo); um `erro_envio` que não é esse (ex.: recusa 4xx do pedido de consulta) continua não provando nada.
    ['erro_envio sem o "não encontrado"', () => outcome('erro_envio', { providerStatus: 'requisicao_invalida', httpStatus: 400 })],
    ['"nao_localizada" sem 404', () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 200 })],
  ] as const)('%s → continua situacao_incerta (nunca arrisca nota em dobro)', async (_label, script) => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    env.provider.consultScript = script;
    env.advance(60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    const after = await env.service.get(env.actor(), document.id);
    expect(after.status).toBe('situacao_incerta');
    expect(env.quota.refunded).toBe(0);
    expect(((await failure(env.service.retryAfterRejection(env.actor(), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() }))) as FiscalIssuanceError).code)
      .toBe('FISCAL_RETRY_NOT_ALLOWED');
  });

  describe('F4-FIX-DS-D (itens 7 e 8): só vale a consulta pela MESMA conexão/credencial do envio', () => {
    const notSent = () => outcome('erro_envio', {
      providerStatus: 'erro_envio', httpStatus: 200, rejection: { code: 'CERTIFICADO_INVALIDO', message: 'Não saiu do emissor (SINTETICO).' },
    });
    const uncertain = async (env: ReturnType<typeof setup>) => {
      env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
      const { document } = await env.service.issue(env.actor(), issueInput(env));
      expect(document.status).toBe('situacao_incerta');
      return document;
    };

    it.each([['"não encontrado" (404)', notFound], ['"não saiu" do open_notas_br (erro_envio, 200)', notSent]] as const)(
      'item 7: %s depois de trocar a conta do emissor → continua situacao_incerta, sem devolver cota nem liberar reenvio', async (_label, script) => {
        const env = setup();
        const document = await uncertain(env);
        env.resolver.connectionRef = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210';
        env.provider.consultScript = script;
        env.advance(60_000);
        await env.service.recheckDue(SCOPE, { audit: async () => undefined });
        const after = await env.service.get(env.actor(), document.id);
        expect(after.status).toBe('situacao_incerta');
        expect(after.timeline.at(-1)).toMatchObject({ kind: 'consulta', result: 'falha', errorCode: 'FISCAL_CONSULT_OTHER_CONNECTION', statusAfter: 'situacao_incerta' });
        expect(env.quota.refunded).toBe(0);
        expect(((await failure(env.service.retryAfterRejection(env.actor(), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() }))) as FiscalIssuanceError).code)
          .toBe('FISCAL_RETRY_NOT_ALLOWED');
        // A conta do envio de volta: a mesma resposta agora vale.
        env.resolver.connectionRef = SINTETICO_CONNECTION_REF;
        env.advance(10 * 60_000);
        await env.service.recheckDue(SCOPE, { audit: async () => undefined });
        expect((await env.service.get(env.actor(), document.id)).status).toBe('erro_envio');
        expect(env.quota.refunded).toBe(1);
      });

    it('item 8: "não saiu" do open_notas_br pela mesma conexão → erro_envio com o motivo e a tentativa nova sai', async () => {
      const env = setup();
      const document = await uncertain(env);
      env.provider.consultScript = () => notSent();
      env.advance(60_000);
      await env.service.recheckDue(SCOPE, { audit: async () => undefined });
      expect(await env.service.get(env.actor(), document.id)).toMatchObject({ status: 'erro_envio', rejection: { code: 'CERTIFICADO_INVALIDO' } });
      env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 3);
      const retry = await env.service.retryAfterRejection(env.actor(), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
      expect(retry.document).toMatchObject({ status: 'autorizada', attempt: 2, replacesReference: document.reference });
    });

    it('item 7: nota sem a identidade da conexão do envio (anterior à coluna) → o "não encontrado" não tira da incerteza', async () => {
      const env = setup();
      env.resolver.connectionRef = undefined as unknown as string;
      const document = await uncertain(env);
      env.resolver.connectionRef = SINTETICO_CONNECTION_REF;
      env.provider.consultScript = () => notFound();
      env.advance(60_000);
      await env.service.recheckDue(SCOPE, { audit: async () => undefined });
      expect((await env.service.get(env.actor(), document.id)).status).toBe('situacao_incerta');
    });

    it('item 7: reserva parada em enviando — "não encontrado" de outra conta mantém enviando; erro_envio comum também', async () => {
      const env = setup();
      env.provider.issueScript = () => outcome('enviando');
      const { document } = await env.service.issue(env.actor(), issueInput(env));
      expect(document.status).toBe('enviando');
      env.resolver.connectionRef = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2:fedcba9876543210fedcba9876543210';
      env.provider.consultScript = () => notFound();
      env.advance(10 * 60_000);
      await env.service.recheckDue(SCOPE, { audit: async () => undefined });
      expect((await env.service.get(env.actor(), document.id)).status).toBe('enviando');
      env.resolver.connectionRef = SINTETICO_CONNECTION_REF;
      env.provider.consultScript = () => outcome('erro_envio', { providerStatus: 'requisicao_invalida', httpStatus: 400 });
      env.advance(10 * 60_000);
      await env.service.recheckDue(SCOPE, { audit: async () => undefined });
      expect((await env.service.get(env.actor(), document.id)).status).toBe('enviando');
    });
  });

  it('processando nunca vira erro_envio, nem com o "não encontrado"', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('processando');
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    env.provider.consultScript = () => notFound();
    env.advance(60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    expect((await env.service.get(env.actor(), document.id)).status).toBe('processando');
  });
});

describe('F4-D4: nova tentativa depois de rejeição (ONB-021, PEND-51)', () => {
  it('rejeitada permite nova tentativa com attempt 2 e referência nova', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome('215', 'Rejeição SINTETICO: falha no esquema');
    const first = await env.service.issue(env.actor(), issueInput(env));
    expect(first.document).toMatchObject({ status: 'rejeitada', rejection: { code: '215' } });
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const retry = await env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect(retry.document).toMatchObject({ status: 'autorizada', attempt: 2, replacesReference: first.document.reference, replacesDocumentId: first.document.id });
    expect(retry.document.reference).not.toBe(first.document.reference);
    expect(retry.document.origin).toEqual(first.document.origin);
  });

  it('a cota sabe o que conclui uma nota já criada: nota nova não, nova tentativa sim', async () => {
    const env = setup();
    const consumir = vi.spyOn(env.quota, 'consume');
    const conferir = vi.spyOn(env.quota, 'assertAvailable');
    env.provider.issueScript = () => rejectedOutcome();
    const first = await env.service.issue(env.actor(), issueInput(env));
    expect([conferir.mock.lastCall?.slice(1), consumir.mock.lastCall?.slice(1)]).toEqual([[], []]);
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    await env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect([conferir.mock.lastCall?.slice(1), consumir.mock.lastCall?.slice(1)]).toEqual([[{ concludesExisting: true }], [{ concludesExisting: true }]]);
  });

  it('a devolução conclui uma venda que já existe: a cota sabe disso já na primeira nota dela', async () => {
    const env = setup();
    const consumir = vi.spyOn(env.quota, 'consume');
    const conferir = vi.spyOn(env.quota, 'assertAvailable');
    await env.service.issue(env.actor(), { ...issueInput(env), origin: { kind: 'devolucao', id: ORIGIN } });
    expect([conferir.mock.lastCall?.slice(1), consumir.mock.lastCall?.slice(1)]).toEqual([[{ concludesExisting: true }], [{ concludesExisting: true }]]);
  });

  it('o cálculo gravado leva o desconto de cada linha, que o resultado do motor não traz', () => {
    const preview = {
      input: { items: [{ itemId: 'a', discountCents: 150 }, { itemId: 'b', discountCents: 0 }] },
      result: { items: ['a', 'b'].map((itemId) => ({ itemId, grossCents: 1_000, taxes: [] })) },
    } as unknown as Parameters<typeof calculationSnapshotOf>[0];
    expect(calculationSnapshotOf(preview, SCOPE, 'dona').result.items).toMatchObject([{ itemId: 'a', discountCents: 150 }, { itemId: 'b', discountCents: 0 }]);
  });

  it('no preço com CBS e IBS dentro, o desconto gravado é o da nota, na mesma base do valor do item', () => {
    const preview = {
      input: { items: [{ itemId: 'a', discountCents: 150, composedPrice: { productCents: 900, discountCents: 135 } }] },
      result: { items: [{ itemId: 'a', grossCents: 900, taxes: [] }] },
    } as unknown as Parameters<typeof calculationSnapshotOf>[0];
    expect(calculationSnapshotOf(preview, SCOPE, 'dona').result.items).toMatchObject([{ itemId: 'a', grossCents: 900, discountCents: 135 }]);
  });

  it('sem assinatura, a nova tentativa só reenvia o mesmo documento: mudar cliente, item ou valor é nota nova', async () => {
    type Item = { descricao: string; brutoCents: number; descontoCents?: number; icmsCents?: number };
    const original = { cliente: 'cliente-1', itens: [{ descricao: 'Serviço A', brutoCents: 10_000 }] as Item[] };
    const montar = async () => {
      const env = setup();
      let atual = structuredClone(original);
      let semAssinatura = false;
      const compor = env.composer.compose.bind(env.composer);
      const ler = env.origins.read.bind(env.origins);
      vi.spyOn(env.origins, 'read').mockImplementation(async (...args) => ({ ...await ler(...args), recipientPartyId: atual.cliente }));
      vi.spyOn(env.composer, 'compose').mockImplementation(async (...args) => {
        const base = await compor(...args);
        const total = atual.itens.reduce((soma, item) => soma + item.brutoCents - (item.descontoCents ?? 0) + (item.icmsCents ?? 0), 0);
        return {
          ...base, totals: { documentCents: total, withheldCents: 0, expectedNetCents: total },
          calculation: { ...base.calculation, input: { ...atual }, totalCents: 0, result: { ...base.calculation.result, totals: {}, items: atual.itens.map((item, index) => ({
            itemId: String(index + 1), description: item.descricao, grossCents: item.brutoCents, taxes: [],
            // Como na composição real: o rateio do cabeçalho vem zerado e o desconto é da linha.
            allocated: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 }, discountCents: item.descontoCents ?? 0,
          })) } },
        };
      });
      for (const metodo of ['assertAvailable', 'consume'] as const) {
        vi.spyOn(env.quota, metodo).mockImplementation(async (_scope, options) => {
          if (semAssinatura && !options?.concludesExisting) throw Object.assign(new Error('sem assinatura'), { code: 'BILLING_LICENSE_REQUIRED' });
        });
      }
      env.provider.issueScript = () => rejectedOutcome();
      const first = await env.service.issue(env.actor(), issueInput(env));
      env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
      return {
        mudar: (novo: Partial<typeof original>) => { atual = { ...structuredClone(original), ...novo }; }, licenca: (tem: boolean) => { semAssinatura = !tem; },
        tentar: () => env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() }),
      };
    };
    const outros: Array<[string, Partial<typeof original>]> = [
      ['cliente', { cliente: 'cliente-2' }],
      ['item', { itens: [{ descricao: 'Serviço B', brutoCents: 10_000 }] }],
      ['valor', { itens: [{ descricao: 'Serviço A', brutoCents: 999_900 }] }],
      ['desconto', { itens: [{ descricao: 'Serviço A', brutoCents: 10_000, descontoCents: 1 }] }],
      ['item a mais', { itens: [...original.itens, { descricao: 'Serviço C', brutoCents: 0 }] }],
    ];
    for (const [nome, novo] of outros) {
      const nota = await montar();
      nota.mudar(novo);
      nota.licenca(false);
      expect((await failure(nota.tentar())) as Error & { code?: string }, nome).toMatchObject({ code: 'BILLING_LICENSE_REQUIRED' });
      nota.licenca(true);
      expect((await nota.tentar()).document.status, `${nome} com assinatura`).toBe('autorizada');
    }
    // O que conserta a nota sem mudar o que foi vendido passa: a tributação e a grafia do item.
    for (const itens of [original.itens, [{ descricao: 'serviço  a ', brutoCents: 10_000, icmsCents: 1_800 }]]) {
      const nota = await montar();
      nota.mudar({ itens });
      nota.licenca(false);
      expect((await nota.tentar()).document.status).toBe('autorizada');
    }
  });

  it('tentativa 2 envia substitui_referencia da tentativa 1', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome();
    const first = await env.service.issue(env.actor(), issueInput(env));
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const retry = await env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect(env.provider.issued.map((call) => call.replacesReference)).toEqual([null, first.document.reference]);
    expect(env.provider.issued[1]!.reference).toBe(retry.document.reference);
  });

  it('retry com a mesma chave é replay; tentativa já substituída → 409 FISCAL_RETRY_SUPERSEDED', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome();
    const first = await env.service.issue(env.actor(), issueInput(env));
    const retryKey = key();
    const retry = await env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: retryKey });
    expect(retry.document).toMatchObject({ attempt: 2, status: 'rejeitada' });
    const again = await env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: retryKey });
    expect(again).toMatchObject({ replayed: true, document: { id: retry.document.id } });
    const superseded = await failure(env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() }));
    expect((superseded as FiscalIssuanceError).code).toBe('FISCAL_RETRY_SUPERSEDED');
    expect(env.provider.issued).toHaveLength(2);
  });

  it('autorizada não aceita nova tentativa', async () => {
    const env = setup();
    const first = await env.service.issue(env.actor(), issueInput(env));
    const error = await failure(env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() }));
    expect((error as FiscalIssuanceError).code).toBe('FISCAL_RETRY_NOT_ALLOWED');
  });

  it('nova tentativa também confere a prévia (operação mudou → 409 FISCAL_PREVIEW_STALE)', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome();
    const first = await env.service.issue(env.actor(), issueInput(env));
    const stale = env.composer.previewHash();
    env.composer.state.version = 3;
    const error = await failure(env.service.retryAfterRejection(env.actor(), first.document.id, { previewHash: stale, idempotencyKey: key() }));
    expect((error as FiscalIssuanceError).code).toBe('FISCAL_PREVIEW_STALE');
  });
});

describe('F4-D4: auditoria, linha do tempo e "só os seus"', () => {
  it('reserva e resultado gravam a trilha fiscal.issue.* na transação e a linha do tempo', async () => {
    const env = setup();
    const { document } = await env.service.issue(env.actor(), issueInput(env));
    expect(env.audits.map((item) => item.event.action)).toEqual(['fiscal.issue.reserve', 'fiscal.issue.result']);
    expect(env.audits.every((item) => item.event.recordId === document.id && item.event.resource === 'fiscal_document')).toBe(true);
    expect(JSON.stringify(env.audits)).not.toContain('chave-SINTETICO-nao-real');
    const detail = await env.service.get(env.actor(), document.id);
    expect(detail.timeline.map((event) => [event.kind, event.result, event.statusBefore, event.statusAfter])).toEqual([
      ['emissao', 'sucesso', 'enviando', 'autorizada'],
    ]);
    expect(env.backend.memory.providerCalls()).toEqual([expect.objectContaining({ operation: 'issue', outcome: 'success', reference: document.reference })]);
  });

  it('vendedor ownOnly lista só notas das próprias vendas', async () => {
    const own = '44444444-4444-4444-8444-444444444441';
    const other = '44444444-4444-4444-8444-444444444442';
    const env = setup({ owners: { [own]: 'vendedor-1', [other]: 'vendedor-2' } });
    const mine = await env.service.issue(env.actor('financeiro-1'), issueInput(env, { originId: own }));
    const theirs = await env.service.issue(env.actor('financeiro-1'), issueInput(env, { originId: other }));
    const seller = env.actor('vendedor-1', true);
    const list = await env.service.list(seller, {});
    expect(list.items.map((item) => item.id)).toEqual([mine.document.id]);
    expect(list.total).toBe(1);
    // F4-SRV-TELAS: os valores por grupo também ficam só nas notas do vendedor.
    expect(list.counters).toEqual({ pendentes: 0, autorizadas: 1, canceladas: 0, rejeitadas: 0,
      amountsCents: { pendentes: 0, autorizadas: 10_000, canceladas: 0, rejeitadas: 0, total: 10_000 }, reformTaxesCents: { ibsCents: 0, cbsCents: 0 },
      environment: 'simulacao', otherEnvironments: [] });
    expect((await env.service.get(seller, mine.document.id)).originOwnerId).toBe('vendedor-1');
    expect(((await failure(env.service.get(seller, theirs.document.id))) as FiscalIssuanceError).code).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    expect(((await failure(env.service.refresh(seller, theirs.document.id))) as FiscalIssuanceError).code).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    // Quem vê tudo vê as duas.
    expect((await env.service.list(env.actor('contador-1'), {})).total).toBe(2);
  });

  it('emitir com "só os seus" para operação de outra pessoa é recusado (404, como inexistente)', async () => {
    const other = '44444444-4444-4444-8444-444444444443';
    const env = setup({ owners: { [other]: 'vendedor-2' } });
    const error = await failure(env.service.issue(env.actor('vendedor-1', true), issueInput(env, { originId: other })));
    expect((error as { code?: string; statusCode?: number })).toMatchObject({ code: expect.stringMatching(/_NOT_FOUND$/u), statusCode: 404 });
    expect(env.backend.memory.documents()).toHaveLength(0);
  });

  it('lista filtra por estado, tipo, período e busca, com contadores', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('processando');
    await env.service.issue(env.actor(), issueInput(env, { originId: '55555555-5555-4555-8555-555555555551' }));
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 7);
    const authorized = await env.service.issue(env.actor(), issueInput(env, { originId: '55555555-5555-4555-8555-555555555552', type: 'nfce' }));
    env.provider.issueScript = () => rejectedOutcome();
    await env.service.issue(env.actor(), issueInput(env, { originId: '55555555-5555-4555-8555-555555555553' }));
    const all = await env.service.list(env.actor(), {});
    expect(all.total).toBe(3);
    expect(all.counters).toEqual({ pendentes: 1, autorizadas: 1, canceladas: 0, rejeitadas: 1,
      amountsCents: { pendentes: 10_000, autorizadas: 10_000, canceladas: 0, rejeitadas: 10_000, total: 30_000 }, reformTaxesCents: { ibsCents: 0, cbsCents: 0 },
      environment: 'simulacao', otherEnvironments: [] });
    expect((await env.service.list(env.actor(), { status: 'autorizada' })).items.map((item) => item.id)).toEqual([authorized.document.id]);
    expect((await env.service.list(env.actor(), { type: 'nfce' })).total).toBe(1);
    expect((await env.service.list(env.actor(), { from: '2026-12-11' })).total).toBe(0);
    expect((await env.service.list(env.actor(), { search: authorized.document.accessKey!.slice(10, 30) })).items.map((item) => item.id)).toEqual([authorized.document.id]);
  });
});
