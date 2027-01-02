import { describe, expect, it } from 'vitest';

import { FiscalIssuanceError, FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FakeFiscalProvider, SINTETICO_EST, calculations, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalActorContext, FiscalAuditEventInput, FiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import type { GateAnswer } from '../api/src/fiscal/release-gates/index.js';
import type { ProviderOutcome } from '../api/src/fiscal/providers/index.js';

/*
 * F4-102: o valor que a prefeitura (ou a SEFIN nacional) apurou e o que o DZ23 calculou ficam lado a lado na nota. A diferença é
 * gravada uma vez, entra na linha do tempo e na trilha, e não muda situação nem valores da nota. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };

/** Compositor de serviço: dois itens com ISS de 2 % (configuração de teste). */
type Extra = { informative?: boolean; factDate?: string; reforma?: { cbs: number; uf: number; mun: number }; payableCents?: number; withheldCents?: number };
function serviceComposer(options: Extra = {}): FiscalDocumentComposer & { previewHash(): string } {
  const base = fakeComposer();
  return {
    previewHash: base.previewHash,
    async compose(tx, input) {
      const composed = await base.compose(tx, input);
      const tax = (taxKind: 'iss' | 'cbs' | 'ibs_uf' | 'ibs_mun', baseCents: number, amountCents: number, informative: boolean) => (
        { taxKind, cst: null, baseCents, ratePpm: 20_000, amountCents, ruleId: 'regra-sintetico', ruleVersion: 1, informative, withheld: false });
      const line = (itemId: string, baseCents: number, amountCents: number) => ({ itemId, taxes: [
        tax('iss', baseCents, amountCents, options.informative ?? false),
        ...(options.reforma && itemId === '1' ? [tax('cbs', baseCents, options.reforma.cbs, false), tax('ibs_uf', baseCents, options.reforma.uf, false), tax('ibs_mun', baseCents, options.reforma.mun, false)] : []),
      ] });
      const withheldCents = options.withheldCents ?? 0;
      const totals = { ...composed.totals, withheldCents, expectedNetCents: (options.payableCents ?? composed.totals.documentCents) - withheldCents, ...(options.payableCents === undefined ? {} : { payableCents: options.payableCents }) };
      return { ...composed, totals, calculation: { ...composed.calculation, totalCents: 3_000 + (options.reforma ? options.reforma.cbs + options.reforma.uf + options.reforma.mun : 0),
        result: { items: [line('1', 100_000, 2_000), line('2', 50_000, 1_000)], totals: { iss: { amountCents: 3_000 }, ...(options.reforma ? { cbs: { amountCents: options.reforma.cbs }, ibs_uf: { amountCents: options.reforma.uf }, ibs_mun: { amountCents: options.reforma.mun } } : {}) } } } } as typeof composed;
    },
  };
}

const authorized = (apurado?: Record<string, unknown>): ProviderOutcome => outcome('autorizada', {
  number: '77', verificationCode: 'ABCD-SINTETICO', authorizedAt: '2026-12-10T15:00:01.000Z',
  raw: { estado: 'autorizado', ambiente: 'simulacao', ...(apurado ? { apurado_pela_autoridade: apurado } : {}) },
});

const OPEN = { open: true } as GateAnswer;
/** A data da operação deste teste (a trava de 2027 é provada em r27-trava-*.test.ts; aqui ela fica aberta). */
const originsOn = (factDate = '2026-12-10') => {
  const base = fakeOrigins();
  return { ...base, read: async (...args: Parameters<typeof base.read>) => ({ ...await base.read(...args), factDate }) };
};

let seq = 0;
function setup(options: Extra = {}) {
  let now = new Date(`${options.factDate ?? '2026-12-10'}T15:00:00.000Z`);
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const composer = serviceComposer(options);
  const service = new FiscalIssuanceService({
    backend, origins: originsOn(options.factDate), releaseGates: { ...productionReleaseGates, startsOn: '9999-12-31', screen: () => OPEN, check: () => OPEN }, composer, calculations: calculations(), providers: fakeResolver(provider), quota: fakeQuota(),
    clock: { now: () => new Date(now.getTime()) }, requestVault: syntheticRequestVault(),
  });
  const audits: FiscalAuditEventInput[] = [];
  const actor = (actorId = 'financeiro-1', ownOnly = false): FiscalActorContext => ({
    ...SCOPE, actorId, actorKind: 'pessoa', ownOnly, requestId: 'req-sintetico', audit: async (event) => { audits.push(event); },
  });
  const issue = () => {
    seq += 1;
    return service.issue(actor(), {
      origin: { kind: 'manual', id: `22222222-2222-4222-8222-${String(seq).padStart(12, '0')}` }, type: 'nfse', establishmentId: SINTETICO_EST,
      previewHash: composer.previewHash(), idempotencyKey: `chave-valor-da-autoridade-${seq}`,
    });
  };
  return { backend, provider, service, audits, actor, issue, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

const warnings = (events: ReadonlyArray<{ errorCode: string | null }>) => events.filter((event) => event.errorCode === 'FISCAL_AUTHORITY_VALUE_DIFFERS');

describe('F4-102: valor do DZ23 e valor apurado pela autoridade', () => {
  it('na emissão: grava os dois valores, avisa na linha do tempo e na trilha, e a nota fica como está', async () => {
    const env = setup();
    env.provider.issueScript = () => authorized({ vBC_cents: 150_000, vISSQN_cents: 3_002 });
    const { document } = await env.issue();
    expect(document).toMatchObject({ status: 'autorizada', totals: { documentCents: 10_000, withheldCents: 0, expectedNetCents: 10_000 } });
    const note = await env.service.get(env.actor(), document.id);
    expect(note.authorityDivergences).toEqual([
      { field: 'vISSQN', dz23Cents: 3_000, authorityCents: 3_002, detectedAt: '2026-12-10T15:00:00.000Z', reviewedAt: null, reviewedBy: null },
    ]);
    expect(warnings(note.timeline)).toEqual([expect.objectContaining({
      kind: 'emissao', result: 'alerta', statusBefore: 'autorizada', statusAfter: 'autorizada',
      message: 'A prefeitura apurou valor do ISS de R$ 30,02 e o DZ23 calculou R$ 30,00. A nota e o financeiro não mudaram: confira com o contador.',
    })]);
    expect(env.audits.filter((event) => event.action === 'fiscal.issue.authority_difference')).toEqual([expect.objectContaining({
      recordId: document.id, after: { divergences: [{ field: 'vISSQN', dz23Cents: 3_000, authorityCents: 3_002 }] },
    })]);
  });

  it('na reconsulta: a nota autorizada depois também é comparada, uma vez só', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('processando');
    const { document } = await env.issue();
    expect((await env.service.get(env.actor(), document.id)).authorityDivergences).toEqual([]);
    env.provider.consultScript = () => authorized({ vBC_cents: 149_999, vISSQN_cents: 2_999 });
    env.advance(60_000);
    await env.service.refresh(env.actor(), document.id);
    await env.service.refresh(env.actor(), document.id);
    const note = await env.service.get(env.actor(), document.id);
    expect(note.authorityDivergences.map(({ field, dz23Cents, authorityCents }) => [field, dz23Cents, authorityCents])).toEqual([['vBC', 150_000, 149_999], ['vISSQN', 3_000, 2_999]]);
    expect(warnings(note.timeline)).toHaveLength(1);
  });

  it('o mesmo campo informado de novo, com outro valor, mantém o primeiro registro e não cria outro', async () => {
    const env = setup();
    env.provider.issueScript = () => authorized({ vISSQN_cents: 3_002 });
    const { document } = await env.issue();
    const { repository } = env.backend;
    const again = await repository.recordAuthorityDivergences(undefined, SCOPE, document.id,
      [{ field: 'vISSQN', dz23Cents: 3_000, authorityCents: 3_050 }, { field: 'vBC', dz23Cents: 150_000, authorityCents: 150_001 }], new Date('2026-12-11T15:00:00.000Z'));
    expect(again.map((item) => item.field)).toEqual(['vBC']);
    expect((await env.service.get(env.actor(), document.id)).authorityDivergences.map((item) => [item.field, item.authorityCents])).toEqual([['vBC', 150_001], ['vISSQN', 3_002]]);
  });

  it('valores iguais, ausentes ou fora do formato não geram aviso; sem cobrança de ISS só a base é comparada', async () => {
    for (const apurado of [undefined, { vBC_cents: 150_000, vISSQN_cents: 3_000 }, { vISSQN_cents: '3002' }, { vISSQN_cents: 30.02 }, { vISSQN_cents: -1 }, { outro_cents: 9 }]) {
      const env = setup();
      env.provider.issueScript = () => authorized(apurado);
      const { document } = await env.issue();
      const note = await env.service.get(env.actor(), document.id);
      expect(note.authorityDivergences, JSON.stringify(apurado)).toEqual([]);
      expect(warnings(note.timeline)).toEqual([]);
    }
    const env = setup({ informative: true });
    env.provider.issueScript = () => authorized({ vBC_cents: 150_000, vISSQN_cents: 0 });
    const { document } = await env.issue();
    expect((await env.service.get(env.actor(), document.id)).authorityDivergences).toEqual([]);
  });

  it('total, CBS e IBS: compara com o que foi cobrado; antes da cobrança o total é o líquido, sem o destaque', async () => {
    const reforma = { cbs: 90, uf: 5, mun: 5 };
    const found = async (options: Extra, apurado: Record<string, unknown>) => {
      const env = setup(options);
      env.provider.issueScript = () => authorized(apurado);
      const { document } = await env.issue();
      expect(document.status).toBe('autorizada');
      const note = await env.service.get(env.actor(), document.id);
      return note.authorityDivergences.map(({ field, dz23Cents, authorityCents }) => [field, dz23Cents, authorityCents]);
    };
    const charged = { reforma, factDate: '2027-03-01', payableCents: 10_100 };
    const highlighted = { reforma, factDate: '2027-02-28' };
    expect(await found(charged, { vLiq_cents: 10_000, vCBS_cents: 90, vIBSTot_cents: 10, vTotNF_cents: 10_100 })).toEqual([]);
    expect(await found(charged, { vLiq_cents: 10_000, vCBS_cents: 104, vIBSTot_cents: 11, vTotNF_cents: 10_115 })).toEqual([['vCBS', 90, 104], ['vIBSTot', 10, 11], ['vTotNF', 10_100, 10_115]]);
    expect(await found({ ...charged, withheldCents: 150 }, { vLiq_cents: 9_850, vTotNF_cents: 9_950 })).toEqual([]);
    expect(await found(highlighted, { vLiq_cents: 10_000, vCBS_cents: 90, vIBSTot_cents: 10, vTotNF_cents: 10_100 })).toEqual([]);
    expect(await found(highlighted, { vLiq_cents: 9_900, vCBS_cents: 91, vTotNF_cents: 10_001 })).toEqual([['vCBS', 90, 91], ['vLiq', 10_000, 9_900]]);
    // A loja não cobrou CBS nem IBS, e a autoridade apurou: a diferença aparece, e não some por falta da linha no cálculo.
    expect(await found({ factDate: '2027-03-01' }, { vCBS_cents: 104, vIBSTot_cents: 1, vTotNF_cents: 10_105 })).toEqual([['vCBS', 0, 104], ['vIBSTot', 0, 1], ['vTotNF', 10_000, 10_105]]);
  });

  it('o aviso escrito pelo emissor entra na linha do tempo da nota, junto com o do DZ23, e um texto repetido aparece uma vez', async () => {
    const env = setup();
    env.provider.issueScript = () => ({ ...authorized(), raw: {
      avisos_dz23: [{ campo: 'documento.x', motivo: 'o emissor não recebe' }],
      avisos: [{ codigo: 'TOTAL_COM_CBS_IBS_DE_TESTE', mensagem: 'O total inclui o destaque (SINTETICO)' }, { codigo: 'OUTRO', mensagem: 'O total inclui o destaque (SINTETICO)' }, { codigo: 'SEM_TEXTO' }],
    } });
    const { document } = await env.issue();
    const messages = (await env.service.get(env.actor(), document.id)).timeline.map((event) => event.message ?? '').filter((text) => text.includes('SINTETICO'));
    expect(messages).toEqual(['A nota saiu sem dado que o emissor não recebe — documento.x: o emissor não recebe. Aviso do emissor fiscal — O total inclui o destaque (SINTETICO).']);
  });

  it('conferir: registra quem e quando, repetir não muda nada, e a nota de outra pessoa responde como inexistente', async () => {
    const env = setup();
    env.provider.issueScript = () => authorized({ vISSQN_cents: 3_002 });
    const { document } = await env.issue();
    env.advance(3_600_000);
    const reviewed = await env.service.reviewAuthorityDivergences(env.actor('contador-1'), document.id);
    expect(reviewed).toEqual([expect.objectContaining({ field: 'vISSQN', reviewedAt: '2026-12-10T16:00:00.000Z', reviewedBy: 'contador-1' })]);
    env.advance(3_600_000);
    expect(await env.service.reviewAuthorityDivergences(env.actor('financeiro-1'), document.id)).toEqual(reviewed);
    expect(env.audits.filter((event) => event.action === 'fiscal.issue.authority_difference_review')).toHaveLength(1);
    await expect(env.service.reviewAuthorityDivergences(env.actor('vendedor-9', true), document.id)).rejects.toBeInstanceOf(FiscalIssuanceError);
    expect((await env.service.get(env.actor(), document.id)).status).toBe('autorizada');
  });
});
