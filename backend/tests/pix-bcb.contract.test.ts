import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_CHARGE_TERMS } from '../shared/src/finance.js';
import { buildTxid, isValidBrCode, isValidTxid } from '../shared/src/pix.js';
import { PaymentProviderError, type CreateChargeInput } from '../api/src/payments/payment-provider.port.js';
import { PixBcbAdapter, type PixBcbAdapterOptions } from '../api/src/payments/pix-bcb/index.js';
import { startPixBcbSimulator, type PixBcbSimulator } from '../scripts/simuladores/pix-bcb-simulador.js';

/*
 * F3-E2: teste de CONTRATO do adaptador Pix pelo padrão da API Pix do Banco Central (v2.10.0,
 * https://github.com/bacen/pix-api). Roda contra o simulador local (HTTP de verdade em 127.0.0.1;
 * nada sai da máquina). O bloco "sandbox real" só roda com PIX_SANDBOX_URL e a credencial de
 * sandbox no ambiente; sem isso fica `skip` ("aguardando credencial").
 */

const NOW = new Date('2027-03-01T12:00:00Z'); // hoje em São Paulo: 2027-03-01
const CHARGE_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const CHARGE_V_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const CHARGE_PAY_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d';
const CHARGE_REC_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e';

type Delivery = { path: string; body: string };

let simulator: PixBcbSimulator;
let receiver: Server;
let receiverUrl: string;
const deliveries: Delivery[] = [];

async function startReceiver(): Promise<void> {
  receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      deliveries.push({ path: request.url ?? '/', body: Buffer.concat(chunks).toString('utf8') });
      response.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/webhooks/pix/token-secreto`;
}

beforeAll(async () => {
  simulator = await startPixBcbSimulator({ clientId: 'sim-client', clientSecret: 'sim-secret', now: () => NOW });
  await startReceiver();
});

afterAll(async () => {
  await simulator.close();
  receiver.closeAllConnections();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

function adapter(options: Partial<PixBcbAdapterOptions> = {}): PixBcbAdapter {
  return new PixBcbAdapter({
    network: 'loopback',
    baseUrl: simulator.url,
    clientId: 'sim-client',
    clientSecret: 'sim-secret',
    pixKey: 'cobranca@empresa-a.test',
    merchantName: 'EMPRESA A',
    merchantCity: 'SAO PAULO',
    receiverAccount: { conta: '123456', tipoConta: 'CORRENTE', agencia: '0001' },
    now: () => NOW,
    ...options,
  } as PixBcbAdapterOptions);
}

function chargeInput(overrides: Partial<CreateChargeInput> = {}): CreateChargeInput {
  return {
    chargeId: CHARGE_ID,
    kind: 'pix',
    amountCents: 12345,
    dueDate: null,
    expiresInSeconds: 3600,
    payer: { name: 'Maria da Silva', document: { kind: 'cpf', value: '52998224725' }, email: 'maria@cliente.test', phone: null, address: null },
    description: 'Parcela 1 de 3',
    terms: DEFAULT_CHARGE_TERMS,
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown>): Promise<PaymentProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PaymentProviderError) return error;
    throw error;
  }
  throw new Error('esperava PaymentProviderError');
}

function lastRequest(method: string, pathPrefix: string) {
  const found = [...simulator.requests].reverse().find((request) => request.method === method && request.path.startsWith(pathPrefix));
  if (!found) throw new Error(`nenhuma chamada ${method} ${pathPrefix}`);
  return found;
}

describe('contrato API Pix do BCB — cobrança imediata (cob)', () => {
  it('PUT /v2/cob/{txid} com OAuth, txid do chargeId, valor e expiração; BR Code com CRC válido', async () => {
    const charge = await adapter().createCharge(chargeInput());
    const txid = buildTxid(CHARGE_ID);
    expect(isValidTxid(txid)).toBe(true);
    expect(charge).toMatchObject({ providerChargeId: txid, txid, status: 'ativa' });
    expect(isValidBrCode(charge.pixCopiaECola!)).toBe(true);
    expect(charge.expiresAt).toBe('2027-03-01T13:00:00.000Z');

    const request = lastRequest('PUT', `/v2/cob/${txid}`);
    expect(request.authorization).toMatch(/^Bearer /u);
    expect(request.body).toMatchObject({
      calendario: { expiracao: 3600 },
      devedor: { cpf: '52998224725', nome: 'Maria da Silva' },
      valor: { original: '123.45' },
      chave: 'cobranca@empresa-a.test',
      solicitacaoPagador: 'Parcela 1 de 3',
    });
    expect(simulator.requests.some((item) => item.path === '/oauth/token' && item.method === 'POST')).toBe(true);
  });

  it('o mesmo chargeId duas vezes devolve a mesma cobrança (idempotente; o PSP recusa txid repetido)', async () => {
    const again = await adapter().createCharge(chargeInput());
    expect(again.providerChargeId).toBe(buildTxid(CHARGE_ID));
    expect(simulator.chargeCount()).toBe(1);
  });

  it('mesmo chargeId com outro valor → PAYMENT_PROVIDER_REJECTED (nunca troca o valor em silêncio)', async () => {
    const error = await errorOf(adapter().createCharge(chargeInput({ amountCents: 99999 })));
    expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
  });

  it('consulta e cancelamento (PATCH status REMOVIDA_PELO_USUARIO_RECEBEDOR)', async () => {
    const txid = buildTxid(CHARGE_ID);
    expect((await adapter().getCharge(txid)).status).toBe('ativa');
    await adapter().cancelCharge(txid);
    expect(lastRequest('PATCH', `/v2/cob/${txid}`).body).toEqual({ status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' });
    expect((await adapter().getCharge(txid)).status).toBe('cancelada');
  });

  it('PSP diz CONCLUIDA sem o array pix → continua ativa, sem valor pago (nunca "paga" sem valor; a reconsulta decide)', async () => {
    const chargeId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a90';
    const created = await adapter().createCharge(chargeInput({ chargeId }));
    simulator.concludeWithoutPix(created.providerChargeId);
    const fetched = await adapter().getCharge(created.providerChargeId);
    expect(fetched.status).toBe('ativa');
    expect(fetched.paidCents).toBeUndefined();
  });
});

describe('contrato API Pix do BCB — cobrança com vencimento (cobv)', () => {
  it('PUT /v2/cobv/{txid} com vencimento, devedor, multa, juros e desconto iguais a ChargeTerms', async () => {
    const terms = { fineBp: 200, interestMonthlyBp: 100, discountCents: 1000, discountUntil: '2027-03-05', graceDays: 0 };
    const charge = await adapter().createCharge(chargeInput({
      chargeId: CHARGE_V_ID,
      amountCents: 40000,
      dueDate: '2027-03-10',
      terms,
      payer: {
        name: 'Comércio Exemplo Ltda',
        document: { kind: 'cnpj', value: '11222333000181' },
        email: null,
        phone: null,
        address: { street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001000' },
      },
    }));
    const txid = buildTxid(CHARGE_V_ID);
    expect(charge).toMatchObject({ providerChargeId: txid, status: 'ativa' });
    expect(isValidBrCode(charge.pixCopiaECola!)).toBe(true);

    expect(lastRequest('PUT', `/v2/cobv/${txid}`).body).toEqual({
      calendario: { dataDeVencimento: '2027-03-10', validadeAposVencimento: 30 },
      devedor: { cnpj: '11222333000181', nome: 'Comércio Exemplo Ltda', logradouro: 'Rua A, 10', cidade: 'São Paulo', uf: 'SP', cep: '01001000' },
      valor: {
        original: '400.00',
        multa: { modalidade: 2, valorPerc: '2.00' },
        juros: { modalidade: 3, valorPerc: '1.00' },
        desconto: { modalidade: 1, descontoDataFixa: [{ data: '2027-03-05', valorPerc: '10.00' }] },
      },
      chave: 'cobranca@empresa-a.test',
      solicitacaoPagador: 'Parcela 1 de 3',
    });
  });

  it('consulta e cancelamento caem no cobv quando o txid não é de cob', async () => {
    const txid = buildTxid(CHARGE_V_ID);
    expect((await adapter().getCharge(txid)).status).toBe('ativa');
    await adapter().cancelCharge(txid);
    expect(lastRequest('PATCH', `/v2/cobv/${txid}`).body).toEqual({ status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' });
    expect((await adapter().getCharge(txid)).status).toBe('cancelada');
  });

  it('sem CPF/CNPJ do devedor ou com carência → recusa antes de chamar o PSP', async () => {
    const before = simulator.requests.length;
    const noDocument = await errorOf(adapter().createCharge(chargeInput({
      chargeId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60', dueDate: '2027-03-10',
      payer: { name: 'Sem Documento', document: null, email: null, phone: null, address: null },
    })));
    expect(noDocument.code).toBe('PAYMENT_PROVIDER_REJECTED');
    const grace = await errorOf(adapter().createCharge(chargeInput({
      chargeId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61', dueDate: '2027-03-10', terms: { ...DEFAULT_CHARGE_TERMS, graceDays: 2 },
    })));
    expect(grace.code).toBe('PAYMENT_PROVIDER_REJECTED');
    const boleto = await errorOf(adapter().createCharge(chargeInput({ kind: 'boleto_pix' })));
    expect(boleto.code).toBe('PAYMENT_PROVIDER_REJECTED');
    expect(simulator.requests.length).toBe(before);
  });
});

describe('contrato API Pix do BCB — pagamento e webhook', () => {
  it('registra o webhook, paga no simulador e o corpo vira charge.paid com o valor; consulta confirma', async () => {
    const pix = adapter();
    await pix.configureWebhooks(receiverUrl);
    expect(lastRequest('PUT', '/v2/webhook/').body).toEqual({ webhookUrl: receiverUrl });

    const charge = await pix.createCharge(chargeInput({ chargeId: CHARGE_PAY_ID, amountCents: 40827 }));
    const paid = await simulator.pay(charge.providerChargeId);
    expect(paid.delivered).toBe(200);

    const delivery = deliveries.find((item) => item.path.endsWith('/pix') && item.body.includes(charge.providerChargeId));
    expect(delivery?.path).toBe('/webhooks/pix/token-secreto/pix');
    const events = pix.verifyWebhook(Buffer.from(delivery!.body), {});
    expect(events).toEqual([{
      eventId: paid.endToEndId,
      type: 'charge.paid',
      providerChargeId: charge.providerChargeId,
      paidCents: 40827,
      paidAt: expect.any(String),
      endToEndId: paid.endToEndId,
    }]);

    const confirmed = await pix.getCharge(charge.providerChargeId);
    expect(confirmed).toMatchObject({ status: 'paga', paidCents: 40827, endToEndId: paid.endToEndId });
  });

  it('corpo inválido, enorme ou fora do formato → PAYMENT_WEBHOOK_SIGNATURE_INVALID 400', () => {
    const pix = adapter();
    for (const body of ['não é json', '{"pix":[{"txid":"x"}]}', '{"outra":[]}', `{"pix":[],"x":"${'a'.repeat(300 * 1024)}"}`]) {
      try {
        pix.verifyWebhook(Buffer.from(body), {});
        throw new Error('esperava recusa');
      } catch (error) {
        expect(error).toBeInstanceOf(PaymentProviderError);
        expect((error as PaymentProviderError).code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
        expect((error as PaymentProviderError).statusCode).toBe(400);
      }
    }
  });

  it('Pix recebido sem txid (QR estático) não é cobrança: nenhum evento', () => {
    const body = JSON.stringify({ pix: [{ endToEndId: 'E12345678202703011200abcdefghijk', valor: '10.00', horario: '2027-03-01T12:00:00.000Z' }] });
    expect(adapter().verifyWebhook(Buffer.from(body), {})).toEqual([]);
  });
});

describe('contrato API Pix do BCB — Pix Automático (rec, solicrec, cobr)', () => {
  let idRec = '';

  it('cria recorrência com location (POST /v2/locrec + POST /v2/rec) e devolve BR Code de autorização', async () => {
    const mandate = await adapter().createMandate({
      mandateId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a70',
      contractRef: 'CT-2027-0001',
      payer: { name: 'Maria da Silva', document: { kind: 'cpf', value: '52998224725' }, email: null, phone: null, address: null },
      frequency: 'mensal',
      startDate: '2027-04-10',
      endDate: null,
      fixedAmountCents: 9990,
      maxAmountCents: null,
    });
    idRec = mandate.providerMandateId;
    expect(idRec).toMatch(/^RR[0-9A-Za-z]{27}$/u);
    expect(isValidBrCode(mandate.authorizationPayload)).toBe(true);
    expect(lastRequest('POST', '/v2/locrec')).toBeDefined();
    expect(lastRequest('POST', '/v2/rec').body).toMatchObject({
      vinculo: { contrato: 'CT-2027-0001', devedor: { cpf: '52998224725', nome: 'Maria da Silva' } },
      calendario: { dataInicial: '2027-04-10', periodicidade: 'MENSAL' },
      valor: { valorRec: '99.90' },
      politicaRetentativa: 'NAO_PERMITE',
      loc: expect.any(Number),
    });
  });

  it('pede confirmação ao PSP do pagador (POST /v2/solicrec) e a autorização chega como mandate.authorized', async () => {
    const pix = adapter();
    await pix.configureWebhooks(receiverUrl);
    const request = await pix.requestMandateConfirmation({
      providerMandateId: idRec,
      destinatario: { conta: '99887766', ispbParticipante: '12345678', agencia: '0001', document: { kind: 'cpf', value: '52998224725' } },
      expiresAt: '2027-03-05T12:00:00.000Z',
    });
    expect(request).toMatchObject({ status: 'CRIADA' });
    expect(request.idSolicRec).toMatch(/^SC[0-9A-Za-z]{27}$/u);
    expect(lastRequest('POST', '/v2/solicrec').body).toEqual({
      idRec,
      calendario: { dataExpiracaoSolicitacao: '2027-03-05T12:00:00.000Z' },
      destinatario: { conta: '99887766', ispbParticipante: '12345678', agencia: '0001', cpf: '52998224725' },
    });

    expect((await simulator.authorizeMandate(idRec)).delivered).toBe(200);
    const delivery = deliveries.find((item) => item.path.endsWith('/rec') && item.body.includes(idRec));
    expect(pix.verifyWebhook(Buffer.from(delivery!.body), {})).toEqual([
      { eventId: `rec:${idRec}:APROVADA`, type: 'mandate.authorized', providerMandateId: idRec, occurredAt: expect.any(String) },
    ]);
  });

  it('agenda cobrança da recorrência (PUT /v2/cobr/{txid}) dentro da janela', async () => {
    const charge = await adapter().scheduleMandateCharge({ chargeId: CHARGE_REC_ID, providerMandateId: idRec, dueDate: '2027-03-06', amountCents: 9990 });
    const txid = buildTxid(CHARGE_REC_ID);
    expect(charge).toMatchObject({ providerChargeId: txid, txid, status: 'ativa' });
    expect(lastRequest('PUT', `/v2/cobr/${txid}`).body).toEqual({
      idRec,
      calendario: { dataDeVencimento: '2027-03-06' },
      valor: { original: '99.90' },
      ajusteDiaUtil: true,
      recebedor: { conta: '123456', tipoConta: 'CORRENTE', agencia: '0001' },
    });
    expect((await adapter().getCharge(txid)).status).toBe('ativa');

    const paid = await simulator.pay(txid);
    const delivery = deliveries.find((item) => item.path.endsWith('/cobr') && item.body.includes(txid));
    expect(adapter().verifyWebhook(Buffer.from(delivery!.body), {})).toEqual([
      { eventId: paid.endToEndId, type: 'charge.paid', providerChargeId: txid, paidCents: 9990, paidAt: expect.any(String), endToEndId: paid.endToEndId },
    ]);
  });

  it('a 11 dias e a 1 dia do vencimento → PIX_AUTOMATICO_WINDOW sem chamada HTTP', async () => {
    const before = simulator.requests.length;
    for (const dueDate of ['2027-03-12', '2027-03-02']) {
      const error = await errorOf(adapter().scheduleMandateCharge({ chargeId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a71', providerMandateId: idRec, dueDate, amountCents: 9990 }));
      expect(error.code).toBe('PIX_AUTOMATICO_WINDOW');
    }
    expect(simulator.requests.length).toBe(before);
  });

  it('cancela a recorrência (PATCH /v2/rec/{idRec} status CANCELADA); recusa vira mandate.rejected', async () => {
    await adapter().cancelMandate(idRec);
    expect(lastRequest('PATCH', `/v2/rec/${idRec}`).body).toEqual({ status: 'CANCELADA' });

    // A API Pix 2.10.0 só tem valor.valorRec (fixo) ou valor.valorMinimoRecebedor (PISO); não há teto do
    // recebedor (o limite máximo é do pagador, no app do banco). Valor máximo é recusado, nunca mandado trocado.
    const base = {
      mandateId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a72', contractRef: 'CT-2027-0002',
      payer: { name: 'Empresa Cliente', document: { kind: 'cnpj' as const, value: '11222333000181' }, email: null, phone: null, address: null },
      frequency: 'trimestral' as const, startDate: '2027-04-10', endDate: '2028-04-10', fixedAmountCents: null,
    };
    const before = simulator.requests.length;
    const refused = await errorOf(adapter().createMandate({ ...base, maxAmountCents: 50000 }));
    expect(refused.code).toBe('PAYMENT_PROVIDER_REJECTED');
    expect(simulator.requests.length).toBe(before);

    const other = await adapter().createMandate({ ...base, maxAmountCents: null });
    const recBody = lastRequest('POST', '/v2/rec').body as Record<string, unknown>;
    expect(recBody).toMatchObject({ calendario: { dataInicial: '2027-04-10', dataFinal: '2028-04-10', periodicidade: 'TRIMESTRAL' } });
    expect(recBody.valor).toBeUndefined();
    await simulator.rejectMandate(other.providerMandateId);
    const delivery = deliveries.find((item) => item.path.endsWith('/rec') && item.body.includes(other.providerMandateId));
    expect(adapter().verifyWebhook(Buffer.from(delivery!.body), {})[0]).toMatchObject({ type: 'mandate.rejected', providerMandateId: other.providerMandateId });
  });
});

describe('contrato API Pix do BCB — erros mapeados e saúde', () => {
  it('txid com sufixo "falha" → 503 do PSP vira PAYMENT_PROVIDER_UNAVAILABLE', async () => {
    const error = await errorOf(adapter().getCharge('abcdefghijklmnopqrstuvwxyzfalha'));
    expect(error.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    expect(error.statusCode).toBe(503);
  });

  it('txid com sufixo "lento" (12 s) passa do prazo → PAYMENT_PROVIDER_TIMEOUT 504', async () => {
    const error = await errorOf(adapter({ timeoutMs: 300 }).getCharge('abcdefghijklmnopqrstuvwxyzlento'));
    expect(error.code).toBe('PAYMENT_PROVIDER_TIMEOUT');
    expect(error.statusCode).toBe(504);
  });

  it('credencial errada → PAYMENT_PROVIDER_AUTH; txid desconhecido → PAYMENT_PROVIDER_REJECTED 404', async () => {
    expect((await errorOf(adapter({ clientSecret: 'errada' }).getCharge(buildTxid(CHARGE_ID)))).code).toBe('PAYMENT_PROVIDER_AUTH');
    const missing = await errorOf(adapter().getCharge('naoexisteabcdefghijklmnopqrstu'));
    expect(missing.code).toBe('PAYMENT_PROVIDER_REJECTED');
    expect(missing.statusCode).toBe(404);
  });

  it('procura pela nossa referência, sem criar: acha, diz que não existe, e a dúvida nunca vira "não existe"', async () => {
    const created = await adapter().createCharge(chargeInput({ chargeId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a91' }));
    const before = simulator.chargeCount();
    expect(await adapter().findCharge('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a91')).toMatchObject({ providerChargeId: created.providerChargeId, status: 'ativa', amountCents: expect.any(Number) });
    expect(await adapter().findCharge('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a92')).toBeNull();
    expect((await errorOf(adapter({ clientSecret: 'errada' }).findCharge(CHARGE_ID))).code).toBe('PAYMENT_PROVIDER_AUTH');
    simulator.failNext(500);
    expect((await errorOf(adapter().findCharge(CHARGE_ID))).code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    expect(simulator.chargeCount()).toBe(before);
  });

  it('PSP fora do ar e resposta fora do contrato', async () => {
    simulator.failNext(500);
    expect((await errorOf(adapter().getCharge(buildTxid(CHARGE_ID)))).code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    simulator.corruptNext();
    expect((await errorOf(adapter().getCharge(buildTxid(CHARGE_ID)))).code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
  });

  it('healthCheck só pede token (sem dado de cliente e sem custo): ok com latência; credencial errada → falha', async () => {
    const before = simulator.requests.filter((item) => item.path.startsWith('/v2/')).length;
    const ok = await adapter().healthCheck();
    expect(ok.status).toBe('ok');
    expect(ok.latencyMs).toEqual(expect.any(Number));
    expect((await adapter({ clientSecret: 'errada' }).healthCheck()).status).toBe('falha');
    expect(simulator.requests.filter((item) => item.path.startsWith('/v2/')).length).toBe(before);
  });
});

const sandbox = {
  url: process.env.PIX_SANDBOX_URL,
  clientId: process.env.PIX_SANDBOX_CLIENT_ID,
  clientSecret: process.env.PIX_SANDBOX_CLIENT_SECRET,
  pfxPath: process.env.PIX_SANDBOX_PFX_PATH,
  pixKey: process.env.PIX_SANDBOX_PIX_KEY,
};

describe.skipIf(!sandbox.url || !sandbox.clientId || !sandbox.clientSecret || !sandbox.pfxPath || !sandbox.pixKey)(
  'sandbox real do PSP (só com PIX_SANDBOX_URL e credencial de sandbox; senão "aguardando credencial")',
  () => {
    it('obtém token por mTLS no sandbox', async () => {
      const real = new PixBcbAdapter({
        network: 'psp',
        baseUrl: sandbox.url!,
        clientId: sandbox.clientId!,
        clientSecret: sandbox.clientSecret!,
        certificatePfx: readFileSync(sandbox.pfxPath!),
        certificatePassphrase: process.env.PIX_SANDBOX_PFX_PASSPHRASE ?? null,
        pixKey: sandbox.pixKey!,
        merchantName: 'DZ23 SANDBOX',
        merchantCity: 'SAO PAULO',
      });
      expect((await real.healthCheck()).status).toBe('ok');
    });
  },
);
