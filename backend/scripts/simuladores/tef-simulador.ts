/**
 * F5-D4: simulador LOCAL da maquininha/TEF no protocolo neutro "TEF DZ23 v1" (o mesmo do adaptador
 * `api/src/pos/tef/tef-simulator.adapter.ts`). NÃO imita protocolo de fabricante: o provedor real (PEND-82) ganha o próprio
 * adaptador da porta `CardTerminalProvider`, e o teste de contrato roda contra ele só com `TEF_SANDBOX_URL`.
 *
 *   POST /v1/authorizations                   { terminalRef, amountCents, method, installments, idempotencyKey } (corpo ESTRITO:
 *                                             campo desconhecido — inclusive qualquer dado de cartão — → 400)
 *   GET  /v1/authorizations?idempotencyKey=…  consulta pela chave do DZ23 (404 = não conhece)
 *   GET  /v1/authorizations/{ref}             consulta pela referência
 *   POST /v1/authorizations/{ref}/confirm     { idempotencyKey } (corpo ESTRITO, FIX-F5-O2)
 *   POST /v1/authorizations/{ref}/cancel      { amountCents, idempotencyKey } (corpo ESTRITO; idempotente pela chave do cancelamento)
 *   GET  /v1/health
 *
 * Idempotência: a mesma `idempotencyKey` com o mesmo corpo devolve a MESMA transação (nunca cobra duas vezes); com outro corpo
 * → 409. Valores mágicos pelos dois últimos dígitos do valor em centavos:
 *   …01 nega ("saldo insuficiente");
 *   …02 fica pendente e aprova na 2ª consulta;
 *   …03 APROVA e derruba a conexão sem responder (prova o "incerta": a cobrança existe, o DZ23 não soube);
 *   …04 APROVA e responde depois do atraso lento (`slowMs`, padrão 30 s): o prazo do adaptador esgota;
 *   …05 aprova, mas recusa o cancelamento ("fora do prazo").
 * Resposta: { transaction: { transactionRef, status, amountCents, nsu, authorizationCode, brand, cardLast4, declineReason, confirmed } }
 * — só bandeira, NSU, autorização, valor e os 4 últimos dígitos MASCARADOS (nunca número de cartão, trilha ou CVV).
 *
 * Escuta só em 127.0.0.1. Dados SINTÉTICOS. Nunca usado em produção (o ambiente recusa TEF_PROVIDER=simulador em produção).
 * Uso: npm --prefix backend run simulador:tef (porta TEF_SIMULATOR_PORT, padrão 4690), depois
 * TEF_PROVIDER=simulador TEF_SIMULATOR_URL=http://127.0.0.1:4690 no backend local.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type TefSimulatorRequest = { method: string; path: string; body: unknown; authorization: string | undefined };

type SimulatedStatus = 'aprovada' | 'negada' | 'cancelada' | 'pendente';

type SimulatedTransaction = {
  transactionRef: string;
  idempotencyKey: string;
  requestHash: string;
  terminalRef: string;
  method: 'debito' | 'credito';
  installments: number;
  amountCents: number;
  status: SimulatedStatus;
  nsu: string | null;
  authorizationCode: string | null;
  brand: string;
  cardLast4: string;
  declineReason: string | null;
  confirmed: boolean;
  statusReads: number;
  cancelKey: string | null;
};

export interface TefSimulator {
  url: string;
  readonly requests: readonly TefSimulatorRequest[];
  /** Quantas cobranças APROVADAS existem (prova de "nunca duas cobranças"). */
  approvedCount(): number;
  /** Quantas transações existem para a chave (sempre 0 ou 1). */
  transactionsFor(idempotencyKey: string): number;
  /** Quantas vezes o cancelamento foi efetivado (estorno nunca duplica). */
  cancellationCount(): number;
  /** Próxima chamada à API responde com este estado HTTP (sem processar). */
  failNext(status: number): void;
  setSlowMs(ms: number): void;
  close(): Promise<void>;
}

export interface TefSimulatorOptions {
  port?: number;
  host?: string;
  /** Com token, exige `Authorization: Bearer <token>` (401 sem ele). */
  token?: string;
  slowMs?: number;
}

const MAX_BODY_BYTES = 16 * 1024;
const BRANDS = ['VISA', 'MASTERCARD', 'ELO'];
const AUTHORIZE_FIELDS = ['terminalRef', 'amountCents', 'method', 'installments', 'idempotencyKey'].sort().join(',');
const CONFIRM_FIELDS = ['idempotencyKey'].join(',');
const CANCEL_FIELDS = ['amountCents', 'idempotencyKey'].sort().join(',');
const exactFields = (body: unknown, fields: string) => body !== null && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).sort().join(',') === fields;

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

const fail = (response: ServerResponse, status: number, code: string, message: string) => send(response, status, { error: { code, message } });

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('corpo grande demais');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : (JSON.parse(text) as unknown);
}

function view(transaction: SimulatedTransaction): Record<string, unknown> {
  return {
    transaction: {
      transactionRef: transaction.transactionRef,
      status: transaction.status,
      amountCents: transaction.amountCents,
      nsu: transaction.nsu,
      authorizationCode: transaction.authorizationCode,
      brand: transaction.status === 'negada' ? null : transaction.brand,
      cardLast4: transaction.status === 'negada' ? null : transaction.cardLast4,
      declineReason: transaction.declineReason,
      confirmed: transaction.confirmed,
    },
  };
}

function isKey(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 160 && /^[A-Za-z0-9._:-]+$/u.test(value);
}

export async function startTefSimulator(options: TefSimulatorOptions = {}): Promise<TefSimulator> {
  const host = options.host ?? '127.0.0.1';
  const requests: TefSimulatorRequest[] = [];
  const byRef = new Map<string, SimulatedTransaction>();
  const byKey = new Map<string, SimulatedTransaction>();
  let sequence = 0;
  // FIX-F5-O2: NSU de uma sequência PRÓPRIA da aprovação (a pendente aprovada depois não repete o NSU de outra).
  let approvals = 0;
  let cancellations = 0;
  let failStatus: number | null = null;
  let slowMs = options.slowMs ?? 30_000;
  const timers = new Set<NodeJS.Timeout>();

  const approve = (transaction: SimulatedTransaction) => {
    approvals += 1;
    transaction.status = 'aprovada';
    transaction.nsu = String(100000 + approvals).padStart(9, '0');
    transaction.authorizationCode = `A${String(approvals).padStart(5, '0')}`;
  };

  const authorize = async (request: IncomingMessage, response: ServerResponse, body: unknown) => {
    if (!exactFields(body, AUTHORIZE_FIELDS)) {
      fail(response, 400, 'campos_invalidos', 'Corpo fora do contrato TEF DZ23 v1 (campos exatos; nenhum dado de cartão).');
      return;
    }
    const input = body as Record<string, unknown>;
    const amount = input.amountCents;
    const installments = input.installments;
    if (!isKey(input.idempotencyKey) || typeof input.terminalRef !== 'string' || input.terminalRef.length < 1 || input.terminalRef.length > 60
        || (input.method !== 'debito' && input.method !== 'credito') || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0
        || typeof installments !== 'number' || !Number.isInteger(installments) || installments < 1 || installments > 12
        || (input.method === 'debito' && installments !== 1)) {
      fail(response, 422, 'valores_invalidos', 'Valor, forma, parcelas ou chave fora do contrato.');
      return;
    }
    const requestHash = `${input.terminalRef}|${input.method}|${installments}|${amount}`;
    const existing = byKey.get(input.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        fail(response, 409, 'chave_reusada', 'Chave idempotente já usada com outros dados.');
        return;
      }
      send(response, 200, view(existing));
      return;
    }
    sequence += 1;
    const magic = amount % 100;
    const transaction: SimulatedTransaction = {
      transactionRef: `SIM-${String(sequence).padStart(8, '0')}`,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      terminalRef: input.terminalRef,
      method: input.method,
      installments,
      amountCents: amount,
      status: 'pendente',
      nsu: null,
      authorizationCode: null,
      brand: BRANDS[sequence % BRANDS.length]!,
      cardLast4: String(1000 + (sequence * 37) % 9000),
      declineReason: null,
      confirmed: false,
      statusReads: 0,
      cancelKey: null,
    };
    byKey.set(transaction.idempotencyKey, transaction);
    byRef.set(transaction.transactionRef, transaction);
    if (magic === 1) {
      transaction.status = 'negada';
      transaction.declineReason = 'Cartão recusado pelo emissor: saldo insuficiente.';
    } else if (magic !== 2) {
      approve(transaction);
    }
    if (magic === 3) {
      // Aprovou e a conexão caiu antes da resposta: o DZ23 não sabe o resultado.
      request.socket.destroy();
      return;
    }
    if (magic === 4) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!response.destroyed) send(response, 200, view(transaction));
      }, slowMs);
      timers.add(timer);
      return;
    }
    send(response, 200, view(transaction));
  };

  const readStatus = (response: ServerResponse, transaction: SimulatedTransaction | undefined) => {
    if (!transaction) {
      fail(response, 404, 'nao_encontrada', 'Transação não encontrada.');
      return;
    }
    transaction.statusReads += 1;
    if (transaction.status === 'pendente' && transaction.statusReads >= 2) approve(transaction);
    send(response, 200, view(transaction));
  };

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      let body: unknown = undefined;
      try {
        if (request.method === 'POST') body = await readJson(request);
      } catch {
        fail(response, 400, 'corpo_invalido', 'Corpo que não é JSON.');
        return;
      }
      requests.push({ method: request.method ?? '', path: url.pathname + url.search, body, authorization: request.headers.authorization });
      if (options.token && request.headers.authorization !== `Bearer ${options.token}`) {
        fail(response, 401, 'nao_autorizado', 'Credencial ausente ou inválida.');
        return;
      }
      if (url.pathname === '/v1/health' && request.method === 'GET') {
        send(response, 200, { ok: true, simulador: true });
        return;
      }
      if (failStatus !== null) {
        const status = failStatus;
        failStatus = null;
        fail(response, status, 'falha_simulada', 'Falha simulada.');
        return;
      }
      if (url.pathname === '/v1/authorizations' && request.method === 'POST') {
        await authorize(request, response, body);
        return;
      }
      if (url.pathname === '/v1/authorizations' && request.method === 'GET') {
        readStatus(response, byKey.get(url.searchParams.get('idempotencyKey') ?? ''));
        return;
      }
      const match = /^\/v1\/authorizations\/([A-Za-z0-9._:-]+)(?:\/(confirm|cancel))?$/u.exec(url.pathname);
      if (!match) {
        fail(response, 404, 'rota_desconhecida', 'Rota desconhecida.');
        return;
      }
      const transaction = byRef.get(match[1]!);
      if (!match[2] && request.method === 'GET') {
        readStatus(response, transaction);
        return;
      }
      if (request.method !== 'POST' || !transaction) {
        fail(response, 404, 'nao_encontrada', 'Transação não encontrada.');
        return;
      }
      // FIX-F5-O2: confirmar e desfazer também com corpo ESTRITO (campo desconhecido — inclusive dado de cartão — → 400).
      if (!exactFields(body, match[2] === 'confirm' ? CONFIRM_FIELDS : CANCEL_FIELDS)) {
        fail(response, 400, 'campos_invalidos', 'Corpo fora do contrato TEF DZ23 v1 (campos exatos; nenhum dado de cartão).');
        return;
      }
      const input = body as Record<string, unknown>;
      if (!isKey(input.idempotencyKey)) {
        fail(response, 422, 'valores_invalidos', 'Chave fora do contrato.');
        return;
      }
      if (match[2] === 'confirm') {
        if (transaction.status !== 'aprovada') {
          fail(response, 409, 'nao_confirmavel', 'Só transação aprovada é confirmada.');
          return;
        }
        transaction.confirmed = true;
        send(response, 200, view(transaction));
        return;
      }
      // Cancelamento: idempotente pela chave; repetir com a mesma chave devolve o mesmo resultado sem novo estorno.
      if (transaction.status === 'cancelada') {
        if (transaction.cancelKey === input.idempotencyKey) send(response, 200, view(transaction));
        else fail(response, 409, 'ja_cancelada', 'Transação já cancelada com outra chave.');
        return;
      }
      if (input.amountCents !== transaction.amountCents) {
        fail(response, 422, 'valor_divergente', 'Valor do cancelamento diferente da transação.');
        return;
      }
      if (transaction.amountCents % 100 === 5 || transaction.status === 'negada') {
        fail(response, 422, 'cancelamento_recusado', 'Cancelamento fora do prazo.');
        return;
      }
      transaction.status = 'cancelada';
      transaction.cancelKey = input.idempotencyKey;
      cancellations += 1;
      send(response, 200, view(transaction));
    })().catch(() => {
      if (!response.headersSent) fail(response, 500, 'erro', 'Erro interno do simulador.');
    });
  });

  // FIX-F5-O2: erro ao escutar (porta em uso, endereço inválido) rejeita na hora — antes a promessa ficava pendurada.
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (error: Error) => rejectPromise(error);
    server.once('error', onError);
    server.listen(options.port ?? 0, host, () => {
      server.off('error', onError);
      resolvePromise();
    });
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;

  return {
    url: `http://${hostForUrl}:${address.port}`,
    requests,
    // Aprovada em algum momento (inclusive as depois canceladas): o que de fato passou no cartão.
    approvedCount: () => [...byRef.values()].filter((transaction) => transaction.nsu !== null).length,
    transactionsFor: (idempotencyKey) => (byKey.has(idempotencyKey) ? 1 : 0),
    cancellationCount: () => cancellations,
    failNext(status: number) {
      failStatus = status;
    },
    setSlowMs(ms: number) {
      slowMs = Math.min(Math.max(ms, 0), 120_000);
    },
    close: () => new Promise<void>((resolvePromise) => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const port = Number(process.env.TEF_SIMULATOR_PORT ?? '4690');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TEF_SIMULATOR_PORT inválida');
  const simulator = await startTefSimulator({ port });
  process.stdout.write(`Simulador de TEF (contrato TEF DZ23 v1) em ${simulator.url} — dados SINTÉTICOS; use TEF_PROVIDER=simulador TEF_SIMULATOR_URL=${simulator.url}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
