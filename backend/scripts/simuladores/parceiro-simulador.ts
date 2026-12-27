/**
 * F3-E3: simulador LOCAL do parceiro regulado (K1 → Asaas, API v3), no MESMO contrato HTTP da referência
 * pública https://docs.asaas.com (páginas lidas em 2026-12-02; cópia em evidencias/F03/E3/doc-asaas):
 *
 *   Cabeçalhos: access_token (chave de API) e User-Agent obrigatórios; erros { errors: [{ code, description }] }.
 *   GET|POST /v3/customers            GET|POST /v3/payments           GET|DELETE /v3/payments/:id
 *   GET /v3/payments/:id/identificationField                          GET /v3/payments/:id/pixQrCode
 *   GET|POST /v3/bill                 POST /v3/bill/:id/cancel
 *   GET|POST /v3/transfers            DELETE /v3/transfers/:id/cancel  GET /v3/finance/balance
 *   GET /v3/bill/:id                  GET /v3/transfers/:id            (F3-FIX3: reconsulta do lote)
 *   Webhook: POST no `webhookUrl` com { id: "evt_…", event, dateCreated, payment|bill|transfer } e o
 *   cabeçalho `asaas-access-token` (token fixo, como o Asaas — não é HMAC).
 *
 * O simulador NÃO faz idempotência (o Asaas também não): repetir POST cria outro registro — quem evita
 * duplicidade é o adaptador (externalReference + consulta antes de criar).
 *
 * Rotas só do simulador (nunca existem no Asaas):
 *   POST /__sim/boletos/:id/pagar            marca a cobrança RECEIVED e dispara PAYMENT_RECEIVED
 *                                            corpo opcional { tarifaCentavos } (F3-TARIFA): netValue = valor − tarifa
 *   POST /__sim/pagamentos/:id/executar      pague-contas PAID / transferência DONE (BILL_PAID / TRANSFER_DONE)
 *   POST /__sim/pagamentos/:id/falhar        FAILED (BILL_FAILED / TRANSFER_FAILED)
 *   POST /__sim/dda { cnpj, quantidade?, desde?, comLinhaInvalida? }  boletos sintéticos contra o CNPJ
 *   GET  /__sim/dda/boletos?since=AAAA-MM-DD DDA no formato da PORTA (o Asaas não tem DDA na API — K1 F10)
 * Descrição terminando em "falha" → 503; em "lento" → atraso (padrão 12 s, acima do prazo de 10 s).
 *
 * Dados SINTÉTICOS (linhas digitáveis e BR Codes gerados aqui, com DV e CRC válidos). Escuta só em
 * 127.0.0.1. Nunca usado em produção (o env recusa PAYMENT_BOLETO_PROVIDER=simulador).
 *
 * Uso: npm --prefix backend run simulador:parceiro  (porta PARTNER_SIMULATOR_PORT ou --port, padrão 4640),
 * depois PAYMENT_BOLETO_PROVIDER=simulador PARTNER_SIMULATOR_URL=http://127.0.0.1:4640 no backend.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel, normalizeLinhaDigitavel } from '../../shared/src/boleto.js';
import { businessToday } from '../../shared/src/finance.js';
import { crc16Ccitt, detectPixKey } from '../../shared/src/pix.js';
import {
  PARTNER_SIMULATOR_DDA_PATH,
  PARTNER_SIMULATOR_DEFAULT_API_KEY,
  PARTNER_SIMULATOR_DEFAULT_WEBHOOK_TOKEN,
} from '../../api/src/payments/partner/index.js';

export { PARTNER_SIMULATOR_DEFAULT_API_KEY, PARTNER_SIMULATOR_DEFAULT_WEBHOOK_TOKEN };

const MAX_DELAY_MS = 30_000;
const MAX_BODY_BYTES = 256 * 1024;
const DAY_MS = 86_400_000;
const OLD_CYCLE_BASE = Date.UTC(1997, 9, 7);
const NEW_CYCLE_BASE = Date.UTC(2025, 1, 22);
const PIX_KEY_TYPE = { cpf: 'CPF', cnpj: 'CNPJ', email: 'EMAIL', telefone: 'PHONE', aleatoria: 'EVP' } as const;

type Json = Record<string, unknown>;

export type PartnerSimulatorRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
};

export type WebhookDelivery = { headers: Record<string, string>; body: string };

export interface PartnerSimulator {
  url: string;
  readonly requests: readonly PartnerSimulatorRequest[];
  readonly deliveries: readonly WebhookDelivery[];
  /** Próxima resposta da API /v3 (só ela) com este estado e corpo. */
  respondNext(status: number, body: unknown): void;
  /** Próxima linha digitável devolvida sai com o último dígito trocado. */
  corruptNextIdentificationField(): void;
  /** Próximo pague-contas criado sai com este acréscimo (juros/multa do banco emissor). */
  addBillSurchargeCents(cents: number): void;
  /**
   * Próximo GET /v3/payments/:id/pixQrCode sem QR: `erro` → 400 (conta sem chave Pix no parceiro); `vazio` → 200
   * com `payload` vazio. O boleto continua válido.
   */
  failNextPixQrCode(mode: 'erro' | 'vazio'): void;
  /** Próximo cancelamento (pague-contas ou transferência) cai por rede: a conexão fecha sem resposta e nada muda. */
  dropNextCancel(): void;
  /** Lote 21 (DeepSeek): próximo cancelamento responde 200 com o registro como estava (sem cancelar de fato). */
  ignoreNextCancel(): void;
  /** Estado atual do pague-contas com este externalReference (cópia), ou null. */
  billByReference(externalReference: string): Json | null;
  /** Estado atual da transferência com este externalReference (cópia), ou null. */
  transferByReference(externalReference: string): Json | null;
  /** Linha digitável de cobrança válida (sintética) com valor e vencimento embutidos. */
  sampleLinhaDigitavel(input: { amountCents: number; dueDate: string }): string;
  /** F3-TARIFA: `feeCents` = tarifa do provedor; o `netValue` da cobrança paga vira valor − tarifa (sem ela, líquido = bruto). */
  payBoleto(paymentId: string, options?: { feeCents?: number }): Promise<WebhookDelivery>;
  executePayment(id: string): Promise<WebhookDelivery>;
  failPayment(id: string): Promise<WebhookDelivery>;
  createDdaBoletos(input: { cnpj: string; quantity?: number; since?: string; withInvalidLine?: boolean }): Json[];
  close(): Promise<void>;
}

// ------------------------------------------------------------------ formatos sintéticos

function mod10(digits: string): number {
  let sum = 0;
  let weight = 2;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const product = Number(digits[index]) * weight;
    sum += product > 9 ? Math.floor(product / 10) + (product % 10) : product;
    weight = weight === 2 ? 1 : 2;
  }
  return (10 - (sum % 10)) % 10;
}

function mod11Barcode(digits: string): number {
  let sum = 0;
  let weight = 2;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    sum += Number(digits[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const dv = 11 - (sum % 11);
  return dv === 0 || dv === 10 || dv === 11 ? 1 : dv;
}

function dueFactor(dueDate: string): string {
  const time = Date.parse(`${dueDate}T00:00:00Z`);
  const factor = time >= NEW_CYCLE_BASE ? 1000 + Math.round((time - NEW_CYCLE_BASE) / DAY_MS) : Math.round((time - OLD_CYCLE_BASE) / DAY_MS);
  if (!Number.isInteger(factor) || factor < 1000 || factor > 9999) throw new Error('vencimento fora do fator do boleto');
  return String(factor);
}

/** Boleto de cobrança sintético: código de barras (44) e linha digitável (47). */
export function buildBoleto(input: { amountCents: number; dueDate: string; seed: string }): { barcode: string; linha: string } {
  const bank = '461';
  const currency = '9';
  const factor = dueFactor(input.dueDate);
  const value = String(input.amountCents).padStart(10, '0');
  if (value.length !== 10) throw new Error('valor fora do boleto');
  const free = input.seed.replace(/\D/gu, '').padStart(25, '0').slice(-25);
  const withoutDv = `${bank}${currency}${factor}${value}${free}`;
  const dv = mod11Barcode(withoutDv);
  const barcode = `${bank}${currency}${dv}${factor}${value}${free}`;
  const c1 = `${bank}${currency}${free.slice(0, 5)}`;
  const c2 = free.slice(5, 15);
  const c3 = free.slice(15, 25);
  const linha = `${c1}${mod10(c1)}${c2}${mod10(c2)}${c3}${mod10(c3)}${dv}${factor}${value}`;
  return { barcode, linha };
}

function tlv(id: string, value: string): string {
  return `${id}${String(value.length).padStart(2, '0')}${value}`;
}

/** BR Code (copia e cola) dinâmico sintético com CRC correto. */
export function buildBrCode(input: { amountCents: number; location: string }): string {
  const amount = `${Math.trunc(input.amountCents / 100)}.${String(input.amountCents % 100).padStart(2, '0')}`;
  const body = '000201' + '010212'
    + tlv('26', tlv('00', 'br.gov.bcb.pix') + tlv('25', input.location))
    + '52040000' + '5303986' + tlv('54', amount) + '5802BR'
    + tlv('59', 'DZ23 SIMULADOR') + tlv('60', 'SAO PAULO') + tlv('62', tlv('05', '***')) + '6304';
  return `${body}${crc16Ccitt(body)}`;
}

function cnpjCheckDigits(base12: string): string {
  const calc = (digits: string, weights: number[]) => {
    const sum = weights.reduce((total, weight, index) => total + Number(digits[index]) * weight, 0);
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const d1 = calc(base12, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calc(`${base12}${d1}`, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return `${base12}${d1}${d2}`;
}

function saoPauloTimestamp(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour') === '24' ? '00' : get('hour')}:${get('minute')}:${get('second')}`;
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

const toDecimal = (cents: number) => Number(`${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`);
const toCents = (value: number) => Math.round(value * 100);
const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

// ------------------------------------------------------------------ servidor

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

const errors = (code: string, description: string) => ({ errors: [{ code, description }] });

function list(items: Json[], query: URLSearchParams): Json {
  const offset = Math.max(Number(query.get('offset') ?? '0') || 0, 0);
  const limit = Math.min(Math.max(Number(query.get('limit') ?? '10') || 10, 1), 100);
  const page = items.slice(offset, offset + limit);
  return { object: 'list', hasMore: offset + limit < items.length, totalCount: items.length, limit, offset, data: page };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new Error('corpo grande demais');
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

export async function startPartnerSimulator(options: {
  port?: number;
  host?: string;
  apiKey?: string;
  webhookToken?: string;
  /** Para onde mandar os avisos (rota de webhook do DZ23); sem URL, só guarda em `deliveries`. */
  webhookUrl?: string;
  /** Atraso do sufixo "lento" (padrão 12 s, acima do prazo de 10 s do adaptador). */
  slowDelayMs?: number;
  /** Dia de negócio (AAAA-MM-DD, Brasília) das datas que o simulador grava (pagamento, criação). Padrão: hoje. Testes com relógio fixo passam o deles. */
  today?: () => string;
} = {}): Promise<PartnerSimulator> {
  const businessDay = options.today ?? (() => businessToday());
  const host = options.host ?? '127.0.0.1';
  const apiKey = options.apiKey ?? PARTNER_SIMULATOR_DEFAULT_API_KEY;
  const webhookToken = options.webhookToken ?? PARTNER_SIMULATOR_DEFAULT_WEBHOOK_TOKEN;
  const slowDelayMs = Math.min(Math.max(options.slowDelayMs ?? 12_000, 0), MAX_DELAY_MS);
  const requests: PartnerSimulatorRequest[] = [];
  const deliveries: WebhookDelivery[] = [];
  const customers: Json[] = [];
  const payments = new Map<string, Json>();
  const bills: Json[] = [];
  const transfers: Json[] = [];
  const dda: Array<Json & { firstSeen: string }> = [];
  let sequence = 0;
  // Como no parceiro real, o id da cobrança não se repete entre execuções: o banco guarda (provedor, id) como único.
  const run = String(randomInt(1_000_000)).padStart(6, '0');
  let nextForced: { status: number; body: unknown } | null = null;
  let corruptNextField = false;
  let qrFailure: 'erro' | 'vazio' | null = null;
  let billSurchargeCents = 0;
  let dropCancel = false;
  let ignoreCancel = false;

  const next = () => {
    sequence += 1;
    return sequence;
  };

  const deliver = async (event: string, resourceName: 'payment' | 'bill' | 'transfer', resource: Json): Promise<WebhookDelivery> => {
    const body = JSON.stringify({ id: `evt_${randomBytes(16).toString('hex')}&${next()}`, event, dateCreated: saoPauloTimestamp(), [resourceName]: resource });
    const headers = { 'content-type': 'application/json', 'asaas-access-token': webhookToken };
    const delivery = { headers, body };
    deliveries.push(delivery);
    if (options.webhookUrl) {
      await fetch(options.webhookUrl, { method: 'POST', headers, body }).catch(() => undefined);
    }
    return delivery;
  };

  const payBoleto = (id: string, options: { feeCents?: number } = {}) => {
    const payment = payments.get(id);
    if (!payment || payment.deleted === true) throw new Error('cobrança não encontrada no simulador');
    const today = businessDay();
    const valueCents = toCents(payment.value as number);
    const feeCents = options.feeCents ?? 0;
    if (!Number.isSafeInteger(feeCents) || feeCents < 0 || feeCents > valueCents) throw new Error('tarifa inválida no simulador');
    Object.assign(payment, { status: 'RECEIVED', paymentDate: today, clientPaymentDate: today, netValue: toDecimal(valueCents - feeCents) });
    return deliver('PAYMENT_RECEIVED', 'payment', payment);
  };

  const settlePayment = (id: string, outcome: 'executar' | 'falhar') => {
    const bill = bills.find((item) => item.id === id);
    if (bill) {
      if (outcome === 'executar') {
        Object.assign(bill, { status: 'PAID', paymentDate: businessDay(), canBeCancelled: false });
        return deliver('BILL_PAID', 'bill', bill);
      }
      Object.assign(bill, { status: 'FAILED', failReasons: ['Saldo insuficiente (simulador)'], canBeCancelled: false });
      return deliver('BILL_FAILED', 'bill', bill);
    }
    const transfer = transfers.find((item) => item.id === id);
    if (!transfer) throw new Error('pagamento não encontrado no simulador');
    if (outcome === 'executar') {
      Object.assign(transfer, { status: 'DONE', effectiveDate: businessDay(), endToEndIdentifier: `E${randomBytes(15).toString('hex').toUpperCase()}`.slice(0, 32) });
      return deliver('TRANSFER_DONE', 'transfer', transfer);
    }
    Object.assign(transfer, { status: 'FAILED', failReason: 'Saldo insuficiente (simulador)' });
    return deliver('TRANSFER_FAILED', 'transfer', transfer);
  };

  const sampleLinhaDigitavel = (input: { amountCents: number; dueDate: string }) =>
    buildBoleto({ ...input, seed: `${Date.now()}${next()}` }).linha;

  const createDdaBoletos = (input: { cnpj: string; quantity?: number; since?: string; withInvalidLine?: boolean }) => {
    const firstSeen = input.since ?? businessDay();
    const created: Json[] = [];
    const quantity = Math.min(Math.max(input.quantity ?? 3, 1), 50);
    for (let index = 0; index < quantity; index += 1) {
      const n = next();
      const amountCents = 10_000 + n * 137;
      const dueDate = addDays(firstSeen, 10 + index);
      let linha = buildBoleto({ amountCents, dueDate, seed: `${n}${input.cnpj}` }).linha;
      if (input.withInvalidLine && index === quantity - 1) linha = `${linha.slice(0, 46)}${(Number(linha[46]) + 1) % 10}`;
      const boleto = {
        providerBoletoId: `dda_${n}`,
        beneficiaryName: `Fornecedor Sintético ${n}`,
        beneficiaryDocument: cnpjCheckDigits(`${String(55_000_000 + n).padStart(8, '0')}0001`),
        amountCents,
        dueDate,
        linhaDigitavel: linha,
        payerDocument: input.cnpj,
        firstSeen,
      };
      dda.push(boleto);
      created.push(boleto);
    }
    return created;
  };

  const handleSim = async (method: string, url: URL, body: unknown, response: ServerResponse): Promise<void> => {
    const parts = url.pathname.split('/').filter(Boolean); // ['__sim', ...]
    try {
      if (method === 'POST' && parts[1] === 'boletos' && parts[3] === 'pagar' && parts[2]) {
        const fee = (body as Json | null)?.tarifaCentavos;
        return send(response, 200, { webhook: await payBoleto(parts[2], typeof fee === 'number' ? { feeCents: fee } : {}) });
      }
      if (method === 'POST' && parts[1] === 'pagamentos' && parts[2] && (parts[3] === 'executar' || parts[3] === 'falhar')) {
        return send(response, 200, { webhook: await settlePayment(parts[2], parts[3]) });
      }
      if (method === 'POST' && url.pathname === '/__sim/dda') {
        const input = (body ?? {}) as Json;
        if (typeof input.cnpj !== 'string') return send(response, 400, errors('invalid_cnpj', 'Informe o cnpj.'));
        return send(response, 200, { data: createDdaBoletos({
          cnpj: input.cnpj,
          ...(typeof input.quantidade === 'number' ? { quantity: input.quantidade } : {}),
          ...(isDate(input.desde) ? { since: input.desde } : {}),
          withInvalidLine: input.comLinhaInvalida === true,
        }) });
      }
    } catch (caught) {
      return send(response, 404, errors('not_found', caught instanceof Error ? caught.message : 'não encontrado'));
    }
    return send(response, 404, errors('not_found', 'Rota do simulador não encontrada.'));
  };

  const handleApi = (method: string, url: URL, body: unknown, response: ServerResponse): void => {
    const path = url.pathname;
    const query = url.searchParams;
    const input = (typeof body === 'object' && body !== null ? body : {}) as Json;

    // ---------------- clientes
    if (path === '/v3/customers' && method === 'GET') {
      const document = query.get('cpfCnpj');
      return send(response, 200, list(customers.filter((item) => !document || item.cpfCnpj === document), query));
    }
    if (path === '/v3/customers' && method === 'POST') {
      if (typeof input.name !== 'string' || typeof input.cpfCnpj !== 'string' || !/^\d{11}$|^\d{14}$/u.test(input.cpfCnpj)) {
        return send(response, 400, errors('invalid_object', 'Informe nome e CPF/CNPJ válidos.'));
      }
      const customer = { object: 'customer', id: `cus_${String(next()).padStart(12, '0')}`, dateCreated: businessDay(), deleted: false, ...input };
      customers.push(customer);
      return send(response, 200, customer);
    }

    // ---------------- cobranças
    if (path === '/v3/payments' && method === 'GET') {
      const reference = query.get('externalReference');
      const items = [...payments.values()].filter((item) => item.deleted !== true && (!reference || item.externalReference === reference));
      return send(response, 200, list(items, query));
    }
    if (path === '/v3/payments' && method === 'POST') {
      if (!customers.some((item) => item.id === input.customer)) return send(response, 400, errors('invalid_customer', 'Cliente inexistente.'));
      if (input.billingType !== 'BOLETO' && input.billingType !== 'PIX' && input.billingType !== 'UNDEFINED' && input.billingType !== 'CREDIT_CARD') {
        return send(response, 400, errors('invalid_billingType', 'Forma de pagamento inválida.'));
      }
      if (typeof input.value !== 'number' || !(input.value > 0)) return send(response, 400, errors('invalid_value', 'O valor da cobrança é inválido.'));
      if (!isDate(input.dueDate)) return send(response, 400, errors('invalid_dueDate', 'Data de vencimento inválida.'));
      const id = `pay_${run}${String(next()).padStart(6, '0')}`;
      const amountCents = toCents(input.value);
      const boleto = buildBoleto({ amountCents, dueDate: input.dueDate, seed: id });
      const payment: Json = {
        object: 'payment', id, dateCreated: businessDay(), customer: input.customer, value: input.value, netValue: input.value,
        billingType: input.billingType, status: 'PENDING', dueDate: input.dueDate, originalDueDate: input.dueDate,
        paymentDate: null, clientPaymentDate: null, description: input.description ?? null, externalReference: input.externalReference ?? null,
        deleted: false, invoiceUrl: `http://simulador.local/i/${id}`, bankSlipUrl: input.billingType === 'BOLETO' ? `http://simulador.local/b/${id}` : null,
        nossoNumero: id.slice(4), fine: input.fine ?? { value: 0 }, interest: input.interest ?? { value: 0 }, discount: input.discount ?? { value: 0, dueDateLimitDays: 0, type: 'FIXED' },
        __barcode: boleto.barcode, __linha: boleto.linha,
      };
      payments.set(id, payment);
      return send(response, 200, publicPayment(payment));
    }
    const paymentMatch = /^\/v3\/payments\/([^/]+)(?:\/(identificationField|pixQrCode))?$/u.exec(path);
    if (paymentMatch) {
      const payment = payments.get(paymentMatch[1]!);
      if (!payment) return send(response, 404, errors('not_found', 'Cobrança não encontrada.'));
      if (!paymentMatch[2] && method === 'GET') return send(response, 200, publicPayment(payment));
      if (!paymentMatch[2] && method === 'DELETE') {
        payment.deleted = true;
        return send(response, 200, { deleted: true, id: payment.id });
      }
      if (paymentMatch[2] === 'identificationField' && method === 'GET') {
        if (payment.billingType !== 'BOLETO') return send(response, 400, errors('invalid_action', 'A cobrança não é boleto.'));
        let linha = payment.__linha as string;
        if (corruptNextField) {
          corruptNextField = false;
          linha = `${linha.slice(0, 46)}${(Number(linha[46]) + 1) % 10}`;
        }
        return send(response, 200, { identificationField: linha, nossoNumero: payment.nossoNumero, barCode: payment.__barcode });
      }
      if (paymentMatch[2] === 'pixQrCode' && method === 'GET') {
        if (qrFailure) {
          const mode = qrFailure;
          qrFailure = null;
          if (mode === 'erro') return send(response, 400, errors('invalid_action', 'Não há chave Pix cadastrada para gerar o QR Code (simulador).'));
          return send(response, 200, { encodedImage: '', payload: '', expirationDate: null });
        }
        return send(response, 200, {
          encodedImage: '',
          payload: buildBrCode({ amountCents: toCents(payment.value as number), location: `pix.simulador.local/qr/v2/${payment.id as string}` }),
          expirationDate: `${addDays(payment.dueDate as string, 30)} 23:59:59`,
          description: payment.description,
        });
      }
    }

    // ---------------- pague contas
    if (path === '/v3/bill' && method === 'GET') return send(response, 200, list([...bills].reverse(), query));
    // F3-FIX3: "Recuperar um único pagamento de conta" (GET /v3/bill/{id}) — a reconsulta dos itens de lote agendados.
    const billById = /^\/v3\/bill\/([^/]+)$/u.exec(path);
    if (billById && method === 'GET') {
      const bill = bills.find((item) => item.id === billById[1]);
      return bill ? send(response, 200, bill) : send(response, 404, errors('not_found', 'Pagamento de conta não encontrado.'));
    }
    if (path === '/v3/bill' && method === 'POST') {
      const linha = normalizeLinhaDigitavel(typeof input.identificationField === 'string' ? input.identificationField : '');
      if (!isValidLinhaDigitavel(linha)) return send(response, 400, errors('invalid_identificationField', 'Linha digitável inválida.'));
      const embedded = boletoAmountCents(linha);
      const baseCents = embedded ?? (typeof input.value === 'number' ? toCents(input.value) : 0);
      if (baseCents <= 0) return send(response, 400, errors('invalid_value', 'Informe o valor da conta.'));
      const valueCents = baseCents + billSurchargeCents;
      const interest = billSurchargeCents;
      billSurchargeCents = 0;
      const bill: Json = {
        object: 'bill', id: randomUUID(), status: 'PENDING', value: toDecimal(valueCents), discount: 0, interest: toDecimal(interest), fine: 0,
        identificationField: linha, dueDate: boletoDueDate(linha, typeof input.scheduleDate === 'string' ? input.scheduleDate : undefined),
        scheduleDate: input.scheduleDate ?? businessDay(), paymentDate: null, fee: 0, description: input.description ?? null,
        companyName: 'Emissor Sintético', transactionReceiptUrl: null, canBeCancelled: true, externalReference: input.externalReference ?? null, failReasons: null,
      };
      bills.push(bill);
      return send(response, 200, bill);
    }
    const billCancel = /^\/v3\/bill\/([^/]+)\/cancel$/u.exec(path);
    const transferCancel = /^\/v3\/transfers\/([^/]+)\/cancel$/u.exec(path);
    if (dropCancel && ((billCancel && method === 'POST') || (transferCancel && method === 'DELETE'))) {
      // Falha de rede depois do pedido: o cliente não recebe resposta e o registro continua como estava.
      dropCancel = false;
      response.socket?.destroy();
      return undefined;
    }
    if (ignoreCancel && ((billCancel && method === 'POST') || (transferCancel && method === 'DELETE'))) {
      ignoreCancel = false;
      const found = billCancel ? bills.find((item) => item.id === billCancel[1]) : transfers.find((item) => item.id === transferCancel![1]);
      return found ? send(response, 200, found) : send(response, 404, errors('not_found', 'Pagamento não encontrado.'));
    }
    if (billCancel && method === 'POST') {
      const bill = bills.find((item) => item.id === billCancel[1]);
      if (!bill) return send(response, 404, errors('not_found', 'Pagamento de conta não encontrado.'));
      if (bill.canBeCancelled !== true) return send(response, 400, errors('invalid_action', 'Este pagamento não pode mais ser cancelado.'));
      Object.assign(bill, { status: 'CANCELLED', canBeCancelled: false });
      return send(response, 200, bill);
    }

    // ---------------- transferências (Pix enviado)
    if (path === '/v3/transfers' && method === 'GET') return send(response, 200, list([...transfers].reverse(), query));
    // F3-FIX3: "Recuperar uma única transferência" (GET /v3/transfers/{id}).
    const transferById = /^\/v3\/transfers\/([^/]+)$/u.exec(path);
    if (transferById && method === 'GET') {
      const transfer = transfers.find((item) => item.id === transferById[1]);
      return transfer ? send(response, 200, transfer) : send(response, 404, errors('not_found', 'Transferência não encontrada.'));
    }
    if (path === '/v3/transfers' && method === 'POST') {
      if (typeof input.value !== 'number' || !(input.value > 0)) return send(response, 400, errors('invalid_value', 'Valor inválido.'));
      const key = typeof input.pixAddressKey === 'string' ? detectPixKey(input.pixAddressKey) : null;
      if (!key || PIX_KEY_TYPE[key.kind] !== input.pixAddressKeyType) return send(response, 400, errors('invalid_pixAddressKey', 'Chave Pix inválida.'));
      const transfer: Json = {
        object: 'transfer', id: randomUUID(), type: 'PIX', dateCreated: businessDay(), value: input.value, netValue: input.value,
        status: 'PENDING', transferFee: 0, effectiveDate: null, scheduleDate: input.scheduleDate ?? businessDay(), endToEndIdentifier: null,
        authorized: true, failReason: null, externalReference: input.externalReference ?? null, transactionReceiptUrl: null,
        operationType: 'PIX', description: input.description ?? null, recurring: null, bankAccount: { pixAddressKey: input.pixAddressKey },
      };
      transfers.push(transfer);
      return send(response, 200, transfer);
    }
    if (transferCancel && method === 'DELETE') {
      const transfer = transfers.find((item) => item.id === transferCancel[1]);
      if (!transfer) return send(response, 404, errors('not_found', 'Transferência não encontrada.'));
      // F3-FIX16: como no parceiro, só transferência ainda pendente é cancelada (já feita, falhou ou cancelada → recusa).
      if (transfer.status !== 'PENDING') return send(response, 400, errors('invalid_action', 'Esta transferência não pode mais ser cancelada.'));
      Object.assign(transfer, { status: 'CANCELLED' });
      return send(response, 200, transfer);
    }

    if (path === '/v3/finance/balance' && method === 'GET') return send(response, 200, { balance: 1234.56 });
    return send(response, 404, errors('not_found', 'Recurso não encontrado.'));
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const method = request.method ?? 'GET';
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[name] = value;
    let body: unknown;
    try {
      body = await readJson(request);
    } catch {
      return send(response, 413, errors('payload_too_large', 'Corpo grande demais.'));
    }
    requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), headers, body });

    if (url.pathname.startsWith('/__sim/') && url.pathname !== PARTNER_SIMULATOR_DDA_PATH) return handleSim(method, url, body, response);

    if (headers.access_token !== apiKey) return send(response, 401, errors('invalid_access_token', 'A chave de API fornecida é inválida'));
    if (url.pathname === PARTNER_SIMULATOR_DDA_PATH && method === 'GET') {
      const since = url.searchParams.get('since') ?? '0000-00-00';
      const items = dda.filter((item) => item.firstSeen >= since).map(({ firstSeen: _firstSeen, payerDocument: _payer, ...item }) => item);
      return send(response, 200, { data: items });
    }
    if (!headers['user-agent']) return send(response, 400, errors('invalid_user_agent', 'Informe o cabeçalho User-Agent.'));

    if (nextForced) {
      const forced = nextForced;
      nextForced = null;
      return send(response, forced.status, forced.body);
    }
    const description = typeof (body as Json | undefined)?.description === 'string' ? ((body as Json).description as string) : '';
    if (/falha$/u.test(description)) return send(response, 503, errors('service_unavailable', 'Serviço indisponível (simulador).'));
    if (/lento$/u.test(description) && slowDelayMs > 0) {
      const timer = setTimeout(() => handleApi(method, url, body, response), slowDelayMs);
      response.on('close', () => clearTimeout(timer));
      return undefined;
    }
    return handleApi(method, url, body, response);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, errors('internal_error', 'Erro do simulador.'));
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;

  return {
    url: `http://${hostForUrl}:${address.port}`,
    requests,
    deliveries,
    respondNext(status, body) {
      nextForced = { status, body };
    },
    corruptNextIdentificationField() {
      corruptNextField = true;
    },
    addBillSurchargeCents(cents) {
      billSurchargeCents = cents;
    },
    failNextPixQrCode(mode) {
      qrFailure = mode;
    },
    dropNextCancel() {
      dropCancel = true;
    },
    ignoreNextCancel() {
      ignoreCancel = true;
    },
    billByReference(externalReference) {
      // O mais recente: uma nova tentativa depois de cancelado cria outro registro com a mesma referência.
      const bill = [...bills].reverse().find((item) => item.externalReference === externalReference);
      return bill ? { ...bill } : null;
    },
    transferByReference(externalReference) {
      const transfer = [...transfers].reverse().find((item) => item.externalReference === externalReference);
      return transfer ? { ...transfer } : null;
    },
    sampleLinhaDigitavel,
    payBoleto,
    executePayment: (id) => settlePayment(id, 'executar'),
    failPayment: (id) => settlePayment(id, 'falhar'),
    createDdaBoletos,
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

/** Cobrança sem os campos internos do simulador. */
function publicPayment(payment: Json): Json {
  const { __barcode: _barcode, __linha: _linha, ...rest } = payment;
  return rest;
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const flag = process.argv.indexOf('--port');
  const port = Number(flag >= 0 ? process.argv[flag + 1] : process.env.PARTNER_SIMULATOR_PORT ?? '4640');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('porta do simulador inválida (use --port 4640)');
  const webhookFlag = process.argv.indexOf('--webhook');
  const webhookUrl = webhookFlag >= 0 ? process.argv[webhookFlag + 1] : process.env.PARTNER_SIMULATOR_WEBHOOK_URL;
  const simulator = await startPartnerSimulator({ port, ...(webhookUrl ? { webhookUrl } : {}) });
  process.stdout.write(`Simulador do parceiro (Asaas v3) em ${simulator.url} — dados SINTÉTICOS; use PAYMENT_BOLETO_PROVIDER=simulador PARTNER_SIMULATOR_URL=${simulator.url}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
