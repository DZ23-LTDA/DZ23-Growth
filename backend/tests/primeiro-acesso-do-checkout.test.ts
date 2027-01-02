import { createHash, createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  BillingProvisioningService, InMemoryBillingProvisioningRepository, InMemoryBillingRepository, StripeWebhookService, createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';

import type { AppEnv } from '../api/src/config/env.js';
import type { PasswordVerifier } from '../api/src/auth/index.js';
import type { ProvisioningEmailSender } from '../api/src/billing/provisioning/provisioning.types.js';

const SEGREDO = 'whsec_sintetico';
const SESSAO = 'cs_primeiro_acesso';
const MINUTO = 60_000;
const QUEDA = new Error('queda SINTETICA');

type Entrega = Awaited<ReturnType<ProvisioningEmailSender['sendFirstAccess']>>;
const sha = (texto: string) => createHash('sha256').update(texto).digest('hex');

/** O cadastro em memória que sabe se a trava está na mão, e que pode cair antes ou depois de cada gravação do envio. */
class Cadastro extends InMemoryBillingProvisioningRepository {
  trava = false;
  cai: string | undefined;

  override async withProvisioningLock<T>(...[, work]: Parameters<InMemoryBillingProvisioningRepository['withProvisioningLock']>): Promise<T> {
    this.trava = true;
    try { return await work(this) as T; } finally { this.trava = false; }
  }
  override claimFirstAccessEmail(...args: Parameters<InMemoryBillingProvisioningRepository['claimFirstAccessEmail']>) {
    return this.comQueda('reserva', () => super.claimFirstAccessEmail(...args));
  }
  override finishFirstAccessEmail(...args: Parameters<InMemoryBillingProvisioningRepository['finishFirstAccessEmail']>) {
    return this.comQueda('resultado', () => super.finishFirstAccessEmail(...args));
  }
  async comQueda<T>(passo: string, work: () => Promise<T>): Promise<T> {
    if (this.cai === `antes:${passo}`) { this.cai = undefined; throw QUEDA; }
    const feito = await work();
    if (this.cai === `depois:${passo}`) { this.cai = undefined; throw QUEDA; }
    return feito;
  }
  get registro() { return this.onboarding.get(SESSAO)!; }
  /** O processo caiu há mais de um minuto. */
  passarMinuto() { this.onboarding.set(SESSAO, { ...this.registro, updatedAt: new Date(Date.parse(this.registro.updatedAt) - 2 * MINUTO).toISOString() }); }
}

function montar(responder: (vez: number) => Entrega | Promise<Entrega> = () => ({ status: 'sent' })) {
  const cadastro = new Cadastro();
  const envios: Array<{ link: string; trava: boolean; gravado: boolean }> = [];
  const billing = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv({} as AppEnv) });
  const provisioning = new BillingProvisioningService({
    repository: cadastro, billingRepository: billing, passwordVerifier: {} as PasswordVerifier, appPublicUrl: 'https://app.dz23.test/',
    emailSender: {
      sendFirstAccess: ({ setupUrl }) => cadastro.comQueda('envio', async () => {
        envios.push({ link: decodeURIComponent(new URL(setupUrl).searchParams.get('token')!), trava: cadastro.trava, gravado: Boolean(cadastro.onboarding.get(SESSAO)?.companyId) });
        return responder(envios.length);
      }),
    },
  });
  const webhooks = new StripeWebhookService(billing, SEGREDO, provisioning);
  const aceite = new Date().toISOString();
  const entregar = () => {
    const rawBody = Buffer.from(JSON.stringify({ id: 'evt_primeiro_acesso', type: 'checkout.session.completed', data: { object: {
      id: SESSAO, customer: 'cus_primeiro_acesso', subscription: 'sub_primeiro_acesso', status: 'complete', metadata: {
        checkoutType: 'tenant_provisioning', ownerEmail: 'dona@example.com', ownerName: 'Dona Teste', companyName: 'Empresa Teste', tenantSlug: 'empresa-teste',
        companySlug: 'empresa-teste', planCode: 'professional', interval: 'monthly', termsAcceptedAt: aceite, termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
        privacyAcceptedAt: aceite, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
      } } } }));
    const t = Math.floor(Date.now() / 1_000);
    return webhooks.process({ rawBody, signatureHeader: `t=${t},v1=${createHmac('sha256', SEGREDO).update(`${t}.${rawBody.toString('utf8')}`).digest('hex')}` });
  };
  return { cadastro, billing, envios, entregar };
}

describe('e-mail de primeiro acesso do checkout', () => {
  it('sai com o cadastro já gravado e sem a trava do cadastro; a entrega repetida não envia de novo', async () => {
    const { cadastro, envios, entregar } = montar();
    await expect(entregar()).resolves.toMatchObject({ processed: true });
    await expect(entregar()).resolves.toMatchObject({ duplicate: true });
    expect(envios).toEqual([{ link: envios[0]!.link, trava: false, gravado: true }]);
    expect(cadastro.registro).toMatchObject({ status: 'email_sent', emailStatus: 'sent', setupTokenHash: sha(envios[0]!.link) });
  });

  it.each<[string, () => Entrega, string]>([
    ['recusa', () => ({ status: 'failed', reasonCode: 'EMAIL_PROVIDER_FAILED' }), 'EMAIL_PROVIDER_FAILED'],
    ['não responde', () => { throw new Error('sem rede SINTETICO'); }, 'EMAIL_PROVIDER_UNREACHABLE'],
  ])('o provedor %s: o motivo fica gravado, o aviso não fecha e a próxima entrega só envia', async (_nome, falhar, motivo) => {
    const { cadastro, billing, envios, entregar } = montar((vez) => (vez === 1 ? falhar() : { status: 'sent' }));
    await expect(entregar()).rejects.toMatchObject({ code: 'BILLING_FIRST_ACCESS_EMAIL_FAILED', statusCode: 503 });
    const primeiro = cadastro.registro;
    expect(primeiro).toMatchObject({ status: 'provisioned', emailStatus: 'failed', errorCode: motivo });
    const assinatura = await billing.getSubscriptionByStripeId('sub_primeiro_acesso');

    await expect(entregar()).resolves.toMatchObject({ processed: true });
    expect(cadastro.registro).toMatchObject({ id: primeiro.id, companyId: primeiro.companyId, emailStatus: 'sent', setupTokenHash: sha(envios[1]!.link) });
    expect(cadastro.registro.errorCode).toBeUndefined();
    expect(await billing.getSubscriptionByStripeId('sub_primeiro_acesso')).toEqual(assinatura);
    expect([cadastro.tenants.size, cadastro.companies.size, cadastro.users.size, envios.length]).toEqual([1, 1, 1, 2]);
  });

  it('caindo em qualquer passo do envio, a próxima entrega termina com um link que vale e um cadastro só', async () => {
    for (const passo of ['reserva', 'envio', 'resultado']) for (const quando of ['antes', 'depois']) {
      const ponto = `${quando}:${passo}`;
      const { cadastro, envios, entregar } = montar();
      cadastro.cai = ponto;
      const primeira = await entregar().then(() => 'ok', () => 'caiu');
      if (primeira === 'caiu') {
        // Reservado e sem resultado: por um minuto pode haver outro processo enviando.
        if (cadastro.registro.emailStatus === 'sending') {
          const antes = envios.length;
          await expect(entregar(), ponto).rejects.toMatchObject({ code: 'BILLING_FIRST_ACCESS_EMAIL_IN_PROGRESS', statusCode: 503 });
          expect(envios.length, ponto).toBe(antes);
          cadastro.passarMinuto();
        }
        await expect(entregar(), ponto).resolves.toMatchObject({ processed: true });
      }
      expect(cadastro.cai, ponto).toBeUndefined();
      expect(cadastro.registro, ponto).toMatchObject({ emailStatus: 'sent', setupTokenHash: sha(envios.at(-1)!.link) });
      expect([cadastro.tenants.size, cadastro.companies.size, cadastro.users.size], ponto).toEqual([1, 1, 1]);
    }
  });

  it('quem entra antes de o resultado ser gravado continua com o cadastro concluído', async () => {
    const montado = montar(async () => {
      const { id, tenantId, companyId } = montado.cadastro.registro;
      await montado.cadastro.markOnboardingCompleted({ id, tenantId: tenantId!, companyId: companyId!, consumedAt: new Date() });
      return { status: 'sent' };
    });
    await expect(montado.entregar()).resolves.toMatchObject({ processed: true });
    expect(montado.cadastro.registro).toMatchObject({ status: 'completed', emailStatus: 'sent' });
  });
});
