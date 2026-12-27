/**
 * F4-D3b (DEC-69): simulador LOCAL do `open_notas_br` na porta 4680 — o emissor principal do DZ23 em modo `simulacao`
 * (ONB-070), para TODOS os modelos com motor, no contrato v2 de `planos/open-notas-br-requisitos-dz23.md`:
 *
 *   GET  /v2/version                                   (sem chave) versão do contrato (`contrato_dz23: 2`)
 *   GET  /v2/capacidades                               por modelo; NF3e, NFAg, BP-e e GTV-e com `motor: false`
 *   POST /v2/{modelo}/documentos                       emitir (Idempotency-Key = referencia)
 *   GET  /v2/{modelo}/documentos/{ref}                 estado com prova (sem ir à "autoridade")
 *   POST /v2/{modelo}/documentos/{ref}/reconsultar     pergunta à "autoridade" (nunca reenvia)
 *   GET  /v2/{modelo}/documentos/{ref}/xml | /pdf      XML com X-Sha256 · PDF com a faixa de simulação
 *   POST|GET /v2/{modelo}/documentos/{ref}/eventos     eventos do modelo · linha do tempo
 *   GET  /v2/{modelo}/documentos/{ref}/eventos/{tipo}/{seq}/xml
 *   POST /v2/{modelo}/inutilizacoes · GET /v2/{modelo}/series/{serie} · GET /v2/{modelo}/status-servico
 *   GET  /v2/recebidos · POST /v2/recebidos/sincronizar · POST /v2/recebidos/{chave}/manifestacao · GET .../xml
 *
 * e, ao lado, as rotas `/v1` do piloto da D3 (NFS-e Nacional, API 0.7.0 — `open-notas/v1-nfse-nacional.ts`), que o
 * adaptador v1 usa com `OPEN_NOTAS_BR_CONTRACT=1`. Detalhes do v2 em `open-notas/v2.ts`.
 *
 * Só escuta em loopback; `NODE_ENV=production` recusa subir. Tudo SINTÉTICO, sem valor fiscal, sem rede de saída (o
 * aviso só vai para URL de loopback). A chave de API fica nos `requests` só como rótulo redigido.
 *
 * Uso: npm --prefix backend run simulador:open-notas (porta 4680 ou --port), depois, no backend de desenvolvimento,
 * OPEN_NOTAS_BR_MODE=simulador OPEN_NOTAS_BR_BASE_URL=http://127.0.0.1:4680 e a chave `OPEN_NOTAS_SIM_DEFAULT_API_KEY`
 * na conexão `open_notas_br` da empresa de teste.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { criarRotasConsumidor, type ConsumidorSimulado } from './open-notas/consumidor.js';
import { criarRotasV1, problemV1, sendJson, type TenantSimulado } from './open-notas/v1-nfse-nacional.js';
import { REGRAS_TESTE, type RegraTeste } from './open-notas/regras-teste.js';
import { criarRotasV2, problema, versaoV2 } from './open-notas/v2.js';
import type { AvisoSimulado } from './open-notas/webhook.js';
import { redactSimulatorHeaders } from './redigir-cabecalhos.js';

export const OPEN_NOTAS_SIM_DEFAULT_API_KEY = 'onb-SINTETICO-simulador-dz23-0001';
/** Credencial SINTÉTICA do consumidor (OPEN_NOTAS_BR_CONSUMER_KEY no desenvolvimento). */
export const OPEN_NOTAS_SIM_DEFAULT_CONSUMER_KEY = 'nbc_SINTETICO-consumidor-dz23-0001';
/** CNPJ SINTÉTICO válido do tenant padrão. */
export const OPEN_NOTAS_SIM_DEFAULT_CNPJ = '11222333000181';
export const OPEN_NOTAS_SIM_PORT = 4680;
/** v2 aceita corpo até 1 MiB (ONB-074). */
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_DELAY_MS = 60_000;

export interface OpenNotasSimulatorRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

export interface OpenNotasSimulator {
  url: string;
  readonly requests: readonly OpenNotasSimulatorRequest[];
  /** Documentos/DPS que chegaram à "autoridade" (v1 + v2; recusas antes de transmitir não contam). */
  readonly transmissions: number;
  /** Avisos assinados que o simulador gerou (e entregou, se houver URL de loopback). */
  readonly notices: readonly AvisoSimulado[];
  /** Próxima resposta de qualquer rota que comece com `prefix` (padrão `/v1/emissoes`, como no D3). */
  respondNext(status: number, body: unknown, prefix?: string, headers?: Record<string, string>): void;
  /** Avança (ou volta) o relógio dos documentos — só para testar prazo de evento. */
  advanceClock(ms: number): void;
  /**
   * F4-E5: aplica a regra de teste (`REJ`, `CONTING`, `AMBIGUO`, `PERDIDO`…) a esta referência do contrato v2, como se fosse
   * o sufixo dela (a referência da D4 é determinística; o teste do serviço não escolhe o final).
   */
  forceRule(reference: string, rule: RegraTeste): void;
  /**
   * F4-FIX-O15 (ONB-T29): liga/desliga "RNTRC do transportador no cofre" do estabelecimento deste CNPJ no tenant dono dele —
   * FIX-O16: o CNPJ COMPLETO do tenant (ou um que ele já declara), não a raiz — só para o teste mostrar o caminho sem a
   * declaração. CNPJ de ninguém = erro. Não muda rota do contrato v2.
   */
  setRntrcConfigured(cnpj: string, configured: boolean): void;
  /** F7-ON-AUTO: contas criadas pela credencial do consumidor e os cenários de resposta perdida. */
  readonly consumidor: ConsumidorSimulado;
  /** F7-ON-AUTO: o CNPJ que a conta passa a ter quando o certificado A1 chega (o simulador não abre o PFX). */
  setAccountCnpj(slug: string, cnpj: string): void;
  close(): Promise<void>;
}

export interface OpenNotasSimulatorOptions {
  port?: number;
  host?: string;
  /** `dcePapeis` (F4-M9, ONB-181): papéis credenciados da DC-e que `/v2/capacidades` declara para o tenant. */
  /** `rntrcConfigurado` (F4-FIX-O15, ONB-T29): CNPJs dos estabelecimentos com o RNTRC do transportador no cofre do serviço. */
  tenants?: Array<{ apiKey: string; cnpj: string; name?: string; dcePapeis?: readonly string[]; rntrcConfigurado?: readonly string[] }>;
  /** Atraso do cenário ...LENTO (padrão 20 s). */
  slowDelayMs?: number;
  /** Segredo do aviso (ONB-060); sem segredo, o simulador não gera aviso. */
  webhookSecret?: string;
  /** URL de entrega do aviso (só loopback). */
  webhookUrl?: string;
  /** F7-ON-AUTO: credencial do consumidor (`/v1/consumidor/*`); sem ela, a rota responde 401. */
  consumerKey?: string;
  /**
   * F7-ON-AUTO: a autoridade conta o número por CNPJ, modelo e série, não por conta. Com isto, duas contas do mesmo CNPJ na mesma série colidem
   * (cStat 539), como na SEFAZ.
   */
  sharedAuthority?: boolean;
}

export async function startOpenNotasSimulator(options: OpenNotasSimulatorOptions = {}): Promise<OpenNotasSimulator> {
  const host = options.host ?? '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('OPEN_NOTAS_SIMULATOR_REQUIRES_LOOPBACK');
  const slowDelayMs = Math.min(Math.max(options.slowDelayMs ?? 20_000, 0), MAX_DELAY_MS);
  const tenants = new Map<string, TenantSimulado>();
  for (const tenant of options.tenants ?? [{ apiKey: OPEN_NOTAS_SIM_DEFAULT_API_KEY, cnpj: OPEN_NOTAS_SIM_DEFAULT_CNPJ }]) {
    tenants.set(tenant.apiKey, { apiKey: tenant.apiKey, cnpj: tenant.cnpj.toUpperCase(), name: tenant.name ?? 'Empresa SINTETICO', id: randomUUID(), nextNumber: 1,
      rntrcConfigurado: new Set((tenant.rntrcConfigurado ?? []).map((cnpj) => cnpj.toUpperCase())),
      ...(tenant.dcePapeis ? { dcePapeis: Object.freeze([...tenant.dcePapeis]) } : {}) });
  }
  const consumidor = criarRotasConsumidor({ chave: options.consumerKey ?? null, tenants });
  const requests: OpenNotasSimulatorRequest[] = [];
  const notices: AvisoSimulado[] = [];
  const startedAt = Date.now();
  const contador = { transmissions: 0 };
  let clockOffset = 0;
  let nextOverride: { status: number; body: unknown; prefix: string; headers: Record<string, string> } | null = null;

  const v1 = criarRotasV1({ slowDelayMs, startedAt, contador });
  const regrasForcadas = new Map<string, RegraTeste>();
  const v2 = criarRotasV2({
    slowDelayMs, contador, agora: () => Date.now() + clockOffset, segredoAviso: options.webhookSecret ?? null, urlAviso: options.webhookUrl ?? null, avisos: notices,
    regrasForcadas, autoridadeCompartilhada: options.sharedAuthority === true,
  });

  const handle = (request: IncomingMessage, response: ServerResponse, rawBody: Buffer): void => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[name] = value;
    let body: unknown = null;
    let rawBodyInvalid = false;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        body = undefined;
        rawBodyInvalid = true;
      }
    }
    // FIX-O2: `requests` guarda a chave só como rótulo redigido; a checagem abaixo usa o cabeçalho original.
    requests.push({ method: request.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), headers: redactSimulatorHeaders(headers), body });
    const method = request.method ?? 'GET';
    const path = url.pathname;

    if (method === 'GET' && (path === '/v1/health' || path === '/health')) return sendJson(response, 200, v1.health());
    if (method === 'GET' && path === '/v2/version') return sendJson(response, 200, versaoV2());

    const apiKey = headers['x-api-key'];
    if (nextOverride && path === '/v1/consumidor/tenants' && path.startsWith(nextOverride.prefix)) {
      const forced = nextOverride;
      nextOverride = null;
      return sendJson(response, forced.status, forced.body);
    }
    if (consumidor.consumidor({ chave: apiKey, method, path, body, request, response })) return undefined;
    const tenant = apiKey ? tenants.get(apiKey) : undefined;
    const isV2 = path.startsWith('/v2/');
    if (!apiKey) return sendJson(response, 401, isV2 ? problema(401, 'CREDENCIAL_AUSENTE', 'header X-API-Key ausente') : problemV1(401, 'header X-API-Key ausente — ver docs/integrations/README.md'));
    if (!tenant) return sendJson(response, 401, isV2 ? problema(401, 'CREDENCIAL_INVALIDA', 'credencial inválida') : problemV1(401, 'credencial inválida — ver docs/integrations/README.md'));

    if (nextOverride && path.startsWith(nextOverride.prefix)) {
      const forced = nextOverride;
      nextOverride = null;
      if (Object.keys(forced.headers).length > 0) {
        const bytes = Buffer.from(typeof forced.body === 'string' ? forced.body : JSON.stringify(forced.body));
        response.writeHead(forced.status, { ...forced.headers, 'content-length': bytes.length });
        response.end(bytes);
        return undefined;
      }
      return sendJson(response, forced.status, forced.body);
    }

    if (consumidor.tenant({ tenant, method, path, url, body, request, response })) return undefined;
    if (path.startsWith('/v1/')) {
      if (v1.handle({ tenant, method, path, url, headers, body, rawBody, request, response })) return undefined;
      return sendJson(response, 404, problemV1(404, 'Not Found'));
    }
    if (isV2) {
      if (v2.handle({ tenant, method, path, url, headers, body, rawBodyInvalid, request, response })) return undefined;
      return sendJson(response, 404, problema(404, 'ROTA_INEXISTENTE', `rota ${method} ${path} não existe no contrato v2`));
    }
    return sendJson(response, 404, problemV1(404, 'Not Found'));
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES && !aborted) {
        aborted = true;
        sendJson(response, 413, problemV1(413, 'corpo grande demais'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!aborted) handle(request, response, Buffer.concat(chunks));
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
    notices,
    get transmissions() {
      return contador.transmissions;
    },
    respondNext(status: number, body: unknown, prefix = '/v1/emissoes', headers: Record<string, string> = {}) {
      nextOverride = { status, body, prefix, headers };
    },
    advanceClock(ms: number) {
      clockOffset += ms;
    },
    forceRule(reference: string, rule: RegraTeste) {
      if (!(REGRAS_TESTE as readonly string[]).includes(rule)) throw new Error(`OPEN_NOTAS_SIMULATOR_UNKNOWN_RULE:${String(rule)}`);
      regrasForcadas.set(reference, rule);
    },
    setRntrcConfigured(cnpj: string, configured: boolean) {
      const normalized = cnpj.toUpperCase();
      // FIX-O16 (6): casa o CNPJ COMPLETO (o do tenant ou um que ele já declara), nunca a raiz: outro tenant da mesma raiz não muda.
      const owners = [...tenants.values()].filter((tenant) => tenant.cnpj.toUpperCase() === normalized || tenant.rntrcConfigurado.has(normalized));
      if (owners.length === 0) throw new Error('OPEN_NOTAS_SIMULATOR_UNKNOWN_CNPJ');
      for (const tenant of owners) {
        if (configured) tenant.rntrcConfigurado.add(normalized);
        else tenant.rntrcConfigurado.delete(normalized);
      }
    },
    consumidor: consumidor.controle,
    setAccountCnpj(slug: string, cnpj: string) {
      const conta = consumidor.controle.contas.find((item) => item.slug === slug);
      if (!conta) throw new Error('OPEN_NOTAS_SIMULATOR_UNKNOWN_SLUG');
      conta.tenant.cnpj = cnpj.toUpperCase();
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

/** Sobe pela linha de comando (usado também pelo atalho `nfse-nacional-simulador.ts`). */
export async function runOpenNotasSimulatorCli(argv: readonly string[], label = 'open_notas_br (contrato v2 + v1)'): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  const flag = argv.indexOf('--port');
  const port = Number(flag >= 0 ? argv[flag + 1] : process.env.OPEN_NOTAS_SIMULATOR_PORT ?? process.env.NFSE_NACIONAL_SIMULATOR_PORT ?? String(OPEN_NOTAS_SIM_PORT));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('porta do simulador inválida (use --port 4680)');
  const simulator = await startOpenNotasSimulator({ port, consumerKey: process.env.OPEN_NOTAS_SIM_CONSUMER_KEY ?? OPEN_NOTAS_SIM_DEFAULT_CONSUMER_KEY, ...(process.env.OPEN_NOTAS_SIM_WEBHOOK_SECRET ? { webhookSecret: process.env.OPEN_NOTAS_SIM_WEBHOOK_SECRET } : {}) });
  process.stdout.write(`Simulador ${label} em ${simulator.url} — dados SINTÉTICOS, sem valor fiscal; use OPEN_NOTAS_BR_MODE=simulador OPEN_NOTAS_BR_BASE_URL=${simulator.url} e a chave ${OPEN_NOTAS_SIM_DEFAULT_API_KEY}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) await runOpenNotasSimulatorCli(process.argv);
