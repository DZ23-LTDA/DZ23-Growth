import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { FiscalIssuanceError, FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { staticDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { createDceFiscalDocumentComposer, environmentFromResolver, withDceComposer } from '../api/src/fiscal/dce/dce-composer.js';
import { createDceOriginReader, dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/dce-origin-reader.js';
import { DCE_CREDENTIAL_STEPS, DCE_HOMOLOGATION_RECIPIENT_NAME, DceError } from '../api/src/fiscal/dce/dce.types.js';
import { DCE_ESTABLISHMENT_ID, DCE_ISSUER_CNPJ } from './helpers/dce-fixtures.js';
import { DCE_SCOPE, OTHER_SCOPE, dceHarness, declarationInput } from './helpers/dce-harness.js';
import { FakeFiscalProvider, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome, rejectedOutcome } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalEnvironment } from '../api/src/fiscal/providers/index.js';
import type { DceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';

/*
 * F4-M4: a declaração de conteúdo entra na emissão da D4 como origem `declaracao_conteudo`: leitor de origem, compositor
 * sem imposto (snapshot do cálculo com zero tributos), papel credenciado pelo `open_notas_br`, "uma nota viva por
 * origem", tentativa nova depois de rejeição e isolamento por empresa. Provedor falso; sem rede; dados SINTETICOS.
 */
function setup(options: { capabilities?: DceRoleCapabilities; environment?: FiscalEnvironment; stateRegistration?: string | null } = {}) {
  const dce = dceHarness(options.capabilities ? { capabilities: options.capabilities } : {});
  const provider = new FakeFiscalProvider();
  const resolver = fakeResolver(provider, options.environment ?? 'simulacao');
  const quota = fakeQuota();
  const calcs = calculations();
  const issuanceBackend = inMemoryFiscalIssuanceBackend();
  const issuance = new FiscalIssuanceService({
    backend: issuanceBackend,
    origins: createDceOriginReader({ backend: dce.backend }),
    composer: createDceFiscalDocumentComposer({ capabilities: dce.capabilities, environment: environmentFromResolver(resolver) }),
    calculations: calcs, providers: resolver, quota, clock: dce.clock,
  });
  const ctx = (actorId = 'operador-1', ownOnly = false, scope: { tenantId: string; companyId: string } = DCE_SCOPE): FiscalActorContext => ({
    ...scope, actorId, actorKind: 'pessoa', ownOnly, audit: async () => undefined,
  });
  let seq = 0;
  const emit = async (declarationId: string, overrides: { previewHash?: string; type?: 'dce' | 'nfe' } = {}) => {
    const preview = await dce.service.preview(dce.actor(), declarationId);
    return issuance.issue(ctx(), {
      origin: { kind: 'declaracao_conteudo', id: declarationId }, type: overrides.type ?? 'dce', establishmentId: DCE_ESTABLISHMENT_ID,
      previewHash: overrides.previewHash ?? preview.previewHash, idempotencyKey: `chave-dce-m4-sintetica-${++seq}`,
    });
  };
  return { dce, provider, quota, calcs, issuance, issuanceBackend, ctx, emit, resolver };
}

const failureOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message: string; details?: Record<string, unknown> };
  }
  throw new Error('esperava falha');
};

describe('F4-M4: DC-e pela emissão da D4', () => {
  it('papel não credenciado → 409 com o passo do credenciamento; nada sai, nada é gravado, a cota não é gasta', async () => {
    const env = setup({ capabilities: { rolesFor: async () => null } });
    const declaration = await env.dce.service.create(env.dce.actor(), declarationInput());
    const failure = await failureOf(env.emit(declaration.id));
    expect(failure).toBeInstanceOf(DceError);
    expect(failure).toMatchObject({ code: 'FISCAL_CAPABILITY_UNAVAILABLE', statusCode: 409 });
    expect(failure.message).toContain('Credenciamento da DC-e pendente');
    expect(failure.message).toContain(DCE_CREDENTIAL_STEPS.marketplace);
    expect(failure.message).toContain('Anexo III');
    expect(failure.details).toMatchObject({ role: 'marketplace' });
    expect(env.provider.issued).toHaveLength(0);
    expect(env.quota.consumed).toBe(0);
    expect(env.issuanceBackend.memory.documents()).toHaveLength(0);

    const otherRole = setup({ capabilities: staticDceRoleCapabilities(['transportadora']) });
    const second = await otherRole.dce.service.create(otherRole.dce.actor(), declarationInput());
    expect((await failureOf(otherRole.emit(second.id))).code).toBe('FISCAL_CAPABILITY_UNAVAILABLE');
  });

  it('papel credenciado: emite a DC-e, autorizada com a prova do modelo 99; sem imposto e com o cálculo sem tributo gravado', async () => {
    const env = setup();
    const declaration = await env.dce.service.create(env.dce.actor(), declarationInput());
    const { document, replayed } = await env.emit(declaration.id);
    expect(replayed).toBe(false);
    expect(document).toMatchObject({
      type: 'dce', status: 'autorizada', purpose: 'normal', environment: 'simulacao', authority: 'simulador', legallyValid: false,
      origin: { kind: 'declaracao_conteudo', id: declaration.id }, originOwnerId: 'operador-1', factDate: '2026-12-10',
      recipientPartyId: declaration.recipientPartyId, totals: { documentCents: 7666, withheldCents: 0, expectedNetCents: 7666 },
    });
    expect(document.accessKey!.slice(20, 22)).toBe('99');
    expect(document.protocol).toMatch(/^\d{16}$/u);

    const sent = env.provider.issued[0]!;
    expect(sent.type).toBe('dce');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre, conferida campo a campo
    const body = sent.document as { calculo: { id: string }; dhEmi: string; emitente: Record<string, unknown>; documento: Record<string, any> };
    expect(body.calculo.id).toBe(document.calculationId);
    expect(body.emitente).toMatchObject({ CNPJ: DCE_ISSUER_CNPJ });
    expect(body.documento.total).toEqual({ vDC_cents: 7666 });
    expect(JSON.stringify(Object.keys(body.documento))).not.toMatch(/imposto|ICMS/u);
    expect(body.documento.emit.xNome).toBe('Remetente SINTETICO');

    const snapshot = await env.calcs.get(undefined, DCE_SCOPE, document.calculationId);
    expect(snapshot).toMatchObject({ engineVersion: 'fiscal-engine:v1', roundingRule: 'nbr5891-half-even-v1', rules: [], totalCents: 0 });
    expect(snapshot!.result.items.map((item) => item.taxes)).toEqual([[], []]);
    expect(snapshot!.result.totals).toEqual({});
  });

  it('em simulação o nome do destinatário sai com o literal da homologação; em produção, o nome real', async () => {
    const simulated = setup({ environment: 'simulacao' });
    const first = await simulated.dce.service.create(simulated.dce.actor(), declarationInput());
    await simulated.emit(first.id);
    expect((simulated.provider.issued[0]!.document as { documento: { dest: { xNome: string } } }).documento.dest.xNome).toBe(DCE_HOMOLOGATION_RECIPIENT_NAME);

    const production = setup({ environment: 'producao' });
    const second = await production.dce.service.create(production.dce.actor(), declarationInput());
    await production.emit(second.id);
    expect((production.provider.issued[0]!.document as { documento: { dest: { xNome: string } } }).documento.dest.xNome).toBe('Destinatario SINTETICO');
  });

  it('prévia velha → 409 FISCAL_PREVIEW_STALE (a declaração mudou depois da prévia)', async () => {
    const env = setup();
    const declaration = await env.dce.service.create(env.dce.actor(), declarationInput());
    const preview = await env.dce.service.preview(env.dce.actor(), declaration.id);
    await env.dce.service.replace(env.dce.actor(), declaration.id, declarationInput({ additionalInfo: 'Mudou depois da prévia' }));
    const failure = await failureOf(env.emit(declaration.id, { previewHash: preview.previewHash }));
    expect(failure).toBeInstanceOf(FiscalIssuanceError);
    expect(failure.code).toBe('FISCAL_PREVIEW_STALE');
    expect(env.provider.issued).toHaveLength(0);
  });

  it('uma DC-e viva por declaração; o banco trava a declaração depois do primeiro documento', async () => {
    const env = setup();
    const declaration = await env.dce.service.create(env.dce.actor(), declarationInput());
    await env.emit(declaration.id);
    const again = await failureOf(env.emit(declaration.id));
    expect(again.code).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
    expect(env.provider.issued).toHaveLength(1);
  });

  it('rejeitada → tentativa nova relê a declaração (sem reenviar os dados) com referência nova e substitui_referencia', async () => {
    const env = setup();
    env.provider.issueScript = () => rejectedOutcome('812', 'Usuário emitente bloqueado para emissão de DCe [Contribuinte de ICMS]');
    const declaration = await env.dce.service.create(env.dce.actor(), declarationInput());
    const first = await env.emit(declaration.id);
    expect(first.document).toMatchObject({ status: 'rejeitada', attempt: 1, rejection: { code: '812' } });
    env.provider.issueScript = () => outcome('processando');
    const preview = await env.dce.service.preview(env.dce.actor(), declaration.id);
    const retry = await env.issuance.retryAfterRejection(env.ctx(), first.document.id, { previewHash: preview.previewHash, idempotencyKey: 'chave-dce-m4-retry-0001' });
    expect(retry.document).toMatchObject({ attempt: 2, replacesReference: first.document.reference, status: 'processando' });
    expect(env.provider.issued.at(-1)?.replacesReference).toBe(first.document.reference);
  });

  it('"só os seus": o vendedor só emite a declaração que é dele; outra empresa não enxerga a declaração (404)', async () => {
    const env = setup();
    const mine = await env.dce.service.create(env.dce.actor('vendedor-1'), declarationInput());
    const theirs = await env.dce.service.create(env.dce.actor('vendedor-2'), declarationInput());
    const preview = await env.dce.service.preview(env.dce.actor('vendedor-2'), theirs.id);
    const denied = await failureOf(env.issuance.issue(env.ctx('vendedor-1', true), {
      origin: { kind: 'declaracao_conteudo', id: theirs.id }, type: 'dce', establishmentId: DCE_ESTABLISHMENT_ID, previewHash: preview.previewHash, idempotencyKey: 'chave-dce-m4-own-0001',
    }));
    expect(denied.code).toBe('ACCESS_OWN_ONLY');
    const crossCompany = await failureOf(env.issuance.issue(env.ctx('vendedor-1', false, OTHER_SCOPE), {
      origin: { kind: 'declaracao_conteudo', id: mine.id }, type: 'dce', establishmentId: DCE_ESTABLISHMENT_ID, previewHash: preview.previewHash, idempotencyKey: 'chave-dce-m4-cross-0001',
    }));
    expect(crossCompany.code).toBe('FISCAL_ORIGIN_NOT_FOUND');
    expect(env.provider.issued).toHaveLength(0);
  });

  it('o leitor só lê declaracao_conteudo; origem desconhecida e id mal formado dão o erro certo; o despachante entrega cada origem ao seu leitor', async () => {
    const dce = dceHarness();
    const reader = createDceOriginReader({ backend: dce.backend });
    const created = await dce.service.create(dce.actor('operador-9'), declarationInput());
    const snapshot = await reader.read(undefined, DCE_SCOPE, { kind: 'declaracao_conteudo', id: created.id }, { actorId: 'quem-emite' });
    expect(snapshot).toMatchObject({ kind: 'declaracao_conteudo', id: created.id, ownerUserId: 'operador-9', factDate: '2026-12-10', recipientPartyId: created.recipientPartyId, referencedDocumentId: null });
    expect((snapshot.payload as { dce: { items: unknown[] } }).dce.items).toHaveLength(2);
    expect((await failureOf(reader.read(undefined, DCE_SCOPE, { kind: 'manual', id: created.id }, { actorId: 'x' }))).code).toBe('FISCAL_ORIGIN_KIND_NOT_AVAILABLE');
    expect((await failureOf(reader.read(undefined, DCE_SCOPE, { kind: 'declaracao_conteudo', id: '11111111-1111-4111-8111-111111111111' }, { actorId: 'x' }))).code).toBe('FISCAL_ORIGIN_NOT_FOUND');
    expect((await failureOf(reader.read(undefined, DCE_SCOPE, { kind: 'declaracao_conteudo', id: 'nao-e-uuid' }, { actorId: 'x' }))).code).toBe('FISCAL_ORIGIN_NOT_FOUND');
    expect((await failureOf(reader.read(undefined, OTHER_SCOPE, { kind: 'declaracao_conteudo', id: created.id }, { actorId: 'x' }))).code).toBe('FISCAL_ORIGIN_NOT_FOUND');

    const other = fakeOrigins();
    const dispatch = dispatchFiscalOriginReaders({ declaracao_conteudo: reader }, other);
    expect((await dispatch.read(undefined, DCE_SCOPE, { kind: 'declaracao_conteudo', id: created.id }, { actorId: 'x' })).kind).toBe('declaracao_conteudo');
    expect((await dispatch.read(undefined, DCE_SCOPE, { kind: 'manual', id: 'abc' }, { actorId: 'x' })).kind).toBe('manual');
    expect(other.reads).toBe(1);
  });

  it('o compositor da DC-e só compõe dce de declaração; withDceComposer manda os outros modelos ao compositor deles', async () => {
    const env = setup();
    const declaration = await env.dce.service.create(env.dce.actor(), declarationInput());
    const reader = createDceOriginReader({ backend: env.dce.backend });
    const origin = await reader.read(undefined, DCE_SCOPE, { kind: 'declaracao_conteudo', id: declaration.id }, { actorId: 'x' });
    const dceComposer = createDceFiscalDocumentComposer({ capabilities: env.dce.capabilities, environment: environmentFromResolver(env.resolver) });
    const input = { scope: DCE_SCOPE, actorId: 'x', origin, type: 'nfe' as const, purpose: 'normal' as const, establishmentId: DCE_ESTABLISHMENT_ID, knownAt: new Date('2026-12-10T17:30:00Z') };
    expect((await failureOf(dceComposer.compose(undefined, input))).code).toBe('FISCAL_DOCUMENT_TYPE_INVALID');
    expect((await failureOf(dceComposer.compose(undefined, { ...input, type: 'dce', purpose: 'devolucao' }))).code).toBe('FISCAL_DOCUMENT_TYPE_INVALID');
    expect((await failureOf(dceComposer.compose(undefined, { ...input, type: 'dce', origin: { ...origin, kind: 'manual' } }))).code).toBe('FISCAL_ORIGIN_KIND_NOT_AVAILABLE');

    const base = fakeComposer();
    const combined = withDceComposer(base, dceComposer);
    expect((await combined.compose(undefined, { ...input, type: 'nfe', origin: { ...origin, kind: 'manual' } })).previewHash).toBe(base.previewHash());
    expect((await combined.compose(undefined, { ...input, type: 'dce' })).totals.documentCents).toBe(7666);
  });

  it('DC-e não gera AccountingEvent: sem tributo, sem valor fiscal a contabilizar, e o módulo contábil não conhece a DC-e', async () => {
    const env = setup();
    const declaration = await env.dce.service.create(env.dce.actor(), declarationInput());
    const { document } = await env.emit(declaration.id);
    const snapshot = await env.calcs.get(undefined, DCE_SCOPE, document.calculationId);
    expect(snapshot!.totalCents).toBe(0);
    expect(document.totals.withheldCents).toBe(0);
    const listFiles = (directory: string): string[] => readdirSync(directory).flatMap((name) => {
      const path = join(directory, name);
      return statSync(path).isDirectory() ? listFiles(path) : path.endsWith('.ts') ? [path] : [];
    });
    const source = (directory: string) => listFiles(join(fileURLToPath(new URL('../api/src/', import.meta.url)), directory)).map((file) => readFileSync(file, 'utf8')).join('\n');
    // H3: o módulo contábil não cria evento para DC-e; e a DC-e não importa o módulo contábil.
    expect(source('accounting-events')).not.toMatch(/declaracao_conteudo|\bdce\b|DC-e/iu);
    expect(source(join('fiscal', 'dce'))).not.toMatch(/accounting-events|AccountingEvent(Sink|Builder|Draft)/u);
  });
});
