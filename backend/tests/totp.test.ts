import { describe, expect, it } from 'vitest';

import {
  InMemoryTotpRepository,
  PostgresTotpRepository,
  TotpError,
  TotpService,
  base32Decode,
  base32Encode,
  buildOtpauthUrl,
  generateRecoveryCodes,
  hotp,
  normalizeRecoveryCode,
  totp,
  verifyTotp,
} from '../api/src/auth/totp/index.js';

import type { TotpLoginContext } from '../api/src/auth/totp/index.js';

/*
 * F1-E3: verificação em duas etapas por TOTP (RFC 6238, SHA-1, 6 dígitos, 30 s, janela ±1).
 * HOTP/TOTP feitos com node:crypto, sem biblioteca. Relógio sempre injetado.
 */

// RFC 6238, anexo B: segredo ASCII "12345678901234567890" (SHA-1).
const rfcSecret = Buffer.from('12345678901234567890', 'ascii');
const rfcSecretBase32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const at = (seconds: number) => seconds * 1000;
const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';

describe('HOTP (RFC 4226, anexo D)', () => {
  it('gera os 10 valores de 6 dígitos da tabela da RFC', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expect(expected.map((_, counter) => hotp(rfcSecret, counter))).toEqual(expected);
  });
});

describe('TOTP (RFC 6238, anexo B, SHA-1)', () => {
  it('T=59 dá 287082 (os 6 últimos dígitos de 94287082)', () => {
    expect(totp(rfcSecret, at(59))).toBe('287082');
  });

  it('confere os demais vetores SHA-1 truncados para 6 dígitos', () => {
    const vectors: Array<[number, string]> = [
      [1111111109, '081804'],
      [1111111111, '050471'],
      [1234567890, '005924'],
      [2000000000, '279037'],
      [20000000000, '353130'],
    ];
    for (const [seconds, code] of vectors) expect(totp(rfcSecret, at(seconds)), String(seconds)).toBe(code);
  });

  it('aceita o passo anterior e o seguinte (janela ±1) e recusa ±2', () => {
    const now = at(1111111111); // passo 37037037
    const step = Math.floor(1111111111 / 30);
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step), now)).toBe(step);
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step - 1), now)).toBe(step - 1);
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step + 1), now)).toBe(step + 1);
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step - 2), now)).toBeNull();
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step + 2), now)).toBeNull();
  });

  it('não aceita o mesmo passo de novo nem um passo anterior ao último usado (replay)', () => {
    const now = at(1111111111);
    const step = Math.floor(1111111111 / 30);
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step), now, { afterStep: step })).toBeNull();
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step - 1), now, { afterStep: step - 1 })).toBeNull();
    expect(verifyTotp(rfcSecret, hotp(rfcSecret, step + 1), now, { afterStep: step })).toBe(step + 1);
  });

  it('recusa formato errado sem lançar e aceita o código com espaço no meio', () => {
    for (const code of ['', '28708', '2870822', 'abcdef', '287 08x', ' '.repeat(6)]) {
      expect(verifyTotp(rfcSecret, code, at(59))).toBeNull();
    }
    expect(verifyTotp(rfcSecret, '287 082', at(59))).toBe(1);
  });
});

describe('base32 e otpauth', () => {
  it('codifica e decodifica o segredo da RFC', () => {
    expect(base32Encode(rfcSecret)).toBe(rfcSecretBase32);
    expect(base32Decode(rfcSecretBase32).equals(rfcSecret)).toBe(true);
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').equals(rfcSecret)).toBe(true);
    expect(() => base32Decode('GEZ1')).toThrow();
  });

  it('monta a URL otpauth com emissor, conta, SHA1, 6 dígitos e 30 s', () => {
    const url = new URL(buildOtpauthUrl({ issuer: 'DZ23', accountName: 'dono@empresa.com.br', secretBase32: rfcSecretBase32 }));
    expect(url.protocol).toBe('otpauth:');
    expect(url.host).toBe('totp');
    expect(decodeURIComponent(url.pathname)).toBe('/DZ23:dono@empresa.com.br');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      secret: rfcSecretBase32, issuer: 'DZ23', algorithm: 'SHA1', digits: '6', period: '30',
    });
  });
});

describe('códigos de recuperação', () => {
  it('gera 10 códigos distintos no formato xxxxx-xxxxx-xxxxx', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[0-9a-hjkmnp-tv-z]{5}(?:-[0-9a-hjkmnp-tv-z]{5}){2}$/u);
  });

  it('normaliza maiúsculas, espaços e hífen; aceita os de 10 e os de 15 símbolos e recusa outro tamanho', () => {
    expect(normalizeRecoveryCode(' AB3DE-FG7HK ')).toBe('ab3defg7hk');
    expect(normalizeRecoveryCode('ab3de fg7hk')).toBe('ab3defg7hk');
    expect(normalizeRecoveryCode('AB3DE-FG7HK-mnpqr')).toBe('ab3defg7hkmnpqr');
    expect(normalizeRecoveryCode('ab3de-fg7hk-mn')).toBeNull();
    expect(normalizeRecoveryCode('ab3de-fg7h')).toBeNull();
    expect(normalizeRecoveryCode('123456')).toBeNull();
  });
});

function fixedClock(startSeconds: number) {
  let current = startSeconds * 1000;
  return {
    now: () => new Date(current),
    advance(seconds: number) { current += seconds * 1000; },
  };
}

function createService(startSeconds = 1_800_000_000) {
  const repository = new InMemoryTotpRepository();
  const clock = fixedClock(startSeconds);
  const service = new TotpService({ repository, secret: jwtSecret, clock, issuer: 'DZ23' });
  return { repository, clock, service };
}

function secretFrom(otpauthUrl: string): Buffer {
  return base32Decode(new URL(otpauthUrl).searchParams.get('secret') ?? '');
}

function currentCode(secret: Buffer, clock: { now(): Date }, offsetSteps = 0): string {
  return hotp(secret, Math.floor(clock.now().getTime() / 30_000) + offsetSteps);
}

async function enabledUser(userId = 'user-1') {
  const context = createService();
  const { otpauthUrl } = await context.service.beginSetup(userId, 'dono@empresa.com.br');
  const secret = secretFrom(otpauthUrl);
  const { recoveryCodes } = await context.service.confirmSetup(userId, currentCode(secret, context.clock));
  context.clock.advance(30);
  return { ...context, secret, recoveryCodes, userId };
}

const loginContext: TotpLoginContext = {
  method: 'password',
  user: { userId: 'user-1', name: 'Dono', status: 'active' },
  tenantId: 'tenant_1',
  companyIds: ['company-1'],
  allowedBusinessUnitIds: [],
  role: 'manager',
  allowedRoles: ['manager'],
  effectiveRole: 'company_owner',
  metadata: {},
};

async function expectTotpError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toBeInstanceOf(TotpError);
  await promise.catch((error: TotpError) => expect(error.code).toBe(code));
}

describe('TotpService: ativação', () => {
  it('setup guarda o segredo cifrado (sem o segredo em claro) e ainda não liga o 2FA', async () => {
    const { service, repository } = createService();
    const { otpauthUrl } = await service.beginSetup('user-1', 'dono@empresa.com.br');
    const secret = secretFrom(otpauthUrl);
    const stored = repository.snapshot('user-1');

    expect(stored?.confirmedAt).toBeNull();
    const raw = stored!.secretEncrypted.toString('utf8');
    expect(raw).not.toContain(base32Encode(secret));
    expect(stored!.secretEncrypted.includes(secret)).toBe(false);
    expect(await service.isEnabled('user-1')).toBe(false);
    expect(await service.status('user-1')).toEqual({ enabled: false, pendingSetup: true, recoveryCodesRemaining: 0 });
  });

  it('confirmar com o código certo liga o 2FA e devolve 10 códigos de recuperação guardados só como hash', async () => {
    const { service, repository, recoveryCodes } = await enabledUser();
    expect(recoveryCodes).toHaveLength(10);
    expect(await service.isEnabled('user-1')).toBe(true);
    const stored = repository.snapshot('user-1')!;
    expect(stored.recoveryCodesHash).toHaveLength(10);
    for (const code of recoveryCodes) {
      expect(stored.recoveryCodesHash).not.toContain(code);
      expect(stored.recoveryCodesHash.join(',')).not.toContain(normalizeRecoveryCode(code)!);
    }
    expect(await service.status('user-1')).toEqual({ enabled: true, pendingSetup: false, recoveryCodesRemaining: 10 });
  });

  it('confirmar com código errado não liga e não devolve códigos', async () => {
    const { service } = createService();
    await service.beginSetup('user-1', 'dono@empresa.com.br');
    await expectTotpError(service.confirmSetup('user-1', '000000'), 'TOTP_CODE_INVALID');
    expect(await service.isEnabled('user-1')).toBe(false);
  });

  it('não reinicia o setup de quem já tem 2FA ligado (o segredo atual continua valendo)', async () => {
    const { service, repository } = await enabledUser();
    const before = repository.snapshot('user-1')!.secretEncrypted;
    await expectTotpError(service.beginSetup('user-1', 'dono@empresa.com.br'), 'TOTP_ALREADY_ENABLED');
    expect(repository.snapshot('user-1')!.secretEncrypted.equals(before)).toBe(true);
  });

  it('o segredo cifrado de um usuário não abre para outro (AAD amarrada ao usuário)', async () => {
    const { service, repository, clock } = await enabledUser();
    const stolen = repository.snapshot('user-1')!;
    repository.forceRecord({ ...stolen, userId: 'user-2' });
    await expectTotpError(service.disable('user-2', currentCode(Buffer.alloc(20), clock)), 'TOTP_UNAVAILABLE');
  });
});

describe('TotpService: desafio de login', () => {
  it('código certo devolve o contexto do login e consome o desafio', async () => {
    const { service, secret, clock } = await enabledUser();
    const { challengeId } = await service.startChallenge('user-1', loginContext);
    const result = await service.completeChallenge(challengeId, currentCode(secret, clock));
    expect(result.context).toEqual(loginContext);
    expect(result.method).toBe('totp');
    clock.advance(30);
    await expectTotpError(service.completeChallenge(challengeId, currentCode(secret, clock)), 'TOTP_CHALLENGE_INVALID');
  });

  it('o mesmo código TOTP não serve duas vezes (replay)', async () => {
    const { service, secret, clock } = await enabledUser();
    const code = currentCode(secret, clock);
    const first = await service.startChallenge('user-1', loginContext);
    await service.completeChallenge(first.challengeId, code);
    const second = await service.startChallenge('user-1', loginContext);
    await expectTotpError(service.completeChallenge(second.challengeId, code), 'TOTP_CODE_INVALID');
  });

  it('5 erros invalidam o desafio, mesmo que o 6º código esteja certo', async () => {
    const { service, secret, clock } = await enabledUser();
    const { challengeId } = await service.startChallenge('user-1', loginContext);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expectTotpError(service.completeChallenge(challengeId, '000000'), 'TOTP_CODE_INVALID');
    }
    await expectTotpError(service.completeChallenge(challengeId, '000000'), 'TOTP_CHALLENGE_INVALID');
    await expectTotpError(service.completeChallenge(challengeId, currentCode(secret, clock)), 'TOTP_CHALLENGE_INVALID');
  });

  it('desafio expira em 5 minutos', async () => {
    const { service, secret, clock } = await enabledUser();
    const { challengeId } = await service.startChallenge('user-1', loginContext);
    clock.advance(5 * 60 + 1);
    await expectTotpError(service.completeChallenge(challengeId, currentCode(secret, clock)), 'TOTP_CHALLENGE_INVALID');
  });

  it('desafio forjado ou de outro usuário não vale', async () => {
    const { service, secret, clock } = await enabledUser();
    const { challengeId } = await service.startChallenge('user-1', loginContext);
    const [, token] = challengeId.split('.');
    await expectTotpError(service.completeChallenge(`user-2.${token}`, currentCode(secret, clock)), 'TOTP_CHALLENGE_INVALID');
    await expectTotpError(service.completeChallenge('user-1.xxxx', currentCode(secret, clock)), 'TOTP_CHALLENGE_INVALID');
    await expectTotpError(service.completeChallenge('lixo', currentCode(secret, clock)), 'TOTP_CHALLENGE_INVALID');
  });

  it('código de recuperação vale uma vez e sai da lista', async () => {
    const { service, recoveryCodes } = await enabledUser();
    const code = recoveryCodes[3]!;
    const first = await service.startChallenge('user-1', loginContext);
    const result = await service.completeChallenge(first.challengeId, code.toUpperCase());
    expect(result.method).toBe('recovery_code');
    expect((await service.status('user-1')).recoveryCodesRemaining).toBe(9);

    const second = await service.startChallenge('user-1', loginContext);
    await expectTotpError(service.completeChallenge(second.challengeId, code), 'TOTP_CODE_INVALID');
  });

  it('10 erros seguidos bloqueiam o 2FA do usuário por 15 minutos, inclusive com código certo', async () => {
    const { service, secret, clock } = await enabledUser();
    // F1-FIX1: cada tentativa errada confere o código de erro (nada é engolido).
    const codes: string[] = [];
    for (let round = 0; round < 2; round += 1) {
      const { challengeId } = await service.startChallenge('user-1', loginContext);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const error = await service.completeChallenge(challengeId, '000000').then(() => undefined, (caught: unknown) => caught);
        expect(error, `rodada ${round + 1}, tentativa ${attempt + 1}`).toBeInstanceOf(TotpError);
        codes.push((error as TotpError).code);
      }
    }
    expect(codes).toEqual(EXPECTED_LOCK_SEQUENCE);
    const { challengeId } = await service.startChallenge('user-1', loginContext);
    await expectTotpError(service.completeChallenge(challengeId, currentCode(secret, clock)), 'TOTP_LOCKED');
    clock.advance(15 * 60 + 1);
    const later = await service.startChallenge('user-1', loginContext);
    await expect(service.completeChallenge(later.challengeId, currentCode(secret, clock))).resolves.toMatchObject({ method: 'totp' });
  });
});

/** Por desafio: 4 erros de código e, no 5º, o desafio morre (volta à senha). Duas rodadas = 10 erros. */
const EXPECTED_LOCK_SEQUENCE = [
  'TOTP_CODE_INVALID', 'TOTP_CODE_INVALID', 'TOTP_CODE_INVALID', 'TOTP_CODE_INVALID', 'TOTP_CHALLENGE_INVALID',
  'TOTP_CODE_INVALID', 'TOTP_CODE_INVALID', 'TOTP_CODE_INVALID', 'TOTP_CODE_INVALID', 'TOTP_CHALLENGE_INVALID',
];

describe('TotpService: desligar', () => {
  it('desliga com código TOTP certo; com errado, não', async () => {
    const { service, secret, clock } = await enabledUser();
    await expectTotpError(service.disable('user-1', '000000'), 'TOTP_CODE_INVALID');
    expect(await service.isEnabled('user-1')).toBe(true);
    await service.disable('user-1', currentCode(secret, clock));
    expect(await service.isEnabled('user-1')).toBe(false);
    expect(await service.status('user-1')).toEqual({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
  });

  it('desliga com código de recuperação', async () => {
    const { service, recoveryCodes } = await enabledUser();
    await service.disable('user-1', recoveryCodes[0]!);
    expect(await service.isEnabled('user-1')).toBe(false);
  });

  it('desligar quem não tem 2FA responde TOTP_NOT_ENABLED', async () => {
    const { service } = createService();
    await expectTotpError(service.disable('user-1', '123456'), 'TOTP_NOT_ENABLED');
  });
});

/*
 * F1-FIX7 item 7: consumir o código de recuperação e desligar o 2FA aconteciam em duas transações.
 * Se o desligamento (ou a auditoria dele) falhasse, o código já estava gasto e o 2FA continuava
 * ligado. Agora é uma operação só: o código só é gasto se o 2FA for desligado.
 */
describe('TotpService: desligar com código de recuperação numa operação só (F1-FIX7)', () => {
  it('se o desligamento falha, o código de recuperação NÃO é gasto e o 2FA continua ligado', async () => {
    const { service, recoveryCodes } = await enabledUser();
    const calls: string[] = [];
    await expect(service.disable('user-1', recoveryCodes[0]!, {
      recoveryUsed: async () => { calls.push('recoveryUsed'); },
      disabled: async () => { throw new Error('auditoria fora do ar'); },
    })).rejects.toThrow('auditoria fora do ar');
    expect(await service.status('user-1')).toEqual({ enabled: true, pendingSetup: false, recoveryCodesRemaining: 10 });
    // O mesmo código continua valendo.
    await service.disable('user-1', recoveryCodes[0]!);
    expect(await service.isEnabled('user-1')).toBe(false);
  });

  it('desliga com código de recuperação: registra o uso do código e o desligamento juntos', async () => {
    const { service, recoveryCodes } = await enabledUser();
    const calls: string[] = [];
    await service.disable('user-1', recoveryCodes[1]!, {
      recoveryUsed: async () => { calls.push('recoveryUsed'); },
      disabled: async () => { calls.push('disabled'); },
    });
    expect(calls).toEqual(['recoveryUsed', 'disabled']);
    expect(await service.isEnabled('user-1')).toBe(false);
  });

  it('código de recuperação que não está na lista não desliga', async () => {
    const { service } = await enabledUser();
    await expectTotpError(service.disable('user-1', 'zzzz9-zzzz9'), 'TOTP_CODE_INVALID');
    expect(await service.isEnabled('user-1')).toBe(true);
  });
});

describe('hora do último código no Postgres', () => {
  const find = async (row: Record<string, unknown>) => {
    const database = { withCredentialUserId: async (_id: string, work: (tx: unknown) => Promise<unknown>) => work({ execute: async () => ({ rows: [row] }) }) };
    return (await new PostgresTotpRepository(database as never).find('u1'))!.lastUsedAt;
  };

  it('linha antiga, só com o passo: vale o último instante em que o código era aceito, então nenhum uso fica antes de um pedido que ele respondeu', async () => {
    const step = 60_000_000;
    const code = totp(rfcSecret, at(step * 30));
    const last = (await find({ last_used_step: String(step), last_used_at: null }))!.getTime();
    expect(verifyTotp(rfcSecret, code, last - 1)).toBe(step);
    expect(verifyTotp(rfcSecret, code, last)).not.toBe(step);
  });

  it('com o horário gravado, vale ele; sem nenhum uso, nada', async () => {
    expect(await find({ last_used_step: '60000000', last_used_at: '2026-12-20T10:00:05.000Z' })).toEqual(new Date('2026-12-20T10:00:05.000Z'));
    expect(await find({ last_used_step: null, last_used_at: null })).toBeNull();
  });
});
