import { createHmac, createPublicKey } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ResendPasswordResetEmailDispatcher } from '../api/src/auth/account-flows/password-reset-email.dispatcher.js';
import { ResendProvisioningEmailSender } from '../api/src/billing/index.js';
import { DunningDeliveryService, InMemoryDunningDeliveryStore } from '../api/src/dunning/delivery-receipts.js';
import { checkEmailDomain } from '../api/src/email/domain-check.js';
import * as remetente from '../api/src/email/sender-policy.js';
import { EmailIntegrationConsumer, validateSmtpCredentials } from '../api/src/integration-connections/email-integration.consumer.js';

import type { ConfigService } from '../api/src/config/config.service.js';
import type { IntegrationConnectionService } from '../api/src/integration-connections/index.js';

const { platformSender } = remetente;

/* DNS e provedores são portas simuladas: nada sai para a rede. */
const AGORA = new Date('2027-03-01T12:00:00.000Z');
const diasAtras = (dias: number) => new Date(AGORA.getTime() - dias * 86_400_000);
/** Registro DKIM do tamanho pedido, com módulo fixo de bytes repetidos: nenhuma chave é gerada e não existe parte privada. */
const chaveDe = (bits: number) => createPublicKey({ key: { kty: 'RSA', n: Buffer.alloc(bits / 8, 0xc5).toString('base64url'), e: 'AQAB' }, format: 'jwk' })
  .export({ type: 'spki', format: 'der' }).toString('base64');
const chave = chaveDe(2048);

function dns(extra: Record<string, string[]> = {}) {
  const zona: Record<string, string[]> = {
    'empresa.com.br': ['v=spf1 include:_spf.provedor.com -all', 'outro-registro=1'],
    '_spf.provedor.com': ['v=spf1 ip4:54.240.0.0/18 -all'],
    'sel._domainkey.empresa.com.br': [`v=DKIM1; k=rsa; p=${chave}`],
    '_dmarc.empresa.com.br': ['v=DMARC1; p=reject; rua=mailto:dmarc@empresa.com.br'],
    ...extra,
  };
  return async (nome: string) => zona[nome] ?? [];
}
const conferir = async (extra: Record<string, string[]> = {}, dias = 90, dkimSelectors = ['sel']) =>
  (await checkEmailDomain({ domain: 'empresa.com.br', dkimSelectors, resolveTxt: dns(extra), dmarcSince: diasAtras(dias), now: AGORA })).problems.map((item) => item.code);
const dmarc = (texto: string) => ({ '_dmarc.empresa.com.br': [texto] });

afterEach(() => vi.unstubAllGlobals());

describe('verificador do domínio de e-mail', () => {
  it('aprova o domínio com os três registros firmes, e p=none dentro do prazo', async () => {
    expect(await conferir()).toEqual([]);
    expect(await conferir(dmarc('v=DMARC1; p=none; rua=mailto:dmarc@empresa.com.br'), 10)).toEqual([]);
  });

  it.each([
    ['sem SPF', { 'empresa.com.br': [] }, 'SPF_MISSING'],
    ['dois SPF', { 'empresa.com.br': ['v=spf1 -all', 'v=spf1 include:_spf.provedor.com -all'] }, 'SPF_MULTIPLE'],
    ['+all', { 'empresa.com.br': ['v=spf1 +all'] }, 'SPF_PASS_ALL'],
    ['all sem sinal', { 'empresa.com.br': ['v=spf1 all'] }, 'SPF_PASS_ALL'],
    ['?all', { 'empresa.com.br': ['v=spf1 ?all'] }, 'SPF_NEUTRAL'],
    ['sem all', { 'empresa.com.br': ['v=spf1 ip4:54.240.0.0/18'] }, 'SPF_NO_ALL'],
    ['+all escondido no include', { '_spf.provedor.com': ['v=spf1 +all'] }, 'SPF_INCLUDE_PASS_ALL'],
    ['faixa do mundo inteiro', { 'empresa.com.br': ['v=spf1 ip4:0.0.0.0/0 -all'] }, 'SPF_RANGE_TOO_WIDE'],
    ['include quebrado', { '_spf.provedor.com': [] }, 'SPF_INCLUDE_BROKEN'],
    ['mais de 10 consultas', { 'empresa.com.br': [`v=spf1 ${Array.from({ length: 11 }, (_, i) => `a:h${i}.empresa.com.br`).join(' ')} -all`] }, 'SPF_TOO_MANY_LOOKUPS'],
    ['sem DKIM', { 'sel._domainkey.empresa.com.br': [] }, 'DKIM_MISSING'],
    ['DKIM revogado', { 'sel._domainkey.empresa.com.br': ['v=DKIM1; p='] }, 'DKIM_REVOKED'],
    ['DKIM em teste', { 'sel._domainkey.empresa.com.br': [`v=DKIM1; t=y; p=${chave}`] }, 'DKIM_TEST_MODE'],
    ['chave que não é chave', { 'sel._domainkey.empresa.com.br': ['v=DKIM1; p=AAAA'] }, 'DKIM_WEAK'],
    ['chave curta demais', { 'sel._domainkey.empresa.com.br': [`v=DKIM1; k=rsa; p=${chaveDe(1016)}`] }, 'DKIM_WEAK'],
    ['sem DMARC', { '_dmarc.empresa.com.br': [] }, 'DMARC_MISSING'],
    ['dois DMARC', { '_dmarc.empresa.com.br': ['v=DMARC1; p=reject', 'v=DMARC1; p=none'] }, 'DMARC_MULTIPLE'],
    ['p=none depois do prazo', dmarc('v=DMARC1; p=none; rua=mailto:d@empresa.com.br'), 'DMARC_NONE_TOO_LONG'],
    ['quarentena depois do prazo', dmarc('v=DMARC1; p=quarantine; rua=mailto:d@empresa.com.br'), 'DMARC_QUARANTINE_TOO_LONG'],
    ['subdomínio aberto', dmarc('v=DMARC1; p=reject; sp=none; rua=mailto:d@empresa.com.br'), 'DMARC_SUBDOMAIN_OPEN'],
    ['pct parcial', dmarc('v=DMARC1; p=reject; pct=10; rua=mailto:d@empresa.com.br'), 'DMARC_PARTIAL'],
    ['sem relatórios', dmarc('v=DMARC1; p=reject'), 'DMARC_NO_REPORTS'],
  ])('reprova: %s', async (_nome, extra, esperado) => {
    expect(await conferir(extra as unknown as Record<string, string[]>)).toContain(esperado);
  });

  it('reprova sem seletor DKIM, sem a data do DMARC e com o DNS fora do ar', async () => {
    expect(await conferir({}, 90, [])).toContain('DKIM_MISSING');
    const semData = await checkEmailDomain({ domain: 'empresa.com.br', dkimSelectors: ['sel'], resolveTxt: dns(dmarc('v=DMARC1; p=none; rua=mailto:d@e.com')), now: AGORA });
    expect(semData.problems.map((item) => item.code)).toContain('DMARC_NONE_TOO_LONG');
    const fora = await checkEmailDomain({ domain: 'empresa.com.br', dkimSelectors: ['sel'], resolveTxt: async () => { throw new Error('ESERVFAIL'); }, now: AGORA });
    expect(fora).toMatchObject({ ok: false, problems: [{ code: 'DNS_UNAVAILABLE' }] });
  });
});

describe('trava no envio', () => {
  const config = (values: Record<string, string | undefined>) => ({ get: (key: string) => values[key] }) as unknown as ConfigService;

  it.each([
    'DZ23 <no-reply@banco-falso.com>',
    'DZ23 <no-reply@dz23.com.br.falso.com>',
    'DZ23 <no-reply@dz23.com.br>\r\nBcc: vitima@example.com',
    'DZ23 <no-reply@dz23.com.br>, Outro <x@falso.com>',
    'no-reply@dz23.com.br, x@falso.com',
    'DZ23 <no-reply@sub.dz23.com.br>',
  ])('SMTP_FROM trocado (%j) não envia nada', async (from) => {
    const rede = vi.fn();
    vi.stubGlobal('fetch', rede);
    const c = config({ SMTP_FROM: from, RESEND_API_KEY: 'chave-de-teste', APP_PUBLIC_URL: 'https://app.dz23.com.br' });
    expect(await new ResendPasswordResetEmailDispatcher(c).dispatch({ to: 'a@example.com', token: 't' })).toEqual({ status: 'failed', reasonCode: 'EMAIL_SENDER_NOT_ALLOWED' });
    expect(await new ResendProvisioningEmailSender(c).sendTrialCode({ to: 'a@example.com', code: '123456' })).toEqual({ status: 'failed', reasonCode: 'EMAIL_SENDER_NOT_ALLOWED' });
    expect(rede).not.toHaveBeenCalled();
  });

  it('o remetente do domínio verificado passa, e o domínio pode ser trocado pela dona', () => {
    expect(platformSender(config({ SMTP_FROM: 'DZ23 <avisos@dz23.com.br>' }))).toBe('DZ23 <avisos@dz23.com.br>');
    expect(platformSender(config({}))).toBe('DZ23 <no-reply@dz23.com.br>');
    expect(platformSender(config({ SMTP_FROM: 'oi@novo.com.br', EMAIL_SENDER_DOMAIN: 'novo.com.br' }))).toBe('oi@novo.com.br');
  });

  const smtp = { host: 'smtp.example.com', port: '587', secure: 'false', username: 'caixa@empresa.com.br', password: 'senha-de-teste', fromEmail: 'contato@empresa.com.br', fromName: 'Empresa' };
  const contexto = { tenantId: 't', companyId: 'c', actorId: 'u' };
  const ip = async () => [{ address: '93.184.216.34', family: 4 as const }];

  function consumidor(credentials: Record<string, string>, extra: Record<string, string[]> = {}) {
    const sendMail = vi.fn(async (mail: { to: string }) => ({ messageId: '<1@x>', accepted: [mail.to] }));
    const connections = { resolveRuntimeCredentialSet: async () => ({ credentials }), recordRuntimeOperation: async () => undefined } as unknown as IntegrationConnectionService;
    const consumer = new EmailIntegrationConsumer({
      connections, resolve: ip, resolveTxt: dns(extra), createTransport: () => ({ verify: async () => true, sendMail: sendMail as never, close: () => undefined }),
    });
    return { sendMail, enviar: (subject = 'Assunto') => consumer.sendSmtpEmail(contexto, { to: 'cliente@example.com', subject, text: 'Oi' }) };
  }

  it('a empresa entra na própria conta SMTP e manda em nome do domínio de outra', async () => {
    const t = consumidor({ ...smtp, username: 'conta@outra.com' }, { 'empresa.com.br': [], '_dmarc.empresa.com.br': [] });
    await expect(t.enviar()).rejects.toMatchObject({ code: 'SMTP_SENDER_DOMAIN_NOT_VERIFIED' });
    expect(t.sendMail).not.toHaveBeenCalled();
    await expect(validateSmtpCredentials({ ...smtp, username: 'conta@outra.com' }, { scope: contexto, resolve: ip, resolveTxt: dns({ 'empresa.com.br': ['v=spf1 +all'] }) }))
      .rejects.toMatchObject({ code: 'SMTP_SENDER_DOMAIN_NOT_VERIFIED' });
  });

  it('conta do mesmo domínio envia; com outra conta, o domínio de terceiro bem protegido também não envia', async () => {
    await expect(consumidor(smtp).enviar()).resolves.toMatchObject({ accepted: true });
    // SPF e DMARC firmes só provam que o domínio é bem cuidado, não que ele é desta empresa.
    for (const username of ['apikey', 'conta@outra.com']) {
      const t = consumidor({ ...smtp, username });
      await expect(t.enviar(), username).rejects.toMatchObject({ code: 'SMTP_SENDER_DOMAIN_NOT_VERIFIED' });
      expect(t.sendMail).not.toHaveBeenCalled();
    }
  });

  it('o registro no DNS do domínio prova a empresa: o dela envia, o de outra empresa não, e sem SPF e DMARC também não', async () => {
    const registro = (companyId: string) => remetente.senderProofRecord({ tenantId: contexto.tenantId, companyId, domain: 'empresa.com.br' });
    const proprio = registro(contexto.companyId);
    const apikey = { ...smtp, username: 'apikey' };
    expect(proprio.name).toBe('_dz23.empresa.com.br');
    await expect(consumidor(apikey, { [proprio.name]: [proprio.value] }).enviar()).resolves.toMatchObject({ accepted: true });
    await expect(consumidor(apikey, { [proprio.name]: [registro('outra').value] }).enviar()).rejects.toMatchObject({ code: 'SMTP_SENDER_DOMAIN_NOT_VERIFIED' });
    await expect(consumidor(apikey, { [proprio.name]: [proprio.value], '_dmarc.empresa.com.br': [] }).enviar()).rejects.toMatchObject({ code: 'SMTP_SENDER_DOMAIN_NOT_VERIFIED' });
    // Quem não tem o registro recebe na recusa o texto exato a criar.
    await expect(consumidor(apikey).enviar()).rejects.toThrow(proprio.value);
  });

  it('cabeçalho escondido no assunto, no nome ou no endereço do remetente', async () => {
    const t = consumidor(smtp);
    await expect(t.enviar('Oi\r\nBcc: vitima@example.com')).rejects.toMatchObject({ code: 'EMAIL_INPUT_INVALID' });
    await expect(consumidor({ ...smtp, fromName: 'Empresa\nReply-To: x@falso.com' }).enviar()).rejects.toMatchObject({ code: 'EMAIL_INPUT_INVALID' });
    await expect(consumidor({ ...smtp, fromEmail: 'a@empresa.com.br>\r\nBcc: v@x.com' }).enviar()).rejects.toMatchObject({ code: 'EMAIL_INPUT_INVALID' });
    expect(t.sendMail).not.toHaveBeenCalled();
  });
});

describe('aviso recebido do provedor só com assinatura válida', () => {
  const segredo = `whsec_${Buffer.from('segredo-de-teste-svix-0123456789').toString('base64')}`;
  const corpo = JSON.stringify({ type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: 'msg-1' } });
  const assinar = (id: string, quando: number, texto: string) => `v1,${createHmac('sha256', Buffer.from(segredo.slice(6), 'base64')).update(`${id}.${quando}.${texto}`).digest('base64')}`;

  it('sem assinatura, assinatura de outro corpo ou carimbo velho → recusa sem mudar a mensagem', async () => {
    const store = new InMemoryDunningDeliveryStore();
    const id = store.seed({ tenantId: 't', companyId: 'c' }, { channel: 'email', providerMessageId: 'msg-1' });
    const service = new DunningDeliveryService({ store, secrets: { resendWebhookSecret: segredo } });
    const agora = Math.floor(Date.now() / 1000);
    const receber = (headers: Record<string, string>) => service.handle('resend', Buffer.from(corpo), headers);
    const base = { 'svix-id': 'm1', 'svix-timestamp': String(agora) };
    await expect(receber(base)).rejects.toMatchObject({ code: 'DUNNING_RECEIPT_INVALID' });
    await expect(receber({ ...base, 'svix-signature': assinar('m1', agora, `${corpo} `) })).rejects.toMatchObject({ code: 'DUNNING_RECEIPT_INVALID' });
    await expect(receber({ 'svix-id': 'm1', 'svix-timestamp': String(agora - 3_600), 'svix-signature': assinar('m1', agora - 3_600, corpo) })).rejects.toMatchObject({ code: 'DUNNING_RECEIPT_INVALID' });
    expect(store.get(id)?.deliveryStatus).toBeNull();
    await receber({ ...base, 'svix-signature': assinar('m1', agora, corpo) });
    expect(store.get(id)?.deliveryStatus).toBe('entregue');
  });
});
