/**
 * F2-B5: simulador LOCAL da consulta de crédito da Serasa Experian, no MESMO contrato HTTP da API REST
 * pública "Relatório Avançado PF/PJ" (conferido em 2026-12-01; evidencias/F02/B5/00-contrato-serasa-publico.txt):
 *
 *   POST /security/iam/v1/client-identities/login        Authorization: Basic <id:segredo>
 *        200 → { accessToken, tokenType: "Bearer", expiresIn: "3600", scope }
 *        401 → [{ "code": "401", "message": "Authorization Failed" }]
 *   GET  /credit-services/person-information-report/v1/creditreport?reportName=...   (CPF)
 *   GET  /credit-services/business-information-report/v1/reports?reportName=...      (CNPJ)
 *        Authorization: Bearer <token do login>, X-Document-Id: CPF (11) ou CNPJ (14)
 *        200 → { reports: [{ reportName, negativeData: { pefin, refin, collectionRecords, check,
 *              notary }, facts: { judgementFilings, bankrupts }, score: { score, scoreModel, ... } }] }
 *        401 Authorization Failed · 404 [DOCUMENT_NOT_FOUND] · 412 [INVALID-REQUEST] · 503
 *
 * O caminho dos blocos no JSON é a mesma SUPOSIÇÃO do adaptador (SERASA_REPORT_PATHS), marcada como
 * BLOCKED até o sandbox real; nomes de blocos, `summary { count, balance }` e `score` são os da
 * documentação.
 *
 * Fixtures SINTÉTICAS pelo FINAL do documento (último caractere do X-Document-Id):
 *   0 sem restrição (score 850) · 1 com restrição e protesto (score 420) · 2 → 401 · 3 → atraso
 *   (padrão 12 s, mais que o prazo de 10 s) · 4 → 503 · 5 → 404 DOCUMENT_NOT_FOUND · 6 → falência
 *   (score 150) · 7, 8, 9 sem restrição (score 650)
 * Escuta só em 127.0.0.1. Nunca usado em produção (o env recusa CREDIT_PROVIDER=simulador).
 *
 * Uso: npm --prefix backend run simulador:serasa  (porta SERASA_SIMULATOR_PORT ou --port, padrão 4610),
 * depois CREDIT_PROVIDER=simulador SERASA_BASE_URL=http://127.0.0.1:4610 no backend de desenvolvimento.
 * Compilado: node dist/scripts/simuladores/serasa-simulador.js --port 4610
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SERASA_SIMULATOR_DEFAULT_CLIENT_ID, SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET } from '../../api/src/credit/simulator-defaults.js';

export { SERASA_SIMULATOR_DEFAULT_CLIENT_ID, SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET };

const LOGIN_PATH = '/security/iam/v1/client-identities/login';
const PF_PATH = '/credit-services/person-information-report/v1/creditreport';
const PJ_PATH = '/credit-services/business-information-report/v1/reports';
const MAX_DELAY_MS = 30_000;

export type SerasaSimulatorRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
};

export interface SerasaSimulator {
  url: string;
  readonly requests: readonly SerasaSimulatorRequest[];
  /** Próxima resposta de relatório (só ela) com este estado e corpo. */
  respondNextReport(status: number, body: unknown): void;
  close(): Promise<void>;
}

type Block = { count: number; balance: number };

function block(name: string, summary: Block): Record<string, unknown> {
  return { [`${name}Response`]: [], summary: { count: summary.count, balance: summary.balance } };
}

/** Relatório sintético no formato do contrato (valores inventados, nunca dados reais). */
export function serasaSimulatedReport(reportName: string, scenario: { score: number; pefin?: Block; refin?: Block; notary?: Block; judgementFilings?: Block; bankrupts?: Block }) {
  const zero = { count: 0, balance: 0 };
  return {
    reports: [{
      reportName,
      negativeData: {
        pefin: block('pefin', scenario.pefin ?? zero),
        refin: block('refin', scenario.refin ?? zero),
        collectionRecords: block('collectionRecords', zero),
        check: block('check', zero),
        notary: block('notary', scenario.notary ?? zero),
      },
      facts: {
        judgementFilings: block('judgementFilings', scenario.judgementFilings ?? zero),
        bankrupts: block('bankrupts', scenario.bankrupts ?? zero),
      },
      score: { score: scenario.score, scoreModel: 'SIMULADOR', defaultRate: '0', message: 'Score sintético do simulador local.' },
    }],
  };
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

const errorBody = (code: number, message: string) => [{ code: String(code), message }];

export async function startSerasaSimulator(options: {
  port?: number;
  host?: string;
  clientId?: string;
  clientSecret?: string;
  /** Atraso do final 3 (padrão 12 s, acima do prazo de 10 s do adaptador). */
  slowDelayMs?: number;
} = {}): Promise<SerasaSimulator> {
  const host = options.host ?? '127.0.0.1';
  const expectedBasic = `Basic ${Buffer.from(`${options.clientId ?? SERASA_SIMULATOR_DEFAULT_CLIENT_ID}:${options.clientSecret ?? SERASA_SIMULATOR_DEFAULT_CLIENT_SECRET}`).toString('base64')}`;
  const slowDelayMs = Math.min(Math.max(options.slowDelayMs ?? 12_000, 0), MAX_DELAY_MS);
  const requests: SerasaSimulatorRequest[] = [];
  const tokens = new Set<string>();
  let nextReport: { status: number; body: unknown } | null = null;

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[name] = value;
    requests.push({ method: request.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), headers });
    // O corpo (se vier) é descartado: o contrato não manda corpo nem no login nem no relatório.
    request.resume();

    if (url.pathname === LOGIN_PATH) {
      if (request.method !== 'POST') return send(response, 404, errorBody(404, 'Not Found'));
      if (headers.authorization !== expectedBasic) return send(response, 401, errorBody(401, 'Authorization Failed'));
      const token = randomUUID();
      tokens.add(token);
      return send(response, 200, { accessToken: token, tokenType: 'Bearer', expiresIn: '3600', scope: 'simulador' });
    }

    const kind = url.pathname === PF_PATH ? 'cpf' : url.pathname === PJ_PATH ? 'cnpj' : null;
    if (request.method !== 'GET' || kind === null) return send(response, 404, errorBody(404, 'Not Found'));
    const bearer = /^Bearer (\S+)$/u.exec(headers.authorization ?? '')?.[1];
    if (!bearer || !tokens.has(bearer)) return send(response, 401, errorBody(401, 'Authorization Failed'));
    const documentId = (headers['x-document-id'] ?? '').toUpperCase();
    const validDocument = kind === 'cpf' ? /^\d{11}$/u.test(documentId) : /^[0-9A-Z]{12}\d{2}$/u.test(documentId);
    if (!validDocument) {
      return send(response, 412, errorBody(412, '[ERROR][INVALID-REQUEST] Erro encontrado com a requisição, informe o documento a ser consultado válido em: [X-Document-Id].'));
    }
    if (nextReport) {
      const forced = nextReport;
      nextReport = null;
      return send(response, forced.status, forced.body);
    }
    const reportName = url.searchParams.get('reportName') ?? '';
    const respond = (): void => {
      switch (documentId.at(-1)) {
        case '1':
          return send(response, 200, serasaSimulatedReport(reportName, {
            score: 420,
            pefin: { count: 2, balance: 1500.5 },
            refin: { count: 1, balance: 300 },
            notary: { count: 1, balance: 820 },
            judgementFilings: { count: 1, balance: 5000 },
          }));
        case '2':
          return send(response, 401, errorBody(401, 'Authorization Failed'));
        case '4':
          return send(response, 503, errorBody(503, 'Service Unavailable'));
        case '5':
          return send(response, 404, errorBody(404, '[ERROR][DOCUMENT_NOT_FOUND] Documento não encontrado na Serasa Experian.'));
        case '6':
          return send(response, 200, serasaSimulatedReport(reportName, { score: 150, bankrupts: { count: 1, balance: 0 } }));
        case '0':
        case '3':
          return send(response, 200, serasaSimulatedReport(reportName, { score: 850 }));
        default:
          return send(response, 200, serasaSimulatedReport(reportName, { score: 650 }));
      }
    };
    if (documentId.at(-1) === '3' && slowDelayMs > 0) {
      const timer = setTimeout(respond, slowDelayMs);
      response.on('close', () => clearTimeout(timer));
      return undefined;
    }
    return respond();
  };

  const server = createServer(handle);
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;

  return {
    url: `http://${hostForUrl}:${address.port}`,
    requests,
    respondNextReport(status: number, body: unknown) {
      nextReport = { status, body };
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const flag = process.argv.indexOf('--port');
  const port = Number(flag >= 0 ? process.argv[flag + 1] : process.env.SERASA_SIMULATOR_PORT ?? '4610');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('porta do simulador inválida (use --port 4610)');
  const simulator = await startSerasaSimulator({ port });
  process.stdout.write(`Simulador da Serasa em ${simulator.url} — dados SINTÉTICOS; use CREDIT_PROVIDER=simulador SERASA_BASE_URL=${simulator.url} (credencial ${SERASA_SIMULATOR_DEFAULT_CLIENT_ID})\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
