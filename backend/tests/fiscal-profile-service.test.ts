import { describe, expect, it } from 'vitest';

import {
  FiscalProfileError,
  FiscalProfileService,
  inMemoryFiscalProfileBackend,
  profileDefaultsFor,
  profileFromCompanyRegime,
} from '../api/src/fiscal/profile/index.js';
import { TAX_REGIMES } from '../api/src/fiscal/tax-rules/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FiscalProfileActorContext } from '../api/src/fiscal/profile/index.js';

/*
 * F4-C2: perfil fiscal do estabelecimento, versionado e bi-temporal (serviço com repositório em memória e relógio
 * injetado). Vigência (validFrom/validTo) × conhecimento (recordedAt/supersededAt). Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO', companyId: 'company-A-SINTETICO' };
const OTHER = { tenantId: 'tenant-SINTETICO', companyId: 'company-B-SINTETICO' };
const EST = '11111111-1111-4111-8111-111111111111';
const EST_B = '22222222-2222-4222-8222-222222222222';

function fakeClock(start: string) {
  let current = new Date(start);
  return { now: () => new Date(current.getTime()), set: (value: string) => { current = new Date(value); } };
}

function setup() {
  const clock = fakeClock('2026-12-01T12:00:00.000Z');
  const backend = inMemoryFiscalProfileBackend({ clock });
  backend.memory.addEstablishment(SCOPE, EST);
  backend.memory.addEstablishment(OTHER, EST_B);
  const service = new FiscalProfileService({ backend, clock });
  const events: AuditEvent[] = [];
  const ctx: FiscalProfileActorContext = { scope: SCOPE, actorId: 'contador-SINTETICO', audit: async (event) => { events.push(event); } };
  let seq = 0;
  const key = () => `chave-c2-servico-${++seq}-SINTETICO`;
  return { clock, backend, service, events, ctx, key };
}

const rejection = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as FiscalProfileError);

describe('F4-C2: perfil fiscal versionado (vigência × conhecimento)', () => {
  it('mudança de regime em 2027-01-01 não muda nota de 2026', async () => {
    const { clock, service, ctx, key } = setup();
    await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'Abertura SINTETICO' }, key());
    clock.set('2026-12-02T12:00:00.000Z');
    const changed = await service.changeRegime(ctx, EST, { regime: 'lucro_presumido', validFrom: '2027-01-01', reason: 'Exclusão do Simples SINTETICO' }, key());
    expect(changed).toMatchObject({ regime: 'lucro_presumido', crt: '3', pisCofinsRegime: 'cumulativo', ibsCbsRegime: 'regular', validFrom: '2027-01-01', validTo: null });

    const knownAt = clock.now();
    const in2026 = await service.profileAt(SCOPE, EST, '2026-12-31', knownAt);
    expect(in2026).toMatchObject({ regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples', validFrom: '2026-01-01', validTo: '2027-01-01' });
    const in2027 = await service.profileAt(SCOPE, EST, '2027-01-01', knownAt);
    expect(in2027.regime).toBe('lucro_presumido');
  });

  it('profileAt com knownAt anterior à correção devolve o regime antigo', async () => {
    const { clock, service, ctx, key } = setup();
    await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'Cadastro SINTETICO' }, key());
    const beforeCorrection = clock.now();
    clock.set('2026-12-15T09:00:00.000Z');
    await service.changeRegime(ctx, EST, { regime: 'lucro_real', validFrom: '2026-01-01', reason: 'Correção SINTETICO: a empresa nunca foi do Simples' }, key());

    expect((await service.profileAt(SCOPE, EST, '2026-06-01', beforeCorrection)).regime).toBe('simples_nacional');
    const now = await service.profileAt(SCOPE, EST, '2026-06-01', clock.now());
    expect(now).toMatchObject({ regime: 'lucro_real', crt: '3', pisCofinsRegime: 'nao_cumulativo', changedBy: 'contador-SINTETICO' });
    // A versão antiga continua na história, fechada no instante da correção.
    const history = await service.history(SCOPE, EST);
    const old = history.find((row) => row.regime === 'simples_nacional');
    expect(old?.supersededAt).toBe('2026-12-15T09:00:00.000Z');
  });

  it('mudança no meio preserva a mudança futura já gravada', async () => {
    const { clock, service, ctx, key } = setup();
    await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'Cadastro SINTETICO' }, key());
    clock.set('2026-12-02T00:00:00.000Z');
    await service.changeRegime(ctx, EST, { regime: 'lucro_real', validFrom: '2027-01-01', reason: 'Futuro SINTETICO' }, key());
    clock.set('2026-12-03T00:00:00.000Z');
    await service.changeRegime(ctx, EST, { regime: 'lucro_presumido', validFrom: '2026-07-01', reason: 'Meio SINTETICO' }, key());
    const at = clock.now();
    expect((await service.profileAt(SCOPE, EST, '2026-06-30', at)).regime).toBe('simples_nacional');
    expect(await service.profileAt(SCOPE, EST, '2026-07-01', at)).toMatchObject({ regime: 'lucro_presumido', validTo: '2027-01-01' });
    expect((await service.profileAt(SCOPE, EST, '2027-01-01', at)).regime).toBe('lucro_real');
  });

  it('empresa sem regime → FISCAL_PROFILE_MISSING com próxima ação', async () => {
    const { service, clock } = setup();
    const error = await rejection(service.profileAt(SCOPE, EST, '2026-12-10', clock.now()));
    expect(error).toBeInstanceOf(FiscalProfileError);
    expect(error?.code).toBe('FISCAL_PROFILE_MISSING');
    expect(error?.message).toContain('Configure o regime tributário');
  });

  it('backfill cria versão a partir do tax_regime', () => {
    expect(profileFromCompanyRegime('simples_nacional')).toEqual({
      regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples', issRetentionDefault: false, nfceCscConfigured: false,
      fiscalProviderOverride: null, fiscalProviderModels: null, emissionEnvironment: 'homologacao', validFrom: '2026-01-01', validTo: null, reason: 'migracao F4',
    });
    expect(profileFromCompanyRegime('lucro_real')).toMatchObject({ crt: '3', pisCofinsRegime: 'nao_cumulativo', ibsCbsRegime: 'regular' });
    expect(profileFromCompanyRegime('mei')).toMatchObject({ crt: '4', pisCofinsRegime: 'simples' });
    // Sem regime (ou fora da lista): nenhuma versão; a emissão recusa com FISCAL_PROFILE_MISSING.
    expect(profileFromCompanyRegime(null)).toBeNull();
    expect(profileFromCompanyRegime('regime-inventado')).toBeNull();
    for (const regime of TAX_REGIMES) expect(profileDefaultsFor(regime).crt).toMatch(/^[1-4]$/u);
  });

  it('CRT incoerente com o regime → FISCAL_PROFILE_INVALID; estabelecimento de outra empresa → 404', async () => {
    const { service, ctx, key } = setup();
    const invalid = await rejection(service.changeRegime(ctx, EST, { regime: 'lucro_real', crt: '1', validFrom: '2026-01-01', reason: 'SINTETICO' }, key()));
    expect(invalid?.code).toBe('FISCAL_PROFILE_INVALID');
    const foreign = await rejection(service.changeRegime(ctx, EST_B, { regime: 'lucro_real', validFrom: '2026-01-01', reason: 'SINTETICO' }, key()));
    expect(foreign?.code).toBe('FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND');
    const date = await rejection(service.changeRegime(ctx, EST, { regime: 'lucro_real', validFrom: '2026-02-30', reason: 'SINTETICO' }, key()));
    expect(date?.code).toBe('FISCAL_PROFILE_DATE_INVALID');
  });

  it.each([
    ['MEI com CRT 1', { regime: 'mei', crt: '1' }],
    ['MEI com CRT 2', { regime: 'mei', crt: '2' }],
    ['Lucro Presumido não cumulativo', { regime: 'lucro_presumido', pisCofinsRegime: 'nao_cumulativo' }],
    ['imune/isenta não cumulativa', { regime: 'imune_isenta', pisCofinsRegime: 'nao_cumulativo' }],
  ])('A-03: %s → FISCAL_PROFILE_INVALID', async (_label, change) => {
    const { service, ctx, key } = setup();
    const invalid = await rejection(service.changeRegime(ctx, EST, { ...change, validFrom: '2026-01-01', reason: 'SINTETICO' } as Parameters<typeof service.changeRegime>[2], key()));
    expect(invalid?.code).toBe('FISCAL_PROFILE_INVALID');
  });

  it('A-03: MEI com CRT 4 e Presumido cumulativo continuam válidos', async () => {
    const { service, ctx, key } = setup();
    await expect(service.changeRegime(ctx, EST, { regime: 'mei', crt: '4', validFrom: '2026-01-01', reason: 'SINTETICO' }, key())).resolves.toMatchObject({ crt: '4' });
    await expect(service.changeRegime(ctx, EST, { regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo', validFrom: '2026-01-01', reason: 'SINTETICO' }, key()))
      .resolves.toMatchObject({ pisCofinsRegime: 'cumulativo' });
  });

  it('mesma chave e mesmo pedido → mesma versão; outro pedido → 409; trilha fiscal_rule.* na mesma transação', async () => {
    const { service, ctx, key, events } = setup();
    const k = key();
    const first = await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'SINTETICO' }, k);
    const again = await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'SINTETICO' }, k);
    expect(again.id).toBe(first.id);
    const conflict = await rejection(service.changeRegime(ctx, EST, { regime: 'lucro_real', validFrom: '2026-01-01', reason: 'SINTETICO' }, k));
    expect(conflict?.code).toBe('FISCAL_PROFILE_IDEMPOTENCY_CONFLICT');
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.profile.change']);
    expect(events[0]).toMatchObject({ resource: 'fiscal_profile_versions', after: { regime: 'simples_nacional', validFrom: '2026-01-01' } });
  });

  it('knownAt no futuro → FISCAL_KNOWN_AT_IN_FUTURE', async () => {
    const { service, ctx, key, clock } = setup();
    await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'SINTETICO' }, key());
    const future = new Date(clock.now().getTime() + 60_000);
    expect((await rejection(service.profileAt(SCOPE, EST, '2026-12-10', future)))?.code).toBe('FISCAL_KNOWN_AT_IN_FUTURE');
  });
});

describe('F4-C2: ligar produção e a reserva Focus (prévia + confirmação ligada ao previewHash)', () => {
  it('padrão: homologação e sem reserva (open_notas_br, DEC-69); confirmação com a prévia liga produção', async () => {
    const { clock, service, ctx, key, events } = setup();
    await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'SINTETICO' }, key());
    expect(await service.profileAt(SCOPE, EST, '2026-12-01', clock.now())).toMatchObject({ emissionEnvironment: 'homologacao', fiscalProviderOverride: null });

    clock.set('2026-12-05T10:00:00.000Z');
    const input = { emissionEnvironment: 'producao' as const, validFrom: '2026-12-05', reason: 'Dono liga produção SINTETICO' };
    const preview = await service.previewActivation(SCOPE, EST, input);
    expect(preview).toMatchObject({ current: { emissionEnvironment: 'homologacao' }, proposed: { emissionEnvironment: 'producao', fiscalProviderOverride: null } });
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.effects.join(' ')).toContain('produção');

    const stale = await rejection(service.activate(ctx, EST, { ...input, previewHash: 'f'.repeat(64) }, key()));
    expect(stale?.code).toBe('FISCAL_PREVIEW_STALE');
    const on = await service.activate(ctx, EST, { ...input, previewHash: preview.previewHash }, key());
    expect(on).toMatchObject({ emissionEnvironment: 'producao', regime: 'simples_nacional', validFrom: '2026-12-05' });
    expect((await service.profileAt(SCOPE, EST, '2026-12-04', clock.now())).emissionEnvironment).toBe('homologacao');
    expect(events.at(-1)?.action).toBe('fiscal_rule.profile.activation');
  });

  it('a prévia vence se o perfil mudar antes da confirmação; ligar a reserva propaga para a mudança futura', async () => {
    const { clock, service, ctx, key } = setup();
    await service.changeRegime(ctx, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'SINTETICO' }, key());
    const input = { fiscalProviderOverride: 'focus_nfe' as const, validFrom: '2026-12-01', reason: 'Reserva SINTETICO' };
    const preview = await service.previewActivation(SCOPE, EST, input);
    clock.set('2026-12-02T00:00:00.000Z');
    await service.changeRegime(ctx, EST, { regime: 'lucro_presumido', validFrom: '2027-01-01', reason: 'SINTETICO' }, key());
    expect((await rejection(service.activate(ctx, EST, { ...input, previewHash: preview.previewHash }, key())))?.code).toBe('FISCAL_PREVIEW_STALE');

    clock.set('2026-12-03T00:00:00.000Z');
    const fresh = await service.previewActivation(SCOPE, EST, input);
    await service.activate(ctx, EST, { ...input, previewHash: fresh.previewHash }, key());
    const at = clock.now();
    expect(await service.profileAt(SCOPE, EST, '2026-12-10', at)).toMatchObject({ fiscalProviderOverride: 'focus_nfe', regime: 'simples_nacional' });
    expect(await service.profileAt(SCOPE, EST, '2027-02-01', at)).toMatchObject({ fiscalProviderOverride: 'focus_nfe', regime: 'lucro_presumido' });
  });

  it('sem perfil não liga nada; pedido vazio → 400', async () => {
    const { service, ctx, key } = setup();
    expect((await rejection(service.previewActivation(SCOPE, EST, { emissionEnvironment: 'producao', validFrom: '2026-12-01', reason: 'SINTETICO' })))?.code)
      .toBe('FISCAL_PROFILE_MISSING');
    expect((await rejection(service.activate(ctx, EST, { validFrom: '2026-12-01', reason: 'SINTETICO', previewHash: 'a'.repeat(64) }, key())))?.code)
      .toBe('FISCAL_ACTIVATION_EMPTY');
  });
});
