/**
 * F3-E2: simulador LOCAL de um PSP no padrão da API Pix do Banco Central (v2.10.0,
 * https://github.com/bacen/pix-api/blob/2.10.0/openapi.yaml), no MESMO contrato HTTP que o adaptador
 * `pix_bcb` usa com o PSP real:
 *
 *   POST  /oauth/token                       client_credentials com Basic (OAuth falso; mTLS dispensado SÓ aqui)
 *   PUT   /v2/cob/{txid}   GET|PATCH          cobrança imediata (status ATIVA → CONCLUIDA | REMOVIDA_PELO_USUARIO_RECEBEDOR)
 *   PUT   /v2/cobv/{txid}  GET|PATCH          cobrança com vencimento (devedor com CPF/CNPJ obrigatório)
 *   POST  /v2/locrec, POST /v2/rec, GET|PATCH /v2/rec/{idRec}, POST /v2/solicrec   Pix Automático
 *   PUT   /v2/cobr/{txid}  GET|PATCH          cobrança da recorrência (só com recorrência APROVADA)
 *   PUT   /v2/webhook/{chave}, /v2/webhookrec, /v2/webhookcobr   URL dos callbacks
 *   Erros no formato do padrão: { type: "https://pix.bcb.gov.br/api/v2/error/<Nome>", title, status, detail }
 *
 * Extras só do simulador (para teste e demonstração):
 *   POST /__sim/pix/:txid/pagar              marca pago e chama `{webhookUrl}/pix` (ou `/cobr`)
 *   POST /__sim/rec/:idRec/autorizar|recusar chama `{webhookrecUrl}/rec`
 *   txid terminado em `falha` → 503; em `lento` → responde depois de 12 s
 *   `failNext(status)`, `corruptNext()` e `setDelay(ms)` no objeto devolvido.
 * Dados SINTÉTICOS. Escuta só em 127.0.0.1 e só entrega webhook para URL de loopback. Nunca usado em
 * produção (o ambiente recusa PAYMENT_PIX_PROVIDER=simulador).
 *
 * Uso: npm --prefix backend run simulador:pix -- --port 4630, depois
 * PAYMENT_PIX_PROVIDER=simulador PIX_SIMULATOR_URL=http://127.0.0.1:4630 no backend de desenvolvimento.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPixBrCode } from '../../api/src/payments/pix-bcb/pix-bcb.adapter.js';

export type PixSimulatorRequest = { method: string; path: string; authorization: string | undefined; body: unknown };

export interface PixBcbSimulator {
  url: string;
  readonly requests: readonly PixSimulatorRequest[];
  /** Quantas cobranças (cob + cobv + cobr) existem. */
  chargeCount(): number;
  pay(txid: string, options?: { valorCents?: number }): Promise<{ endToEndId: string; delivered: number | null }>;
  /** Marca a cobrança CONCLUIDA SEM o array `pix` (resposta incompleta de PSP), sem webhook. */
  concludeWithoutPix(txid: string): void;
  authorizeMandate(idRec: string): Promise<{ delivered: number | null }>;
  rejectMandate(idRec: string): Promise<{ delivered: number | null }>;
  setDelay(ms: number): void;
  failNext(status: number): void;
  corruptNext(): void;
  close(): Promise<void>;
}

export interface PixBcbSimulatorOptions {
  port?: number;
  host?: string;
  clientId?: string;
  clientSecret?: string;
  /** ISPB do PSP simulado (8 caracteres), usado no endToEndId e no idRec. */
  ispb?: string;
  merchantName?: string;
  merchantCity?: string;
  now?: () => Date;
}

type CobKind = 'cob' | 'cobv' | 'cobr';
type PixPaid = { endToEndId: string; txid: string; valor: string; horario: string };
type StoredCharge = { kind: CobKind; data: Record<string, unknown> };
type StoredRec = Record<string, unknown> & { idRec: string; status: string; atualizacao: Array<{ status: string; data: string }> };

const ERROR_BASE = 'https://pix.bcb.gov.br/api/v2/error/';
const TXID = /^[a-zA-Z0-9]{26,35}$/u;
const VALOR = /^\d{1,10}\.\d{2}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_BODY_BYTES = 64 * 1024;
const SLOW_MS = 12_000;
const MAX_DELAY_MS = 30_000;
const TOKEN_TTL_SECONDS = 3_600;

const NOT_FOUND_NAME: Record<CobKind, string> = { cob: 'CobNaoEncontrado', cobv: 'CobVNaoEncontrada', cobr: 'CobRNaoEncontrada' };
const INVALID_NAME: Record<CobKind, string> = { cob: 'CobOperacaoInvalida', cobv: 'CobVOperacaoInvalida', cobr: 'CobROperacaoInvalida' };

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    response.writeHead(status).end();
    return;
  }
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

function problem(response: ServerResponse, status: number, name: string, title: string, detail: string): void {
  send(response, status, { type: `${ERROR_BASE}${name}`, title, status, detail });
}

function alphanumeric(length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(length);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.replace(/^\[|\]$/gu, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function validDevedor(devedor: unknown, required: boolean): boolean {
  if (devedor === undefined) return !required;
  if (!isObject(devedor) || typeof devedor.nome !== 'string' || devedor.nome.length === 0) return false;
  const hasCpf = typeof devedor.cpf === 'string' && /^\d{11}$/u.test(devedor.cpf);
  const hasCnpj = typeof devedor.cnpj === 'string' && /^[0-9A-Z]{14}$/u.test(devedor.cnpj);
  return hasCpf !== hasCnpj;
}

async function readBody(request: IncomingMessage): Promise<{ text: string; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) return { text: '', tooLarge: true };
    chunks.push(chunk as Buffer);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), tooLarge: false };
}

export async function startPixBcbSimulator(options: PixBcbSimulatorOptions = {}): Promise<PixBcbSimulator> {
  const host = options.host ?? '127.0.0.1';
  const clientId = options.clientId ?? 'sim-client';
  const clientSecret = options.clientSecret ?? 'sim-secret';
  const ispb = options.ispb ?? '99999004';
  const merchantName = options.merchantName ?? 'EMPRESA SIMULADA';
  const merchantCity = options.merchantCity ?? 'SAO PAULO';
  const now = options.now ?? (() => new Date());

  const requests: PixSimulatorRequest[] = [];
  const charges = new Map<string, StoredCharge>();
  const recs = new Map<string, StoredRec>();
  const locrecs = new Map<number, { id: number; location: string; criacao: string; idRec?: string }>();
  const solicrecs = new Map<string, Record<string, unknown>>();
  const tokens = new Set<string>();
  const webhooks: { pix: string | null; rec: string | null; cobr: string | null } = { pix: null, rec: null, cobr: null };
  let locSequence = 7000;
  let delayMs = 0;
  let failStatus: number | null = null;
  let corrupt = false;
  let selfUrl = '';
  const pendingTimers = new Set<NodeJS.Timeout>();

  const location = (kind: string) => `${new URL(selfUrl).host}/qr/v2/${kind}/${randomUUID()}`;
  const timestamp = () => now().toISOString();
  const compactDate = () => timestamp().slice(0, 10).replace(/-/gu, '');
  const endToEndId = () => `E${ispb}${timestamp().replace(/\D/gu, '').slice(0, 12)}${alphanumeric(11)}`;

  async function deliver(base: string | null, suffix: string, body: unknown): Promise<number | null> {
    if (!base || !isLoopbackUrl(base)) return null;
    try {
      const response = await fetch(`${base.replace(/\/+$/u, '')}${suffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
      });
      await response.body?.cancel().catch(() => undefined);
      return response.status;
    } catch {
      return null;
    }
  }

  async function payCharge(txid: string, valorCents?: number): Promise<{ endToEndId: string; delivered: number | null }> {
    const stored = charges.get(txid);
    if (!stored || !['ATIVA', 'CRIADA'].includes(String(stored.data.status))) throw new Error('SIM_CHARGE_NOT_PAYABLE');
    const original = String((stored.data.valor as Record<string, unknown>).original);
    const valor = valorCents === undefined ? original : `${Math.floor(valorCents / 100)}.${String(valorCents % 100).padStart(2, '0')}`;
    const paid: PixPaid = { endToEndId: endToEndId(), txid, valor, horario: timestamp() };
    stored.data.status = 'CONCLUIDA';
    stored.data.pix = [paid];
    if (stored.kind === 'cobr') {
      (stored.data.atualizacao as Array<{ status: string; data: string }>).push({ status: 'CONCLUIDA', data: paid.horario });
      const delivered = await deliver(webhooks.cobr, '/cobr', {
        cobsr: [{ idRec: stored.data.idRec, txid, status: 'CONCLUIDA', atualizacao: stored.data.atualizacao, pix: [paid] }],
      });
      return { endToEndId: paid.endToEndId, delivered };
    }
    const delivered = await deliver(webhooks.pix, '/pix', { pix: [paid] });
    return { endToEndId: paid.endToEndId, delivered };
  }

  async function decideRec(idRec: string, status: 'APROVADA' | 'REJEITADA'): Promise<{ delivered: number | null }> {
    const rec = recs.get(idRec);
    if (!rec || rec.status !== 'CRIADA') throw new Error('SIM_REC_NOT_PENDING');
    rec.status = status;
    rec.atualizacao.push({ status, data: timestamp() });
    const delivered = await deliver(webhooks.rec, '/rec', { recs: [{ idRec, status, atualizacao: rec.atualizacao }] });
    return { delivered };
  }

  function handleCob(kind: CobKind, method: string, txid: string, body: unknown, response: ServerResponse): void {
    const stored = charges.get(txid);
    const mine = stored?.kind === kind ? stored : undefined;
    if (method === 'GET') {
      if (!mine) return problem(response, 404, NOT_FOUND_NAME[kind], 'Cobrança não encontrada.', 'Nenhuma cobrança com o txid informado.');
      return send(response, 200, mine.data);
    }
    if (method === 'PATCH') {
      if (!mine) return problem(response, 404, NOT_FOUND_NAME[kind], 'Cobrança não encontrada.', 'Nenhuma cobrança com o txid informado.');
      const wanted = kind === 'cobr' ? 'CANCELADA' : 'REMOVIDA_PELO_USUARIO_RECEBEDOR';
      if (!isObject(body) || body.status !== wanted || !['ATIVA', 'CRIADA'].includes(String(mine.data.status))) {
        return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'A cobrança não pode ser alterada.');
      }
      mine.data.status = wanted;
      if (kind === 'cobr') (mine.data.atualizacao as Array<{ status: string; data: string }>).push({ status: wanted, data: timestamp() });
      return send(response, 200, mine.data);
    }
    if (method !== 'PUT') return problem(response, 405, 'RequisicaoInvalida', 'Método não suportado.', method);
    if (stored) return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'O txid informado já está em uso.');
    if (!isObject(body) || !isObject(body.valor) || typeof body.valor.original !== 'string' || !VALOR.test(body.valor.original)) {
      return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'valor.original fora do padrão \\d{1,10}\\.\\d{2}.');
    }
    if (kind === 'cobr') {
      const rec = typeof body.idRec === 'string' ? recs.get(body.idRec) : undefined;
      const calendario = isObject(body.calendario) ? body.calendario : {};
      const recebedor = isObject(body.recebedor) ? body.recebedor : {};
      if (!rec || rec.status !== 'APROVADA' || typeof calendario.dataDeVencimento !== 'string' || !DATE.test(calendario.dataDeVencimento)
        || typeof body.ajusteDiaUtil !== 'boolean' || typeof recebedor.conta !== 'string' || typeof recebedor.tipoConta !== 'string') {
        return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'Recorrência não aprovada ou campos obrigatórios ausentes.');
      }
      const data: Record<string, unknown> = {
        ...body, txid, status: 'ATIVA',
        calendario: { ...calendario, criacao: timestamp().slice(0, 10) },
        atualizacao: [{ status: 'CRIADA', data: timestamp() }, { status: 'ATIVA', data: timestamp() }],
      };
      charges.set(txid, { kind, data });
      return send(response, 201, data);
    }
    if (typeof body.chave !== 'string' || body.chave.length === 0 || !isObject(body.calendario)) {
      return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'chave e calendario são obrigatórios.');
    }
    const calendario = body.calendario;
    if (kind === 'cob') {
      const expiracao = calendario.expiracao ?? 86_400;
      if (typeof expiracao !== 'number' || !Number.isSafeInteger(expiracao) || expiracao <= 0 || !validDevedor(body.devedor, false)) {
        return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'calendario.expiracao ou devedor inválido.');
      }
      calendario.expiracao = expiracao;
    } else if (typeof calendario.dataDeVencimento !== 'string' || !DATE.test(calendario.dataDeVencimento) || !validDevedor(body.devedor, true)) {
      return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'dataDeVencimento e devedor (CPF ou CNPJ e nome) são obrigatórios.');
    }
    const loc = { id: (locSequence += 1), location: location(kind), tipoCob: kind, criacao: timestamp() };
    const data: Record<string, unknown> = {
      ...body,
      txid,
      revisao: 0,
      status: 'ATIVA',
      calendario: { ...calendario, criacao: timestamp() },
      loc,
      location: loc.location,
      pixCopiaECola: buildPixBrCode({ locationUrl: loc.location, merchantName, merchantCity }),
    };
    charges.set(txid, { kind, data });
    send(response, 201, data);
  }

  function handleV2(method: string, path: string, body: unknown, response: ServerResponse): void {
    const cob = /^\/v2\/(cob|cobv|cobr)\/([^/]+)$/u.exec(path);
    if (cob) {
      const kind = cob[1] as CobKind;
      const txid = cob[2]!;
      if (!TXID.test(txid)) return problem(response, 400, INVALID_NAME[kind], 'Cobrança inválida.', 'txid fora do padrão [a-zA-Z0-9]{26,35}.');
      if (txid.endsWith('falha')) return problem(response, 503, 'ServicoIndisponivel', 'Serviço indisponível.', 'Falha simulada.');
      return handleCob(kind, method, txid, body, response);
    }
    const webhook = /^\/v2\/(webhook\/[^/]+|webhookrec|webhookcobr)$/u.exec(path);
    if (webhook && method === 'PUT') {
      if (!isObject(body) || typeof body.webhookUrl !== 'string') return problem(response, 400, 'WebhookOperacaoInvalida', 'Webhook inválido.', 'webhookUrl obrigatório.');
      if (path.startsWith('/v2/webhook/')) webhooks.pix = body.webhookUrl;
      else if (path === '/v2/webhookrec') webhooks.rec = body.webhookUrl;
      else webhooks.cobr = body.webhookUrl;
      return send(response, 200, { webhookUrl: body.webhookUrl });
    }
    if (path === '/v2/locrec' && method === 'POST') {
      const loc = { id: (locSequence += 1), location: location('rec'), criacao: timestamp() };
      locrecs.set(loc.id, loc);
      return send(response, 201, loc);
    }
    if (path === '/v2/rec' && method === 'POST') {
      const vinculo = isObject(body) && isObject(body.vinculo) ? body.vinculo : null;
      const calendario = isObject(body) && isObject(body.calendario) ? body.calendario : null;
      const loc = isObject(body) && typeof body.loc === 'number' ? locrecs.get(body.loc) : undefined;
      if (!isObject(body) || !vinculo || typeof vinculo.contrato !== 'string' || !validDevedor(vinculo.devedor, true) || !calendario
        || typeof calendario.dataInicial !== 'string' || !['SEMANAL', 'MENSAL', 'TRIMESTRAL', 'SEMESTRAL', 'ANUAL'].includes(String(calendario.periodicidade))
        || !['NAO_PERMITE', 'PERMITE_3R_7D'].includes(String(body.politicaRetentativa)) || (body.loc !== undefined && (!loc || loc.idRec))) {
        return problem(response, 400, 'RecOperacaoInvalida', 'Recorrência inválida.', 'Campos obrigatórios ausentes ou location inválida.');
      }
      const idRec = `RR${ispb}${compactDate()}${alphanumeric(11)}`;
      if (loc) loc.idRec = idRec;
      const rec: StoredRec = {
        ...body,
        idRec,
        status: 'CRIADA',
        recebedor: { cnpj: '00000000000191', nome: merchantName },
        atualizacao: [{ status: 'CRIADA', data: timestamp() }],
        ativacao: { tipoJornada: 'AGUARDANDO_DEFINICAO' },
        ...(loc ? { loc: { id: loc.id, location: loc.location, criacao: loc.criacao, idRec } } : {}),
      };
      recs.set(idRec, rec);
      return send(response, 201, rec);
    }
    const rec = /^\/v2\/rec\/([^/]+)$/u.exec(path);
    if (rec) {
      const stored = recs.get(rec[1]!);
      if (!stored) return problem(response, 404, 'RecNaoEncontrada', 'Recorrência não encontrada.', 'Nenhuma recorrência com o idRec informado.');
      if (method === 'GET') return send(response, 200, stored);
      if (method === 'PATCH') {
        if (!isObject(body) || body.status !== 'CANCELADA' || ['CANCELADA', 'REJEITADA', 'EXPIRADA'].includes(stored.status)) {
          return problem(response, 400, 'RecOperacaoInvalida', 'Recorrência inválida.', 'A recorrência não pode ser cancelada.');
        }
        stored.status = 'CANCELADA';
        stored.atualizacao.push({ status: 'CANCELADA', data: timestamp() });
        return send(response, 200, stored);
      }
    }
    if (path === '/v2/solicrec' && method === 'POST') {
      const target = isObject(body) && typeof body.idRec === 'string' ? recs.get(body.idRec) : undefined;
      const calendario = isObject(body) && isObject(body.calendario) ? body.calendario : null;
      const destinatario = isObject(body) && isObject(body.destinatario) ? body.destinatario : null;
      if (!target || target.status !== 'CRIADA' || !calendario || typeof calendario.dataExpiracaoSolicitacao !== 'string' || !destinatario
        || typeof destinatario.conta !== 'string' || typeof destinatario.ispbParticipante !== 'string' || !/^[0-9A-Z]{8}$/u.test(destinatario.ispbParticipante)
        || (typeof destinatario.cpf !== 'string') === (typeof destinatario.cnpj !== 'string')) {
        return problem(response, 400, 'SolicRecOperacaoInvalida', 'Solicitação inválida.', 'Recorrência inexistente ou destinatário inválido.');
      }
      const idSolicRec = `SC${ispb}${compactDate()}${alphanumeric(11)}`;
      const created = { ...(body as Record<string, unknown>), idSolicRec, status: 'CRIADA', atualizacao: [{ status: 'CRIADA', data: timestamp() }] };
      solicrecs.set(idSolicRec, created);
      return send(response, 201, created);
    }
    problem(response, 404, 'RecursoNaoEncontrado', 'Recurso não encontrado.', `${method} ${path}`);
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const method = request.method ?? 'GET';
    const raw = await readBody(request);
    if (raw.tooLarge) return problem(response, 413, 'RequisicaoInvalida', 'Corpo grande demais.', 'Limite de 64 KB.');
    let body: unknown;
    if (raw.text.length > 0 && url.pathname !== '/oauth/token') {
      try {
        body = JSON.parse(raw.text);
      } catch {
        return problem(response, 400, 'RequisicaoInvalida', 'JSON inválido.', 'O corpo não é JSON.');
      }
    }
    requests.push({ method, path: url.pathname, authorization: request.headers.authorization, body });

    if (url.pathname === '/oauth/token' && method === 'POST') {
      const expected = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
      const form = new URLSearchParams(raw.text);
      if (request.headers.authorization !== expected || form.get('grant_type') !== 'client_credentials') {
        return send(response, 401, { error: 'invalid_client' });
      }
      const token = randomBytes(24).toString('hex');
      tokens.add(token);
      return send(response, 200, { access_token: token, token_type: 'Bearer', expires_in: TOKEN_TTL_SECONDS, scope: form.get('scope') ?? '' });
    }

    const sim = /^\/__sim\/(pix|rec)\/([^/]+)\/(pagar|autorizar|recusar)$/u.exec(url.pathname);
    if (sim && method === 'POST') {
      try {
        if (sim[1] === 'pix' && sim[3] === 'pagar') {
          const valor = isObject(body) && typeof body.valorCents === 'number' ? body.valorCents : undefined;
          return send(response, 200, await payCharge(sim[2]!, valor));
        }
        if (sim[1] === 'rec' && sim[3] !== 'pagar') return send(response, 200, await decideRec(sim[2]!, sim[3] === 'autorizar' ? 'APROVADA' : 'REJEITADA'));
      } catch (error) {
        return send(response, 409, { erro: error instanceof Error ? error.message : 'erro' });
      }
    }

    if (!url.pathname.startsWith('/v2/')) return problem(response, 404, 'RecursoNaoEncontrado', 'Recurso não encontrado.', url.pathname);
    const bearer = /^Bearer (.+)$/u.exec(request.headers.authorization ?? '');
    if (!bearer || !tokens.has(bearer[1]!)) return problem(response, 401, 'AcessoNegado', 'Não autorizado.', 'Token de acesso ausente ou inválido.');

    if (failStatus !== null) {
      const status = failStatus;
      failStatus = null;
      return problem(response, status, 'ServicoIndisponivel', 'Falha simulada.', 'Falha simulada pelo teste.');
    }
    if (corrupt) {
      corrupt = false;
      return send(response, 200, '{"resposta":"fora do contrato"}');
    }

    const respond = () => handleV2(method, url.pathname, body, response);
    const wait = delayMs + (/lento$/u.test(url.pathname) ? SLOW_MS : 0);
    if (wait > 0) {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        respond();
      }, wait);
      pendingTimers.add(timer);
      response.on('close', () => {
        clearTimeout(timer);
        pendingTimers.delete(timer);
      });
      return;
    }
    respond();
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { erro: 'falha interna do simulador' });
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  selfUrl = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;

  return {
    url: selfUrl,
    requests,
    chargeCount: () => charges.size,
    pay: (txid, payOptions = {}) => payCharge(txid, payOptions.valorCents),
    concludeWithoutPix(txid) {
      const stored = charges.get(txid);
      if (!stored) throw new Error('SIM_CHARGE_NOT_FOUND');
      stored.data.status = 'CONCLUIDA';
      delete stored.data.pix;
    },
    authorizeMandate: (idRec) => decideRec(idRec, 'APROVADA'),
    rejectMandate: (idRec) => decideRec(idRec, 'REJEITADA'),
    setDelay(ms: number) {
      delayMs = Math.min(Math.max(ms, 0), MAX_DELAY_MS);
    },
    failNext(status: number) {
      failStatus = status;
    },
    corruptNext() {
      corrupt = true;
    },
    close: () => new Promise<void>((resolvePromise) => {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

function portFromArgs(argv: readonly string[]): number {
  const index = argv.indexOf('--port');
  const value = index >= 0 ? argv[index + 1] : process.env.PIX_SIMULATOR_PORT ?? '4630';
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Porta do simulador do Pix inválida (--port ou PIX_SIMULATOR_PORT).');
  return port;
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const simulator = await startPixBcbSimulator({ port: portFromArgs(process.argv.slice(2)) });
  process.stdout.write(`Simulador do PSP Pix (API Pix do Banco Central) em ${simulator.url} — dados SINTÉTICOS; use PAYMENT_PIX_PROVIDER=simulador PIX_SIMULATOR_URL=${simulator.url}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
