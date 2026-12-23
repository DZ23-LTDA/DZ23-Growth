import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { MessageChannelError } from '../api/src/dunning/channels/channel.port.js';
import type { DunningRuntime } from '../api/src/dunning/dunning.job.js';
import { InMemoryMessageChannel } from '../api/src/dunning/channels/simulated.channels.js';
import { DEFAULT_DUNNING_STEPS, dunningOptOutToken, dunningTokenHash, nextWindowStart, isInsideWindow } from '../api/src/dunning/dunning.service.js';
import { chargePublicToken } from '../api/src/payments/charges/public-charge.js';
import {
  buildDunningService, COBRANCA_1, DUNNING_PUBLIC_URL, DUNNING_SCOPE, DUNNING_SECRET, MON_08, MON_21, PARCELA_1, PARCELA_2, PARCELA_3, PARTY_JOAO, PARTY_MARIA,
  SUN_10, TUE_08,
} from './helpers/dunning-fixtures.js';

/*
 * F3-E7: régua de cobrança (sem banco; o Postgres está em dunning.integration.test.ts). Relógio fixo:
 * segunda 07/12/2026 08h00 de Brasília. Política padrão: −3 e-mail; no dia e-mail + WhatsApp; +3 e-mail +
 * WhatsApp; +10 e-mail + SMS + WhatsApp; +30 e-mail. Tudo é conferido NA HORA DE ENVIAR, não só ao planejar.
 */
const DOC = /\d{3}\.?\d{3}\.?\d{3}-?\d{2}|\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}/u;

function seedOpen(built: ReturnType<typeof buildDunningService>, id: string, dueDate: string, overrides: Record<string, unknown> = {}) {
  built.repository.seedInstallment(DUNNING_SCOPE, {
    id, partyId: PARTY_MARIA, dueDate, amountCents: 12_345, number: 1, installmentsCount: 1, description: 'Venda nº 10', ownerId: 'user-vendedor', ...overrides,
  });
}

async function cycle(built: ReturnType<typeof buildDunningService>, now: Date) {
  const planned = await built.repository.atomically(() => built.service.plan(undefined, DUNNING_SCOPE, now));
  const result = await built.service.send(DUNNING_SCOPE, now);
  return { planned, ...result };
}

describe('F3-E7: política padrão e janela', () => {
  it('a política padrão tem os 5 passos do plano, em horário comercial, sem domingo', async () => {
    expect(DEFAULT_DUNNING_STEPS.map((step) => [step.offsetDays, step.channels, step.templateKey])).toEqual([
      [-3, ['email'], 'lembrete_antes'],
      [0, ['email', 'whatsapp'], 'vence_hoje'],
      [3, ['email', 'whatsapp'], 'atraso_leve'],
      [10, ['email', 'sms', 'whatsapp'], 'atraso_medio'],
      [30, ['email'], 'atraso_final'],
    ]);
    const built = buildDunningService();
    const policy = await built.repository.atomically(() => built.service.policyFor(undefined, DUNNING_SCOPE));
    expect(policy).toMatchObject({ quietStart: '08:00', quietEnd: '20:00', allowSunday: false, active: true });
    expect(policy.steps).toHaveLength(5);
  });

  it('janela: 8h–20h de Brasília, segunda a sábado; fora → próxima abertura (nunca envia fora)', () => {
    const window = { quietStart: '08:00', quietEnd: '20:00', allowSunday: false };
    expect(isInsideWindow(MON_08, window)).toBe(true);
    expect(isInsideWindow(new Date('2026-12-07T10:59:00.000Z'), window)).toBe(false); // 07h59
    expect(isInsideWindow(new Date('2026-12-07T23:00:00.000Z'), window)).toBe(false); // 20h00
    expect(isInsideWindow(SUN_10, window)).toBe(false);
    expect(nextWindowStart(MON_21, window).toISOString()).toBe(TUE_08.toISOString());
    expect(nextWindowStart(SUN_10, window).toISOString()).toBe(MON_08.toISOString());
    // Sábado 21h → segunda 8h (pula o domingo).
    expect(nextWindowStart(new Date('2026-12-06T00:00:00.000Z'), window).toISOString()).toBe(MON_08.toISOString());
    expect(nextWindowStart(new Date('2026-12-06T00:00:00.000Z'), { ...window, allowSunday: true }).toISOString()).toBe('2026-12-06T11:00:00.000Z');
  });
});

describe('F3-E7: planejar e enviar', () => {
  it('parcela vence em 3 dias, segunda às 8h → 1 e-mail educado com link da cobrança e saída; rodar de novo → nada', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10');
    built.repository.seedLiveCharge(DUNNING_SCOPE, PARCELA_1, COBRANCA_1);
    const first = await cycle(built, MON_08);
    expect(first).toMatchObject({ planned: 1, sent: 1, skipped: 0, failed: 0 });
    expect(built.channels.email.sent).toHaveLength(1);
    const message = built.channels.email.sent[0]!;
    expect(message.to).toBe('maria@cliente.test');
    expect(message.subject).toContain('Padaria Boa Massa');
    expect(message.body).toContain('Olá, Maria!');
    expect(message.body).toContain('R$ 123,45');
    expect(message.body).toContain('10/12/2026');
    expect(message.body).toContain(`${DUNNING_PUBLIC_URL}/cobranca/${chargePublicToken(DUNNING_SECRET, COBRANCA_1)}`);
    expect(message.body).toContain('Se já pagou, desconsidere');
    expect(message.body).toMatch(new RegExp(`${DUNNING_PUBLIC_URL}/cobranca/sair/[A-Za-z0-9_-]{43}`, 'u'));
    const [row] = built.repository.messages(DUNNING_SCOPE);
    expect(row).toMatchObject({ installmentId: PARCELA_1, channel: 'email', status: 'enviada', attempts: 1, providerMessageId: message.providerMessageId });
    expect(row!.bodySha256).toBe(createHash('sha256').update(message.body, 'utf8').digest('hex'));
    expect(JSON.stringify(row)).not.toContain('Olá, Maria');
    expect(built.audits.map((item) => item.event.action)).toContain('dunning.message.sent');

    const second = await cycle(built, new Date(MON_08.getTime() + 15 * 60_000));
    expect(second).toMatchObject({ planned: 0, sent: 0 });
    expect(built.channels.email.sent).toHaveLength(1);
  });

  it('às 21h → reagenda para a próxima janela (terça 8h) e não envia; na terça 8h envia', async () => {
    const built = buildDunningService({ now: () => MON_21 });
    seedOpen(built, PARCELA_1, '2026-12-10');
    expect(await cycle(built, MON_21)).toMatchObject({ planned: 1, sent: 0 });
    expect(built.channels.email.sent).toHaveLength(0);
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'agendada', scheduledFor: TUE_08.toISOString() });
    expect(await cycle(built, TUE_08)).toMatchObject({ sent: 1 });
  });

  it('domingo → reagenda para segunda 8h', async () => {
    const built = buildDunningService({ now: () => SUN_10 });
    seedOpen(built, PARCELA_1, '2026-12-09');
    expect(await cycle(built, SUN_10)).toMatchObject({ planned: 1, sent: 0 });
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'agendada', scheduledFor: MON_08.toISOString() });
    expect(built.channels.email.sent).toHaveLength(0);
  });

  it('título pago (ou com baixa parcial) entre o planejamento e o envio → cancelada e nada enviado', async () => {
    const built = buildDunningService({ now: () => MON_21 });
    seedOpen(built, PARCELA_1, '2026-12-10');
    seedOpen(built, PARCELA_2, '2026-12-10', { partyId: PARTY_JOAO, ownerId: 'user-colega' });
    built.repository.updateParty(DUNNING_SCOPE, PARTY_JOAO, { email: 'joao@cliente.test' });
    await cycle(built, MON_21);
    built.repository.recordSettlement(DUNNING_SCOPE, PARCELA_1, { paidCents: 12_345, at: '2026-12-08T09:00:00.000Z' });
    built.repository.recordSettlement(DUNNING_SCOPE, PARCELA_2, { paidCents: 100, at: '2026-12-08T09:00:00.000Z' });
    expect(await built.service.send(DUNNING_SCOPE, TUE_08)).toMatchObject({ sent: 0 });
    expect(built.channels.email.sent).toHaveLength(0);
    expect(built.repository.messages(DUNNING_SCOPE).map((row) => row.status)).toEqual(['cancelada', 'cancelada']);
  });

  it('cliente que pediu para não receber → pulada com motivo; canal fora da lista do cliente → pulada', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10');
    built.repository.setPrefs(DUNNING_SCOPE, PARTY_MARIA, { optedOut: true, channels: null });
    expect(await cycle(built, MON_08)).toMatchObject({ sent: 0, skipped: 1 });
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'pulada', skipReason: 'cliente_optou_por_nao_receber' });

    const other = buildDunningService();
    seedOpen(other, PARCELA_1, '2026-12-10');
    other.repository.setPrefs(DUNNING_SCOPE, PARTY_MARIA, { optedOut: false, channels: ['whatsapp'] });
    expect(await cycle(other, MON_08)).toMatchObject({ skipped: 1 });
    expect(other.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'pulada', skipReason: 'canal_nao_permitido' });
    expect(other.channels.email.sent).toHaveLength(0);
  });

  it('renegociada, cancelada, a pagar ou pausada → nada planejado; renegociada depois de planejar → cancelada', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10', { status: 'renegociada' });
    seedOpen(built, PARCELA_2, '2026-12-10', { direction: 'pagar' });
    seedOpen(built, PARCELA_3, '2026-12-10', { paused: true });
    expect(await cycle(built, MON_08)).toMatchObject({ planned: 0, sent: 0 });

    const later = buildDunningService({ now: () => MON_21 });
    seedOpen(later, PARCELA_1, '2026-12-10');
    await cycle(later, MON_21);
    later.repository.updateInstallment(DUNNING_SCOPE, PARCELA_1, { status: 'renegociada' });
    await later.service.send(DUNNING_SCOPE, TUE_08);
    expect(later.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'cancelada' });
    expect(later.channels.email.sent).toHaveLength(0);
  });

  it('pausada depois de planejar → pulada (cobranca_pausada), nada enviado', async () => {
    const built = buildDunningService({ now: () => MON_21 });
    seedOpen(built, PARCELA_1, '2026-12-10');
    await cycle(built, MON_21);
    built.repository.updateInstallment(DUNNING_SCOPE, PARCELA_1, { paused: true });
    await built.service.send(DUNNING_SCOPE, TUE_08);
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'pulada', skipReason: 'cobranca_pausada' });
  });

  it('duas parcelas do mesmo cliente no mesmo dia → UMA mensagem por canal, com o total e as duas parcelas', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10', { amountCents: 10_000 });
    seedOpen(built, PARCELA_2, '2026-12-10', { amountCents: 5_000, number: 2, installmentsCount: 2 });
    expect(await cycle(built, MON_08)).toMatchObject({ planned: 2, sent: 2 });
    expect(built.channels.email.sent).toHaveLength(1);
    expect(built.channels.email.sent[0]!.body).toContain('R$ 150,00');
    const rows = built.repository.messages(DUNNING_SCOPE);
    expect(new Set(rows.map((row) => row.providerMessageId)).size).toBe(1);
    expect(rows.every((row) => row.status === 'enviada')).toBe(true);
    // Outra parcela planejada mais tarde no MESMO dia → espera o dia seguinte (1 por cliente/canal/dia).
    seedOpen(built, PARCELA_3, '2026-12-10', { amountCents: 7_000 });
    await cycle(built, new Date(MON_08.getTime() + 3_600_000));
    expect(built.channels.email.sent).toHaveLength(1);
    expect(built.repository.messages(DUNNING_SCOPE).find((row) => row.installmentId === PARCELA_3)).toMatchObject({ status: 'agendada', scheduledFor: TUE_08.toISOString() });
  });

  it('+10 dias: e-mail, SMS e WhatsApp; o SMS não leva CPF nem CNPJ (nem no nome)', async () => {
    const built = buildDunningService({ whatsappTemplate: 'cobranca_atraso' });
    built.repository.updateParty(DUNNING_SCOPE, PARTY_MARIA, { name: 'Maria 529.982.247-25' });
    built.repository.seedCompany(DUNNING_SCOPE, 'Boa Massa 12.345.678/0001-95');
    seedOpen(built, PARCELA_1, '2026-11-27');
    expect(await cycle(built, MON_08)).toMatchObject({ planned: 3, sent: 3 });
    const smsText = built.channels.sms.sent[0]!.body;
    expect(smsText).not.toMatch(DOC);
    expect(smsText).not.toMatch(/\d{11,}/u);
    expect(built.channels.sms.sent[0]!.to).toBe('5511987654321');
    expect(built.channels.whatsapp.sent[0]).toMatchObject({ templateName: 'cobranca_atraso', templateParams: ['Maria', expect.any(String), 'R$ 123,45', '27/11/2026', '-'] });
  });

  it('F7-A3: quem não pode receber por WhatsApp segue por e-mail e SMS; a política é lida de novo logo antes do envio', async () => {
    const seen: unknown[] = [];
    const refused = buildDunningService({ whatsappTemplate: 'cobranca_atraso', whatsappPolicy: async (_tx, _scope, message) => { seen.push(message); return 'whatsapp_sem_consentimento'; } });
    seedOpen(refused, PARCELA_1, '2026-11-27');
    expect(await cycle(refused, MON_08)).toMatchObject({ planned: 3, sent: 2, failed: 0 });
    expect([refused.channels.email.sent.length, refused.channels.sms.sent.length, refused.channels.whatsapp.sent.length]).toEqual([1, 1, 0]);
    expect(refused.repository.messages(DUNNING_SCOPE).find((row) => row.channel === 'whatsapp')).toMatchObject({ status: 'pulada', skipReason: 'whatsapp_sem_consentimento' });
    expect(seen).toEqual([{ partyId: PARTY_MARIA, phone: '5511987654321', template: { name: 'cobranca_atraso', language: 'pt_BR', params: ['Maria', expect.any(String), 'R$ 123,45', '27/11/2026', '-'] } }]);

    let calls = 0;
    const late = buildDunningService({ whatsappTemplate: 'cobranca_atraso', whatsappPolicy: async () => ((calls += 1) === 1 ? null : 'cliente_optou_por_nao_receber') });
    seedOpen(late, PARCELA_1, '2026-11-27');
    expect(await cycle(late, MON_08)).toMatchObject({ sent: 2, failed: 0 });
    expect(late.channels.whatsapp.sent).toHaveLength(0);
    expect(late.repository.messages(DUNNING_SCOPE).find((row) => row.channel === 'whatsapp')).toMatchObject({ status: 'pulada', skipReason: 'cliente_optou_por_nao_receber' });

    const warnings: Array<Record<string, unknown>> = [];
    const down = buildDunningService({ whatsappTemplate: 'cobranca_atraso', whatsappPolicy: async () => { throw new Error('banco fora'); }, logger: { warn: (payload) => warnings.push(payload) } });
    seedOpen(down, PARCELA_1, '2026-11-27');
    await cycle(down, MON_08);
    expect([down.channels.email.sent.length, down.channels.sms.sent.length, down.channels.whatsapp.sent.length]).toEqual([1, 1, 0]);
    // FIX-F7-W2: a falha não pode sumir: fica registrada na mensagem e no aviso.
    expect(down.repository.messages(DUNNING_SCOPE).find((row) => row.channel === 'whatsapp')).toMatchObject({ status: 'agendada', skipReason: null });
    expect(warnings).toEqual([{ event: 'dunning_dispatch_failed', channel: 'whatsapp', messages: 1, errorCode: 'UNKNOWN_ERROR', errorType: 'Error' }]);
  });

  it('WhatsApp sem modelo aprovado → pulada (nunca texto livre); canal sem provedor → pulada sem erro; sem contato → pulada', async () => {
    const built = buildDunningService({ channels: { sms: 'canal_sem_provedor' } });
    seedOpen(built, PARCELA_1, '2026-11-27');
    seedOpen(built, PARCELA_2, '2026-11-27', { partyId: PARTY_JOAO, ownerId: 'user-colega' });
    const result = await cycle(built, MON_08);
    expect(result).toMatchObject({ planned: 6, sent: 1, failed: 0 });
    const reasons = built.repository.messages(DUNNING_SCOPE).filter((row) => row.status === 'pulada').map((row) => `${row.channel}:${row.skipReason}`).sort();
    expect(reasons).toEqual(['email:sem_contato', 'sms:canal_sem_provedor', 'sms:canal_sem_provedor', 'whatsapp:sem_contato', 'whatsapp:whatsapp_sem_modelo_aprovado']);
    expect(built.channels.whatsapp.sent).toHaveLength(0);
  });

  it('provedor falhou → falhou e tenta de novo no próximo ciclo, até 3 vezes; recusa definitiva conta igual', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10');
    for (let attempt = 0; attempt < 3; attempt += 1) built.channels.email.failNext(new MessageChannelError('EMAIL_PROVIDER_REJECTED', 'rejected'));
    const times = [0, 15, 30, 45].map((minutes) => new Date(MON_08.getTime() + minutes * 60_000));
    for (const time of times) await cycle(built, time);
    expect(built.channels.email.attempts).toBe(3);
    expect(built.channels.email.sent).toHaveLength(0);
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'falhou', attempts: 3, errorCode: 'EMAIL_PROVIDER_REJECTED' });
  });

  it('resultado incerto (pode ter saído) → não manda de novo no mesmo dia; tenta no dia seguinte', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10');
    built.channels.email.failNext(new MessageChannelError('EMAIL_PROVIDER_TIMEOUT', 'uncertain'));
    await cycle(built, MON_08);
    await cycle(built, new Date(MON_08.getTime() + 15 * 60_000));
    expect(built.channels.email.attempts).toBe(1);
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'falhou', attempts: 1, scheduledFor: TUE_08.toISOString() });
    await cycle(built, TUE_08);
    expect(built.channels.email.sent).toHaveLength(1);
  });

  it('cobrança não manda valor diferente do título: o valor é o aberto da parcela (total − pago)', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10', { amountCents: 20_000, paidCents: 5_000, status: 'parcial' });
    await cycle(built, MON_08);
    expect(built.channels.email.sent[0]!.body).toContain('R$ 150,00');
  });

  it('outra empresa não vê nem recebe nada da régua desta', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10');
    await cycle(built, MON_08);
    expect(built.repository.messages({ tenantId: 'tenant-e7', companyId: 'company-b' })).toHaveLength(0);
  });
});

describe('F3-FIX5: saída no SMS e no WhatsApp, e conferência logo antes de enviar', () => {
  const prefsOf = async (built: ReturnType<typeof buildDunningService>) => (await built.repository.partyContacts(undefined, DUNNING_SCOPE, [PARTY_MARIA]))[0]!.prefs;

  it('SMS leva o link curto de saída (/cobranca/sair/<token>); o token do SMS descadastra o cliente', async () => {
    const built = buildDunningService({ whatsappTemplate: 'cobranca_atraso' });
    seedOpen(built, PARCELA_1, '2026-11-27');
    await cycle(built, MON_08);
    const sms = built.channels.sms.sent[0]!.body;
    const token = dunningOptOutToken(DUNNING_SECRET, PARTY_MARIA);
    expect(sms).toContain(`Sair: ${DUNNING_PUBLIC_URL}/cobranca/sair/${token}`);
    expect(sms).toContain('Se ja pagou, desconsidere.');
    expect(built.repository.tokenHashOf(DUNNING_SCOPE, PARTY_MARIA)).toBe(dunningTokenHash(token));
    await built.service.optOut(token);
    expect(await prefsOf(built)).toMatchObject({ optedOut: true, optedOutVia: 'link' });
  });

  it('WhatsApp: resposta "SAIR" à mensagem enviada (id do provedor) descadastra o cliente e pula o que estava agendado; id desconhecido não muda nada', async () => {
    const built = buildDunningService({ whatsappTemplate: 'cobranca_atraso' });
    seedOpen(built, PARCELA_1, '2026-11-27');
    seedOpen(built, PARCELA_2, '2026-12-17');
    await cycle(built, MON_08);
    const wamid = built.channels.whatsapp.sent[0]!.providerMessageId;
    // A parcela 2 entra na régua depois (lembrete −3 dias): fica agendada.
    await built.repository.atomically(() => built.service.plan(undefined, DUNNING_SCOPE, new Date('2026-12-14T11:00:00.000Z')));
    expect(built.repository.messages(DUNNING_SCOPE).some((row) => row.installmentId === PARCELA_2 && row.status === 'agendada')).toBe(true);

    expect(await built.service.optOutByReply('whatsapp', 'wamid.desconhecido')).toBe(0);
    expect(await prefsOf(built)).toMatchObject({ optedOut: false });
    expect(await built.service.optOutByReply('whatsapp', wamid)).toBe(1);
    expect(await prefsOf(built)).toMatchObject({ optedOut: true, optedOutVia: 'link', reason: 'Pediu para sair respondendo SAIR no WhatsApp' });
    expect(built.repository.messages(DUNNING_SCOPE).filter((row) => row.installmentId === PARCELA_2).map((row) => [row.status, row.skipReason]))
      .toEqual([['pulada', 'cliente_optou_por_nao_receber']]);
    expect(built.audits.at(-1)!.event).toMatchObject({ action: 'dunning.opt_out', resource: 'parties', recordId: PARTY_MARIA, after: { optedOut: true, via: 'resposta_whatsapp' } });
    // Repetir é inofensivo (sem nova trilha).
    const audits = built.audits.length;
    expect(await built.service.optOutByReply('whatsapp', wamid)).toBe(0);
    expect(built.audits).toHaveLength(audits);
  });

  it('o cliente pede para sair DEPOIS da reserva do envio e ANTES da chamada ao provedor → nada sai, mensagem pulada e o dia não fica gasto', async () => {
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10');
    const original = built.repository.companyName.bind(built.repository);
    built.repository.companyName = async (tx, scope) => {
      // Corre durante a montagem do texto (depois de reservar o despacho): o pedido de saída chega agora.
      built.repository.setPrefs(DUNNING_SCOPE, PARTY_MARIA, { optedOut: true, channels: null });
      return original(tx, scope);
    };
    expect(await cycle(built, MON_08)).toMatchObject({ sent: 0, skipped: 1 });
    expect(built.channels.email.attempts).toBe(0);
    expect(built.repository.messages(DUNNING_SCOPE)[0]).toMatchObject({ status: 'pulada', skipReason: 'cliente_optou_por_nao_receber' });
    expect(built.repository.dispatchList(DUNNING_SCOPE)).toEqual([expect.objectContaining({ status: 'falhou', errorCode: 'ENVIO_CANCELADO_ANTES_DO_PROVEDOR' })]);
  });

  it('parcela pausada (ou paga) depois da reserva e antes do provedor → nada sai; pausada fica pulada, paga fica cancelada', async () => {
    const built = buildDunningService({ now: () => MON_21 });
    seedOpen(built, PARCELA_1, '2026-12-10');
    seedOpen(built, PARCELA_3, '2026-12-10');
    await cycle(built, MON_21);
    const original = built.repository.companyName.bind(built.repository);
    built.repository.companyName = async (tx, scope) => {
      built.repository.updateInstallment(DUNNING_SCOPE, PARCELA_1, { paused: true });
      built.repository.recordSettlement(DUNNING_SCOPE, PARCELA_3, { paidCents: 12_345, at: TUE_08.toISOString() });
      return original(tx, scope);
    };
    expect(await built.service.send(DUNNING_SCOPE, TUE_08)).toMatchObject({ sent: 0 });
    expect(built.channels.email.attempts).toBe(0);
    const byInstallment = Object.fromEntries(built.repository.messages(DUNNING_SCOPE).map((row) => [row.installmentId, `${row.status}:${row.skipReason ?? ''}`]));
    expect(byInstallment).toEqual({ [PARCELA_1]: 'pulada:cobranca_pausada', [PARCELA_3]: 'cancelada:' });
  });

  it('falha inesperada num grupo vira log com código (sem dado pessoal) e não derruba os outros', async () => {
    const warnings: Array<{ payload: Record<string, unknown>; message: string }> = [];
    const built = buildDunningService({ logger: { warn: (payload, message) => warnings.push({ payload, message }) } });
    seedOpen(built, PARCELA_1, '2026-12-10');
    built.repository.liveCharges = async () => { throw Object.assign(new Error('falha do banco com maria@cliente.test'), { code: 'BANCO_FORA' }); };
    expect(await cycle(built, MON_08)).toMatchObject({ sent: 0, failed: 1 });
    expect(warnings).toEqual([{ payload: { event: 'dunning_dispatch_failed', channel: 'email', messages: 1, errorCode: 'BANCO_FORA', errorType: 'Error' },
      message: 'A régua não conseguiu enviar um grupo de mensagens.' }]);
    expect(JSON.stringify(warnings)).not.toContain('maria');
  });
});

describe('F3-E7: canal em memória (para os testes)', () => {
  it('registra o que mandou e falha sob comando', async () => {
    const channel = new InMemoryMessageChannel('sms');
    channel.failNext(new MessageChannelError('X', 'rejected'));
    await expect(channel.send(DUNNING_SCOPE, { to: '5511987654321', body: 'oi', idempotencyKey: 'k-0000001' })).rejects.toBeInstanceOf(MessageChannelError);
    await expect(channel.send(DUNNING_SCOPE, { to: '5511987654321', body: 'oi', idempotencyKey: 'k-0000001' })).resolves.toMatchObject({ providerMessageId: expect.any(String) });
    expect(channel.sent).toHaveLength(1);
  });
});

describe('F3-E7: rotina do worker', () => {
  it('regua-cobranca: a cada 15 min, a partir das 8h; planeja e envia na empresa da rodada', async () => {
    const { createDunningJob, DUNNING_JOB } = await import('../api/src/dunning/dunning.job.js');
    type Context = Parameters<ReturnType<typeof createDunningJob>['run']>[0];
    const built = buildDunningService();
    seedOpen(built, PARCELA_1, '2026-12-10');
    const job = createDunningJob(() => ({ service: built.service as unknown as DunningRuntime['service'] }));
    expect(job).toMatchObject({ name: DUNNING_JOB, everyMs: 15 * 60_000, notBeforeHour: 8 });
    expect(DUNNING_JOB).toBe('regua-cobranca');
    const result = await job.run({
      now: MON_08, scope: DUNNING_SCOPE, checkpoint: async () => undefined,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      database: { withTenantScope: (_scope: unknown, work: (tx: unknown) => Promise<unknown>) => built.repository.atomically(() => work(undefined)) } as unknown as Context['database'],
    });
    expect(result).toEqual({ processed: 2, failed: 0 });
    expect(built.channels.email.sent).toHaveLength(1);
    const broken = createDunningJob(() => { throw Object.assign(new Error('x'), { code: 'DUNNING_SIMULATOR_IN_PRODUCTION' }); });
    await expect(broken.run({} as unknown as Context)).rejects.toMatchObject({ code: 'DUNNING_SIMULATOR_IN_PRODUCTION' });
  });
});
