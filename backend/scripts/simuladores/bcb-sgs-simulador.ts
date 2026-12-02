/**
 * F2-D2: simulador LOCAL do SGS do Banco Central, no MESMO contrato HTTP da API pública
 * (conferido em 2026-12-01; evidencias/F02/D2/00-contrato-bcb-real.txt):
 *
 *   GET /dados/serie/bcdata.sgs.{serie}/dados?formato=json&dataInicial=dd/MM/aaaa&dataFinal=dd/MM/aaaa
 *   200 → [{ "data": "01/01/2027", "valor": "0.42" }]   (só os meses publicados no período)
 *   404 → { "erro": { "statusCode": 404, "detail": "br.gov.bcb.pec.sgs.comum.excecoes.SGSNegocioException: Value(s) not found" } }
 *         para série desconhecida (ex.: 999) E para período sem valor (igual ao real)
 *   400 → { "erro": "dataInicial invalida. Informe uma data existente no formato dd/mm/aaaa." }
 *
 * Extras só do simulador: `?atraso=<ms>` (até 30 s) atrasa a resposta para provar o prazo; `setDelay`
 * e `failNext(status)` para o teste de contrato. Fixtures SINTÉTICAS (não são os índices oficiais).
 * Escuta só em 127.0.0.1. Nunca usado em produção (o env recusa INDEX_RATES_PROVIDER=simulador).
 *
 * Uso: npm --prefix backend run simulador:bcb  (porta BCB_SGS_SIMULATOR_PORT, padrão 3456), depois
 * INDEX_RATES_PROVIDER=simulador BCB_SGS_BASE_URL=http://127.0.0.1:3456 no backend de desenvolvimento.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** série SGS → { "AAAA-MM": valor em texto como o BCB manda } */
export type BcbSgsFixtures = Readonly<Record<number, Readonly<Record<string, string>>>>;

export type SimulatorRequest = { path: string; query: Record<string, string> };

export interface BcbSgsSimulator {
  url: string;
  readonly requests: readonly SimulatorRequest[];
  setDelay(ms: number): void;
  failNext(status: number): void;
  close(): Promise<void>;
}

const NOT_FOUND_BODY = { erro: { statusCode: 404, detail: 'br.gov.bcb.pec.sgs.comum.excecoes.SGSNegocioException: Value(s) not found' } };
const MAX_DELAY_MS = 30_000;

/**
 * Fixtures sintéticas padrão: IPCA (433), IGP-M (189) e INPC (188) de 2024-01 a 2027-12, com
 * valores determinísticos inventados (não são os oficiais), alguns negativos, todos com 2 casas.
 */
export function defaultBcbSgsFixtures(): BcbSgsFixtures {
  const fixtures: Record<number, Record<string, string>> = { 433: {}, 189: {}, 188: {} };
  const series = [433, 189, 188];
  let step = 0;
  for (let year = 2024; year <= 2027; year += 1) {
    for (let month = 1; month <= 12; month += 1) {
      series.forEach((code, position) => {
        const cents = ((step * 37 + position * 53) % 120) - 20; // -0.20 .. 0.99
        const sign = cents < 0 ? '-' : '';
        const absolute = Math.abs(cents);
        fixtures[code]![`${year}-${String(month).padStart(2, '0')}`] = `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
      });
      step += 1;
    }
  }
  return fixtures;
}

/** "dd/MM/aaaa" válido (data que existe) → { month: "AAAA-MM", day }; senão null. */
function parseBrDate(value: string | null): { month: string; time: number } | null {
  if (!value) return null;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(value);
  if (!match) return null;
  const [day, month, year] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return { month: `${match[3]}-${match[2]}`, time: date.getTime() };
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

export async function startBcbSgsSimulator(
  options: { fixtures?: BcbSgsFixtures; port?: number; host?: string } = {},
): Promise<BcbSgsSimulator> {
  const fixtures = options.fixtures ?? defaultBcbSgsFixtures();
  const host = options.host ?? '127.0.0.1';
  const requests: SimulatorRequest[] = [];
  let delayMs = 0;
  let failStatus: number | null = null;

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const query = Object.fromEntries(url.searchParams.entries());
    const extraDelay = Math.min(Math.max(Number(query.atraso ?? '0') || 0, 0), MAX_DELAY_MS);
    delete query.atraso;
    requests.push({ path: url.pathname, query });

    const respond = (): void => {
      if (failStatus !== null) {
        const status = failStatus;
        failStatus = null;
        send(response, status, { erro: 'falha simulada' });
        return;
      }
      const route = /^\/dados\/serie\/bcdata\.sgs\.(\d+)\/dados$/u.exec(url.pathname);
      if (request.method !== 'GET' || !route) {
        send(response, 404, NOT_FOUND_BODY);
        return;
      }
      const start = parseBrDate(url.searchParams.get('dataInicial'));
      if (!start) {
        send(response, 400, { erro: 'dataInicial invalida. Informe uma data existente no formato dd/mm/aaaa.' });
        return;
      }
      const end = parseBrDate(url.searchParams.get('dataFinal'));
      if (!end) {
        send(response, 400, { erro: 'dataFinal invalida. Informe uma data existente no formato dd/mm/aaaa.' });
        return;
      }
      const series = fixtures[Number(route[1])];
      const rows = Object.entries(series ?? {})
        .filter(([month]) => {
          // A variação mensal é datada no dia 1; entra se 01/mês cair dentro do período.
          const first = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1);
          return first >= start.time && first <= end.time;
        })
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, valor]) => ({ data: `01/${month.slice(5, 7)}/${month.slice(0, 4)}`, valor }));
      if (rows.length === 0) {
        send(response, 404, NOT_FOUND_BODY);
        return;
      }
      send(response, 200, rows);
    };

    const wait = delayMs + extraDelay;
    if (wait > 0) {
      const timer = setTimeout(respond, wait);
      response.on('close', () => clearTimeout(timer));
    } else {
      respond();
    }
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
    setDelay(ms: number) {
      delayMs = Math.min(Math.max(ms, 0), MAX_DELAY_MS);
    },
    failNext(status: number) {
      failStatus = status;
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const port = Number(process.env.BCB_SGS_SIMULATOR_PORT ?? '3456');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('BCB_SGS_SIMULATOR_PORT inválida');
  const simulator = await startBcbSgsSimulator({ port });
  process.stdout.write(`Simulador do SGS (Banco Central) em ${simulator.url} — dados SINTÉTICOS; use INDEX_RATES_PROVIDER=simulador BCB_SGS_BASE_URL=${simulator.url}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
