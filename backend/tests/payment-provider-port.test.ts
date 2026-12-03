import { describe, expect, it } from 'vitest';

import { DEFAULT_CHARGE_TERMS } from '../shared/src/finance.js';
import { isValidBrCode } from '../shared/src/pix.js';
import {
  PaymentProviderError,
  type PaymentProvider,
  type PixAutomaticoProvider,
} from '../api/src/payments/payment-provider.port.js';
import {
  PIX_AUTOMATICO_MAX_DAYS_BEFORE,
  PIX_AUTOMATICO_MIN_DAYS_BEFORE,
  PIX_BCB_SPEC_VERSION,
  PixBcbAdapter,
  assertPixAutomaticoWindow,
  bpToPercentText,
  buildPixBrCode,
  centsToValor,
  chargeTermsToCobvValor,
  createPixProvider,
  pixIntegrationStatus,
  pixProviderHealth,
  valorToCents,
} from '../api/src/payments/pix-bcb/index.js';

/*
 * F3-E2: a porta comum de pagamento (criada pela A2) e as partes puras do adaptador Pix do BCB.
 * Nada aqui fala com a rede: o contrato HTTP está em pix-bcb.contract.test.ts (simulador local).
 */

const LOOPBACK_CONFIG = {
  network: 'loopback' as const,
  baseUrl: 'http://127.0.0.1:4630',
  clientId: 'sim-client',
  clientSecret: 'sim-secret',
  pixKey: 'cobranca@empresa-a.test',
  merchantName: 'EMPRESA A',
  merchantCity: 'SAO PAULO',
};

describe('porta comum de pagamento', () => {
  it('PaymentProviderError leva código, status HTTP e mensagem do provedor', () => {
    const error = new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'Cobrança recusada pelo PSP.', 'valor.original inválido');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PaymentProviderError');
    expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
    expect(error.statusCode).toBe(422);
    expect(error.message).toBe('Cobrança recusada pelo PSP.');
    expect(error.providerMessage).toBe('valor.original inválido');
    expect(new PaymentProviderError('PIX_AUTOMATICO_WINDOW', 422).message).toBe('PIX_AUTOMATICO_WINDOW');
  });

  it('o adaptador pix_bcb cumpre a porta de pagamento e a do Pix Automático', () => {
    const adapter = new PixBcbAdapter(LOOPBACK_CONFIG);
    const provider: PaymentProvider = adapter;
    const automatico: PixAutomaticoProvider = adapter;
    expect(provider.id).toBe('pix_bcb');
    expect(provider.supports).toEqual(['pix', 'pix_automatico']);
    expect(typeof automatico.scheduleMandateCharge).toBe('function');
    expect(PIX_BCB_SPEC_VERSION).toBe('2.10.0');
  });
});

describe('conversões do corpo da API Pix', () => {
  it('centavos ↔ "valor" da API (texto com 2 casas, sem float)', () => {
    expect(centsToValor(12345)).toBe('123.45');
    expect(centsToValor(5)).toBe('0.05');
    expect(centsToValor(100)).toBe('1.00');
    expect(valorToCents('123.45')).toBe(12345);
    expect(valorToCents('0.05')).toBe(5);
    expect(valorToCents('1.2')).toBeNull();
    expect(valorToCents('-1.00')).toBeNull();
    expect(valorToCents('1e3')).toBeNull();
    expect(() => centsToValor(0)).toThrow();
    expect(() => centsToValor(1.5)).toThrow();
  });

  it('pontos-base → percentual com 2 casas', () => {
    expect(bpToPercentText(200)).toBe('2.00');
    expect(bpToPercentText(100)).toBe('1.00');
    expect(bpToPercentText(250)).toBe('2.50');
    expect(bpToPercentText(1)).toBe('0.01');
  });

  it('ChargeTerms → multa percentual, juros ao mês (dias corridos) e desconto de valor fixo até a data', () => {
    expect(chargeTermsToCobvValor(40000, DEFAULT_CHARGE_TERMS)).toEqual({
      original: '400.00',
      multa: { modalidade: 2, valorPerc: '2.00' },
      juros: { modalidade: 3, valorPerc: '1.00' },
    });
    expect(chargeTermsToCobvValor(40000, { fineBp: 0, interestMonthlyBp: 0, discountCents: 1000, discountUntil: '2027-03-05', graceDays: 0 })).toEqual({
      original: '400.00',
      desconto: { modalidade: 1, descontoDataFixa: [{ data: '2027-03-05', valorPerc: '10.00' }] },
    });
  });

  it('carência da multa e desconto sem data não têm campo no padrão: recusa, sem chamar o PSP', () => {
    expect(() => chargeTermsToCobvValor(40000, { ...DEFAULT_CHARGE_TERMS, graceDays: 3 })).toThrow(PaymentProviderError);
    expect(() => chargeTermsToCobvValor(40000, { ...DEFAULT_CHARGE_TERMS, discountCents: 100, discountUntil: null })).toThrow(PaymentProviderError);
  });
});

describe('janela do Pix Automático (entre 10 e 2 dias antes do vencimento)', () => {
  const now = new Date('2027-03-01T12:00:00Z'); // hoje em São Paulo: 2027-03-01

  it('aceita de 2 a 10 dias corridos antes e recusa fora disso', () => {
    expect(PIX_AUTOMATICO_MIN_DAYS_BEFORE).toBe(2);
    expect(PIX_AUTOMATICO_MAX_DAYS_BEFORE).toBe(10);
    expect(() => assertPixAutomaticoWindow('2027-03-03', now)).not.toThrow();
    expect(() => assertPixAutomaticoWindow('2027-03-11', now)).not.toThrow();
    for (const dueDate of ['2027-03-12', '2027-03-02', '2027-03-01', '2027-02-27']) {
      try {
        assertPixAutomaticoWindow(dueDate, now);
        throw new Error(`esperava recusa para ${dueDate}`);
      } catch (error) {
        expect(error).toBeInstanceOf(PaymentProviderError);
        expect((error as PaymentProviderError).code).toBe('PIX_AUTOMATICO_WINDOW');
        expect((error as PaymentProviderError).statusCode).toBe(422);
      }
    }
  });

  it('usa o dia de São Paulo: 23h30 de 01/03 em Brasília ainda é 01/03', () => {
    const lateNight = new Date('2027-03-02T02:30:00Z');
    expect(() => assertPixAutomaticoWindow('2027-03-03', lateNight)).not.toThrow();
  });
});

describe('BR Code do Pix (EMV)', () => {
  it('monta copia e cola dinâmico com CRC válido e campo 80 para o Pix Automático', () => {
    const cob = buildPixBrCode({ locationUrl: 'pix.psp.example/qr/v2/abc', merchantName: 'EMPRESA A', merchantCity: 'SAO PAULO' });
    expect(isValidBrCode(cob)).toBe(true);
    expect(cob).toContain('0014br.gov.bcb.pix');
    const rec = buildPixBrCode({ recLocationUrl: 'pix.psp.example/rec/xyz', merchantName: 'EMPRESA A', merchantCity: 'SAO PAULO' });
    expect(isValidBrCode(rec)).toBe(true);
    expect(rec).toContain('80');
  });

  it('nome e cidade longos ou com acento são normalizados no limite do padrão', () => {
    const code = buildPixBrCode({ locationUrl: 'pix.psp.example/qr/v2/abc', merchantName: 'Comércio de Peças e Serviços São João Ltda', merchantCity: 'São José dos Campos' });
    expect(isValidBrCode(code)).toBe(true);
    expect(code).toContain('5925COMERCIO DE PECAS E SERV');
    expect(code).toContain('6015SAO JOSE DOS CA');
  });
});

describe('configuração e estado do provedor Pix', () => {
  it('rede do PSP exige https e certificado (mTLS); simulador só em loopback', () => {
    expect(() => new PixBcbAdapter({ ...LOOPBACK_CONFIG, baseUrl: 'http://10.0.0.5:4630' })).toThrow('PIX_SIMULATOR_REQUIRES_LOOPBACK');
    expect(() => new PixBcbAdapter({ ...LOOPBACK_CONFIG, network: 'psp', baseUrl: 'http://pix.psp.example' })).toThrow('PIX_BASE_URL_MUST_USE_HTTPS');
    expect(() => new PixBcbAdapter({ ...LOOPBACK_CONFIG, network: 'psp', baseUrl: 'https://pix.psp.example' })).toThrow('PIX_CERTIFICATE_REQUIRED');
    expect(() => new PixBcbAdapter({ ...LOOPBACK_CONFIG, pixKey: 'não é chave' })).toThrow('PIX_KEY_INVALID');
  });

  it('tokenUrl só na MESMA origem do PSP (protocolo, host e porta da raiz); outra origem é recusada antes de qualquer chamada', () => {
    const psp = { ...LOOPBACK_CONFIG, network: 'psp' as const, baseUrl: 'https://pix.psp.example/api/v2', certificatePfx: Buffer.from('pfx-sintetico') };
    expect(() => new PixBcbAdapter({ ...psp, tokenUrl: 'https://pix.psp.example/oauth/token' })).not.toThrow();
    expect(() => new PixBcbAdapter({ ...psp, tokenUrl: 'https://pix.psp.example:443/oauth/token' })).not.toThrow();
    expect(() => new PixBcbAdapter({ ...psp, tokenUrl: 'https://atacante.example/oauth/token' })).toThrow('PIX_TOKEN_URL_ORIGIN_MISMATCH');
    expect(() => new PixBcbAdapter({ ...psp, tokenUrl: 'https://oauth.pix.psp.example/oauth/token' })).toThrow('PIX_TOKEN_URL_ORIGIN_MISMATCH');
    expect(() => new PixBcbAdapter({ ...psp, tokenUrl: 'https://pix.psp.example:8443/oauth/token' })).toThrow('PIX_TOKEN_URL_ORIGIN_MISMATCH');
    expect(() => new PixBcbAdapter({ ...LOOPBACK_CONFIG, tokenUrl: 'http://127.0.0.1:4631/oauth/token' })).toThrow('PIX_TOKEN_URL_ORIGIN_MISMATCH');
    expect(() => new PixBcbAdapter({ ...LOOPBACK_CONFIG, tokenUrl: 'http://localhost:4630/oauth/token' })).toThrow('PIX_TOKEN_URL_ORIGIN_MISMATCH');
    expect(() => new PixBcbAdapter({ ...LOOPBACK_CONFIG, tokenUrl: 'http://127.0.0.1:4630/outro/token' })).not.toThrow();
  });

  it('none ou sem conexão → PAYMENT_PROVIDER_NOT_CONFIGURED 503 ("pronto, aguardando credencial")', () => {
    for (const run of [
      () => createPixProvider({ PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630' }, null),
      () => createPixProvider({ PAYMENT_PIX_PROVIDER: 'pix_bcb', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630' }, null),
    ]) {
      try {
        run();
        throw new Error('esperava PAYMENT_PROVIDER_NOT_CONFIGURED');
      } catch (error) {
        expect(error).toBeInstanceOf(PaymentProviderError);
        expect((error as PaymentProviderError).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
        expect((error as PaymentProviderError).statusCode).toBe(503);
        expect((error as PaymentProviderError).message).toMatch(/aguardando credencial/u);
      }
    }
  });

  it('simulador funciona sem conexão (credencial falsa do próprio simulador); produção recusa', () => {
    const adapter = createPixProvider({ PAYMENT_PIX_PROVIDER: 'simulador', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630' }, null);
    expect(adapter).toBeInstanceOf(PixBcbAdapter);
    expect(() => createPixProvider({ PAYMENT_PIX_PROVIDER: 'simulador', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630', NODE_ENV: 'production' }, null))
      .toThrow('PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  });

  it('estado e saúde sem credencial não chamam a rede', async () => {
    expect(pixIntegrationStatus({ PAYMENT_PIX_PROVIDER: 'none' })).toEqual({ id: 'pix-bcb', provider: 'none', mode: 'desligado' });
    expect(pixIntegrationStatus({ PAYMENT_PIX_PROVIDER: 'simulador' }).mode).toBe('simulador');
    expect(pixIntegrationStatus({ PAYMENT_PIX_PROVIDER: 'pix_bcb' }).mode).toBe('real');
    const health = await pixProviderHealth({ PAYMENT_PIX_PROVIDER: 'pix_bcb', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630' }, null);
    expect(health.status).toBe('nao_configurado');
    expect(health.latencyMs).toBeNull();
    expect(health.message).toMatch(/aguardando credencial/u);
  });
});
