import { describe, expect, it } from 'vitest';

import { MESSAGING_BLOCK_CODES, SERVICE_WINDOW_MS, decideSend, isOptOutMessage, serviceWindow } from '../api/src/messaging-policy/index.js';

import type { ConsentSnapshot, SendPolicyInput } from '../api/src/messaging-policy/index.js';

/* F7-A3 (REQ-F7-007, 008 e 009): a decisão de poder enviar e as palavras de saída. Funções puras; dados SINTETICO. */
const INBOUND = new Date('2027-01-04T12:00:00.000Z');
const LAST_MOMENT = new Date('2027-01-05T11:59:59.000Z');
const CLOSED = new Date('2027-01-05T12:00:00.000Z');

const given = (): ConsentSnapshot => ({ status: 'concedido', revokedAt: null, revokedByWord: false });
const none = (): ConsentSnapshot => ({ status: 'sem_registro', revokedAt: null, revokedByWord: false });
const revoked = (revokedAt = INBOUND, revokedByWord = true): ConsentSnapshot => ({ status: 'revogado', revokedAt, revokedByWord });
const approved = { status: 'APPROVED', category: 'utilidade', supported: true } as const;

function input(over: Partial<SendPolicyInput> = {}): SendPolicyInput {
  return {
    now: LAST_MOMENT, lastInboundAt: INBOUND, channel: 'meta_whatsapp', kind: 'livre', initiative: 'resposta', category: 'utilidade',
    consent: { utilidade: none(), marketing: none() }, dunningOptOut: false, template: null, ...over,
  };
}
const template = (over: Partial<SendPolicyInput> = {}) => input({
  now: CLOSED, kind: 'modelo', initiative: 'empresa', consent: { utilidade: given(), marketing: none() }, template: approved, ...over,
});
const code = (over: SendPolicyInput) => {
  const decision = decideSend(over);
  return decision.allowed ? decision.mode : decision.code;
};

describe('janela de 24 horas', () => {
  it('um segundo e um milissegundo antes passa; no limite exato fecha', () => {
    expect(SERVICE_WINDOW_MS).toBe(86_400_000);
    expect(decideSend(input())).toEqual({ allowed: true, mode: 'livre' });
    expect(code(input({ now: new Date(CLOSED.getTime() - 1) }))).toBe('livre');
    expect(code(input({ now: CLOSED }))).toBe('MESSAGING_WINDOW_CLOSED');
    expect(code(input({ now: new Date(CLOSED.getTime() + 1) }))).toBe('MESSAGING_WINDOW_CLOSED');
  });

  it('sem mensagem recebida, no futuro ou com data inválida: fechada', () => {
    for (const lastInboundAt of [null, new Date(LAST_MOMENT.getTime() + 1), new Date(Number.NaN)]) {
      expect(code(input({ lastInboundAt }))).toBe('MESSAGING_WINDOW_CLOSED');
    }
    expect(code(input({ now: new Date(Number.NaN) }))).toBe('MESSAGING_WINDOW_CLOSED');
    expect(serviceWindow(LAST_MOMENT, INBOUND)).toEqual({ open: true, closesAt: CLOSED });
    expect(serviceWindow(LAST_MOMENT, null)).toEqual({ open: false, closesAt: null });
  });

  it('fora da janela, só modelo aprovado', () => {
    expect(decideSend(template())).toEqual({ allowed: true, mode: 'modelo' });
    expect(code(template({ lastInboundAt: null }))).toBe('modelo');
    for (const status of ['PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'REMOVIDO', 'QUALQUER', '']) {
      expect(code(template({ template: { ...approved, status } })), status).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
    }
    expect(code(template({ template: null }))).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
    expect(code(template({ template: { ...approved, supported: false } }))).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
  });

  it('dentro da janela o modelo continua precisando estar aprovado', () => {
    expect(code(template({ now: LAST_MOMENT, template: { ...approved, status: 'PAUSED' } }))).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
  });

  it('canal sem regra da Meta: responde na janela; fora dela, só com consentimento', () => {
    for (const channel of ['evolution', 'web_chat'] as const) {
      expect(code(input({ channel }))).toBe('livre');
      expect(code(input({ channel, now: CLOSED }))).toBe('MESSAGING_CONSENT_REQUIRED');
      expect(code(input({ channel, now: CLOSED, consent: { utilidade: given(), marketing: none() } }))).toBe('livre');
      expect(code(input({ channel, now: CLOSED, consent: { utilidade: revoked(), marketing: none() } }))).toBe('MESSAGING_OPTED_OUT');
      expect(code(template({ channel }))).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
    }
  });
});

describe('consentimento e opt-out', () => {
  it('a empresa só inicia com consentimento, também em utilidade (regra da Meta: opt-in antes de enviar)', () => {
    expect(code(template({ consent: { utilidade: none(), marketing: none() } }))).toBe('MESSAGING_CONSENT_REQUIRED');
    expect(code(input({ initiative: 'empresa' }))).toBe('MESSAGING_CONSENT_REQUIRED');
    expect(code(input({ initiative: 'empresa', consent: { utilidade: given(), marketing: none() } }))).toBe('livre');
  });

  it('marketing exige consentimento de marketing; a categoria do modelo vale sobre a de quem pediu', () => {
    expect(code(template({ category: 'marketing' }))).toBe('MESSAGING_CONSENT_REQUIRED');
    expect(code(template({ template: { ...approved, category: 'marketing' } }))).toBe('MESSAGING_CONSENT_REQUIRED');
    expect(code(template({ template: { ...approved, category: 'marketing' }, consent: { utilidade: none(), marketing: given() } }))).toBe('modelo');
    // Texto livre de marketing nunca é "resposta".
    expect(code(input({ category: 'marketing' }))).toBe('MESSAGING_CONSENT_REQUIRED');
  });

  it('opt-out bloqueia o que a empresa inicia, inclusive cobrança', () => {
    const consent = { utilidade: revoked(), marketing: revoked() };
    expect(code(template({ consent }))).toBe('MESSAGING_OPTED_OUT');
    expect(code(template({ now: LAST_MOMENT, consent }))).toBe('MESSAGING_OPTED_OUT');
    expect(code(input({ initiative: 'empresa', consent }))).toBe('MESSAGING_OPTED_OUT');
  });

  it('a própria mensagem SAIR não abre resposta; se a pessoa escreve de novo, a resposta passa e a cobrança continua barrada', () => {
    const consent = { utilidade: revoked(INBOUND), marketing: revoked(INBOUND) };
    expect(code(input({ consent }))).toBe('MESSAGING_OPTED_OUT');
    const wroteAgain = new Date(INBOUND.getTime() + 1);
    expect(code(input({ consent, lastInboundAt: wroteAgain }))).toBe('livre');
    expect(code(template({ consent, lastInboundAt: wroteAgain, now: LAST_MOMENT }))).toBe('MESSAGING_OPTED_OUT');
    expect(code(input({ consent, lastInboundAt: wroteAgain, now: new Date(wroteAgain.getTime() + SERVICE_WINDOW_MS) }))).toBe('MESSAGING_OPTED_OUT');
  });

  it('a saída da régua de cobrança também bloqueia', () => {
    expect(code(template({ dunningOptOut: true }))).toBe('MESSAGING_OPTED_OUT');
    expect(code(input({ dunningOptOut: true }))).toBe('livre');
  });

  it('confirmação da saída: só na janela, só para quem saiu escrevendo a palavra', () => {
    const confirm = (over: Partial<SendPolicyInput> = {}) => code(input({ initiative: 'confirmacao_saida', consent: { utilidade: revoked(), marketing: revoked() }, ...over }));
    expect(confirm()).toBe('livre');
    expect(confirm({ now: CLOSED })).toBe('MESSAGING_OPTED_OUT');
    expect(confirm({ consent: { utilidade: revoked(INBOUND, false), marketing: none() } })).toBe('MESSAGING_OPTED_OUT');
    expect(confirm({ consent: { utilidade: none(), marketing: none() } })).toBe('MESSAGING_CONSENT_REQUIRED');
    expect(confirm({ category: 'marketing' })).toBe('MESSAGING_OPTED_OUT');
  });
});

describe('falha fechada', () => {
  it('faltou dado: não envia, com código e próximo passo legíveis', () => {
    const broken: Array<[string, Record<string, unknown>]> = [
      ['sem consentimento', { consent: undefined }], ['consentimento nulo', { consent: null }], ['consentimento vazio', { consent: {} }],
      ['situação desconhecida', { consent: { utilidade: { status: 'talvez' }, marketing: { status: 'talvez' } } }],
      ['régua desconhecida', { dunningOptOut: undefined }], ['modelo sem situação', { template: {} }], ['categoria desconhecida', { category: 'outra' }],
      ['tipo desconhecido', { kind: 'outro' }], ['canal desconhecido', { channel: 'outro' }], ['iniciativa desconhecida', { initiative: undefined }],
    ];
    for (const [label, over] of broken) {
      const decision = decideSend({ ...template(), ...over } as unknown as SendPolicyInput);
      expect(decision.allowed, label).toBe(false);
      if (decision.allowed) continue;
      expect(MESSAGING_BLOCK_CODES, label).toContain(decision.code);
      expect(decision.message.length, label).toBeGreaterThan(15);
      expect(decision.nextStep.length, label).toBeGreaterThan(15);
    }
    const unknown = { status: 'talvez', revokedAt: null, revokedByWord: false };
    for (const over of [{ consent: { utilidade: unknown, marketing: unknown } }, { consent: undefined }, { lastInboundAt: undefined }, { now: undefined }, { channel: undefined }]) {
      expect(decideSend({ ...input(), ...over } as unknown as SendPolicyInput).allowed).toBe(false);
    }
  });
});

describe('palavras de saída', () => {
  it.each([
    'SAIR', 'sair', ' sair. ', 'Sair!', 'SAIR!!!', '"sair"', '*SAIR*', '\n\tSAIR\n', '🙏 sair 🙏', 'sair👍🏽', '❤️ PARAR', 'Parar', 'PARE', 'Páre', 'pare…', 'Descadastrar', 'DESCADASTRAR.',
    'stop', '\u200bSAIR\u200b', '\uFF33\uFF21\uFF29\uFF32', 'sa\u0301ir',
  ])('%j é pedido de parar', (text) => {
    expect(isOptOutMessage(text)).toBe(true);
  });

  it.each([
    'vou sair às 18h', 'quero parar o carro na garagem', 'cancelar meu pedido', 'CANCELAR', 'sair?', 'posso sair?', 'não quero sair', 'pare aí', 'saída', 'sairei', 'S A I R', 's.a.i.r',
    'sair sair', 'sair 2', '1 sair', 'parar.sair', '', '   ', '👍', '...', null, undefined, 42, {}, `SAIR${' '.repeat(5000)}x`,
  ])('%j não é', (text) => {
    expect(isOptOutMessage(text)).toBe(false);
  });
});
