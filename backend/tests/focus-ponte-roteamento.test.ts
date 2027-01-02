import { describe, expect, it } from 'vitest';

import { FiscalProfileError, FiscalProfileService, inMemoryFiscalProfileBackend } from '../api/src/fiscal/profile/index.js';
import { chooseFiscalProvider, createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { profilesFromService } from '../api/src/fiscal/providers/routing-sources.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FiscalProfileActorContext } from '../api/src/fiscal/profile/index.js';
import type { DocumentKind, FiscalProviderClientV2, FiscalProviderId, ProviderCapabilities } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import type { FiscalRoutingProfile } from '../api/src/fiscal/providers/router.js';

/*
 * F4-FOCUS-PONTE: escolher a Focus por estabelecimento E por modelo é só configuração (perfil fiscal, C2), sem reescrever
 * nada: o padrão continua open_notas_br; a Focus escolhida para um modelo leva só ele; trocar de volta é outra versão do
 * perfil; a nota segue consultada no emissor que a emitiu; modelo que a Focus não cobre, com a Focus escolhida, recusa
 * dizendo que ele só sai pelo open_notas_br. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-SINTETICA' };
const EST = '11111111-1111-4111-8111-111111111111';

function fakeClient(id: FiscalProviderId, documentTypes: DocumentKind[]): FiscalProviderClientV2 {
  const capabilities: ProviderCapabilities = {
    documentTypes, cancel: true, correctionLetter: true, voidNumbers: true, manifest: true, receivedDistribution: true, contingency: 'nenhuma', webhook: false, byModel: {},
  };
  return { id, capabilities: () => capabilities } as unknown as FiscalProviderClientV2;
}

const ALL: DocumentKind[] = ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas'];

function router(profile: FiscalRoutingProfile | null, focusTypes: DocumentKind[] = ALL) {
  const focus = fakeClient('focus_nfe', focusTypes);
  const open = fakeClient('open_notas_br', ALL);
  return createFiscalProviderRouter({
    providers: { get: (id) => (id === 'focus_nfe' ? focus : open), isSimulator: () => true },
    connections: { credential: async () => ({ apiKey: 'chave-SINTETICA' }) },
    establishments: { find: async () => ({ id: EST, cnpj: '11222333000181', active: true }) },
    profiles: { current: async () => profile },
  });
}

const errorOf = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as Error & { code: string });

describe('F4-FOCUS-PONTE: Focus por estabelecimento e por modelo (roteador)', () => {
  it('(a) padrão: sem perfil, ou sem reserva, todo modelo vai ao open_notas_br', async () => {
    for (const type of ALL) {
      expect((await router(null).forIssue(SCOPE, { type, establishmentId: EST, cityIbge: null })).providerId).toBe('open_notas_br');
      expect(chooseFiscalProvider({ fiscalProviderOverride: null, fiscalProviderModels: null, emissionEnvironment: 'homologacao' }, type)).toBe('open_notas_br');
    }
  });

  it('(b) Focus escolhida só para CT-e e MDF-e: esses vão à Focus; os outros seguem no open_notas_br', async () => {
    const profile: FiscalRoutingProfile = { fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['cte', 'mdfe'], emissionEnvironment: 'homologacao' };
    expect((await router(profile).forIssue(SCOPE, { type: 'cte', establishmentId: EST, cityIbge: null })).providerId).toBe('focus_nfe');
    expect((await router(profile).forIssue(SCOPE, { type: 'mdfe', establishmentId: EST, cityIbge: null })).providerId).toBe('focus_nfe');
    expect((await router(profile).forIssue(SCOPE, { type: 'nfe', establishmentId: EST, cityIbge: null })).providerId).toBe('open_notas_br');
    expect((await router(profile).forIssue(SCOPE, { type: 'nfcom', establishmentId: EST, cityIbge: null })).providerId).toBe('open_notas_br');
  });

  it('reserva sem lista (como antes): todos os modelos saem pela Focus', async () => {
    const profile: FiscalRoutingProfile = { fiscalProviderOverride: 'focus_nfe', emissionEnvironment: 'homologacao' };
    for (const type of ALL) expect((await router(profile).forIssue(SCOPE, { type, establishmentId: EST, cityIbge: null })).providerId).toBe('focus_nfe');
  });

  it('(c) trocar de volta é só configuração; a nota emitida segue no emissor que a emitiu', async () => {
    const back: FiscalRoutingProfile = { fiscalProviderOverride: null, emissionEnvironment: 'homologacao' };
    const r = router(back);
    expect((await r.forIssue(SCOPE, { type: 'cte', establishmentId: EST, cityIbge: null })).providerId).toBe('open_notas_br');
    const emittedByFocus = await r.forDocument(SCOPE, { providerId: 'focus_nfe', environment: 'simulacao', establishmentId: EST, type: 'cte' });
    expect(emittedByFocus.providerId).toBe('focus_nfe');
  });

  it('(d) modelo que a Focus não cobre, com a Focus escolhida: recusa clara de que ele só sai pelo open_notas_br', async () => {
    const profile: FiscalRoutingProfile = { fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['nfgas'], emissionEnvironment: 'homologacao' };
    const error = await errorOf(router(profile, ['nfe', 'cte']).forIssue(SCOPE, { type: 'nfgas', establishmentId: EST, cityIbge: null }));
    expect(error?.code).toBe('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
    expect(error?.message).toContain('só sai pelo emissor fiscal');
    expect(error?.message).toContain('Nada foi enviado');
  });
});

function profileSetup() {
  let now = new Date('2026-12-01T12:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const backend = inMemoryFiscalProfileBackend({ clock });
  backend.memory.addEstablishment(SCOPE, EST);
  const service = new FiscalProfileService({ backend, clock });
  const events: AuditEvent[] = [];
  const ctx: FiscalProfileActorContext = { scope: SCOPE, actorId: 'dono-SINTETICO', audit: async (event) => { events.push(event); } };
  let seq = 0;
  const key = () => `chave-focus-ponte-${++seq}-SINTETICO`;
  return { service, ctx, key, events, clock, advance: () => { now = new Date(now.getTime() + 60_000); } };
}

describe('F4-FOCUS-PONTE: Focus por modelo no perfil fiscal (prévia, confirmação, trilha)', () => {
  it('liga a Focus só para CT-e e MDF-e com prévia e confirmação; o roteador lê a lista; desligar limpa a lista', async () => {
    const { service, ctx, key, events, clock, advance } = profileSetup();
    await service.changeRegime(ctx, EST, { regime: 'lucro_presumido', validFrom: '2026-01-01', reason: 'Abertura SINTETICA' }, key());
    advance();
    const input = { fiscalProviderOverride: 'focus_nfe' as const, fiscalProviderModels: ['mdfe', 'cte'] as DocumentKind[], validFrom: '2026-12-01', reason: 'Ponte Focus SINTETICA' };
    const preview = await service.previewActivation(SCOPE, EST, input);
    expect(preview.proposed).toMatchObject({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['cte', 'mdfe'] });
    expect(preview.effects.join(' ')).toContain('CT-e, MDF-e');
    expect(preview.effects.join(' ')).toContain('os outros modelos continuam no emissor padrão');
    const on = await service.activate(ctx, EST, { ...input, previewHash: preview.previewHash }, key());
    expect(on).toMatchObject({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['cte', 'mdfe'] });
    expect(events.at(-1)?.after).toMatchObject({ fiscalProviderModels: ['cte', 'mdfe'] });

    const profiles = profilesFromService(service, { find: async () => ({ id: EST, cnpj: '11222333000181', active: true, timeZone: 'America/Sao_Paulo', isHeadOffice: true }) }, clock);
    expect(await profiles.current(SCOPE, EST)).toMatchObject({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['cte', 'mdfe'] });

    advance();
    const offInput = { fiscalProviderOverride: null, validFrom: '2026-12-02', reason: 'Volta ao open_notas_br SINTETICO' };
    const offPreview = await service.previewActivation(SCOPE, EST, offInput);
    expect(offPreview.effects.join(' ')).toContain('voltam para o emissor padrão');
    const off = await service.activate(ctx, EST, { ...offInput, previewHash: offPreview.previewHash }, key());
    expect(off).toMatchObject({ fiscalProviderOverride: null, fiscalProviderModels: null });
  });

  it('C7 (auditoria Codex O6): a prévia mostra TODAS as vigências que a confirmação altera; nada mudando, prévia e confirmação recusam sem duplicar a história', async () => {
    const { service, ctx, key, clock, advance } = profileSetup();
    const confirm = async (input: { fiscalProviderOverride: 'focus_nfe'; fiscalProviderModels: DocumentKind[]; validFrom: string; reason: string }) => {
      advance();
      const preview = await service.previewActivation(SCOPE, EST, input);
      return { preview, saved: await service.activate(ctx, EST, { ...input, previewHash: preview.previewHash }, key()) };
    };
    await service.changeRegime(ctx, EST, { regime: 'lucro_presumido', validFrom: '2026-01-01', reason: 'Abertura SINTETICA' }, key());
    await confirm({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['nfe'], validFrom: '2026-12-01', reason: 'NF-e pela Focus SINTETICO' });
    await confirm({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['mdfe'], validFrom: '2027-01-01', reason: 'MDF-e pela Focus SINTETICO' });

    // Sequência do relatório: NF-e na vigência atual, MDF-e na seguinte; pedir ['nfe'] desde 2026-12-01.
    advance();
    const input = { fiscalProviderOverride: 'focus_nfe' as const, fiscalProviderModels: ['nfe'] as DocumentKind[], validFrom: '2026-12-01', reason: 'Só NF-e SINTETICO' };
    const preview = await service.previewActivation(SCOPE, EST, input);
    expect(preview.effects.join(' ')).not.toContain('Nada muda');
    expect(preview.affected).toEqual([
      expect.objectContaining({ validFrom: '2027-01-01', validTo: null, current: expect.objectContaining({ fiscalProviderModels: ['mdfe'] }),
        proposed: expect.objectContaining({ fiscalProviderModels: ['nfe'] }) }),
    ]);
    expect(preview.effects.join(' ')).toContain('2027-01-01');
    expect(preview.effects.join(' ')).toContain('MDF-e');
    await service.activate(ctx, EST, { ...input, previewHash: preview.previewHash }, key());
    expect((await service.profileAt(SCOPE, EST, '2027-02-01', clock.now())).fiscalProviderModels).toEqual(['nfe']);

    // Listas idênticas em todas as vigências: prévia e confirmação recusam; a história não cresce.
    const before = (await service.history(SCOPE, EST)).length;
    advance();
    expect((await errorOf(service.previewActivation(SCOPE, EST, input)))?.code).toBe('FISCAL_PROFILE_UNCHANGED');
    expect((await errorOf(service.activate(ctx, EST, { ...input, previewHash: preview.previewHash }, key())))?.code).toBe('FISCAL_PROFILE_UNCHANGED');
    expect((await service.history(SCOPE, EST)).length).toBe(before);

    // Comparação por conteúdo, sem depender da ordem pedida.
    await confirm({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['cte', 'mdfe'], validFrom: '2026-12-01', reason: 'CT-e e MDF-e SINTETICO' });
    const count = (await service.history(SCOPE, EST)).length;
    advance();
    const reordered = { fiscalProviderOverride: 'focus_nfe' as const, fiscalProviderModels: ['mdfe', 'cte'] as DocumentKind[], validFrom: '2026-12-01', reason: 'Mesma lista SINTETICO' };
    expect((await errorOf(service.previewActivation(SCOPE, EST, reordered)))?.code).toBe('FISCAL_PROFILE_UNCHANGED');
    expect((await service.history(SCOPE, EST)).length).toBe(count);
  });

  it('C7: só a vigência futura muda → só ela é regravada; a prévia vence se a vigência futura mudar antes da confirmação', async () => {
    const { service, ctx, key, clock, advance } = profileSetup();
    await service.changeRegime(ctx, EST, { regime: 'lucro_presumido', validFrom: '2026-01-01', reason: 'Abertura SINTETICA' }, key());
    advance();
    const on = { fiscalProviderOverride: 'focus_nfe' as const, fiscalProviderModels: ['nfe'] as DocumentKind[], validFrom: '2026-12-01', reason: 'NF-e SINTETICO' };
    await service.activate(ctx, EST, { ...on, previewHash: (await service.previewActivation(SCOPE, EST, on)).previewHash }, key());
    advance();
    const future = { ...on, fiscalProviderModels: ['mdfe'] as DocumentKind[], validFrom: '2027-01-01', reason: 'MDF-e SINTETICO' };
    await service.activate(ctx, EST, { ...future, previewHash: (await service.previewActivation(SCOPE, EST, future)).previewHash }, key());

    advance();
    const preview = await service.previewActivation(SCOPE, EST, on);
    advance();
    const later = { ...on, fiscalProviderModels: ['cte'] as DocumentKind[], validFrom: '2027-01-01', reason: 'CT-e SINTETICO' };
    await service.activate(ctx, EST, { ...later, previewHash: (await service.previewActivation(SCOPE, EST, later)).previewHash }, key());
    advance();
    expect((await errorOf(service.activate(ctx, EST, { ...on, previewHash: preview.previewHash }, key())))?.code).toBe('FISCAL_PREVIEW_STALE');
    expect((await service.profileAt(SCOPE, EST, '2027-02-01', clock.now())).fiscalProviderModels).toEqual(['cte']);
  });

  it('recusa lista vazia, modelo desconhecido, repetido ou lista sem a reserva ligada', async () => {
    const { service, ctx, key, advance } = profileSetup();
    await service.changeRegime(ctx, EST, { regime: 'lucro_presumido', validFrom: '2026-01-01', reason: 'Abertura SINTETICA' }, key());
    advance();
    for (const models of [[], ['bpe'], ['cte', 'cte']] as unknown as DocumentKind[][]) {
      const error = await errorOf(service.previewActivation(SCOPE, EST, { fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: models, validFrom: '2026-12-01', reason: 'x SINTETICO' }));
      expect(error).toBeInstanceOf(FiscalProfileError);
      expect(error?.code).toBe('FISCAL_PROFILE_INVALID');
    }
    const loose = await errorOf(service.previewActivation(SCOPE, EST, { fiscalProviderModels: ['cte'], validFrom: '2026-12-01', reason: 'x SINTETICO' }));
    expect(loose?.code).toBe('FISCAL_PROFILE_INVALID');
  });
});
