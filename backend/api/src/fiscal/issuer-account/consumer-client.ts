/**
 * F7-ON-AUTO (DEC-79): as chamadas ao emissor próprio para preparar a conta de cada empresa. Só rotas publicadas no contrato dele:
 *
 *   POST /v1/consumidor/tenants        cria a conta (credencial do DZ23, escopo `tenants`)
 *   GET  /v1/consumidor/tenants        confere se a conta já existe (escopo `leitura`)
 *   POST /v1/me/rotacionar-chave       dá à chave da empresa os escopos de emissão (chave da empresa)
 *   POST /v1/me/webhook                endereço e segredo do aviso (chave da empresa)
 *   GET  /v1/me                         confere se a chave da empresa ainda vale (chave da empresa)
 *   GET  /v2/preflight                 o que falta para a produção (chave da empresa; só leitura)
 *
 * ENCAIXE ÚNICO do que o emissor ainda vai publicar: a criação repetível entra em `createAccount` e a leitura nova da produção em
 * `readProduction`. Nada aqui chama rota que não existe.
 *
 * Nenhum erro leva chave, endereço nem corpo da resposta: só o código (`IssuerSetupError`).
 */
import { OPEN_NOTAS_SIMULATOR_DEFAULT_URL, normalizeOpenNotasBaseUrl, resolveOpenNotasMode, type OpenNotasMode } from '../providers/open-notas/open-notas.config.js';
import { IssuerSetupError, type IssuerProductionReading } from './issuer-account.types.js';

/** Leitura: prazo curto, porque o worker anda uma empresa por vez. */
const READ_TIMEOUT_MS = 4_000;
/** Escrita: a resposta traz a chave uma única vez; desistir cedo demais a perderia. */
const WRITE_TIMEOUT_MS = 10_000;
/** A lista de contas do consumidor não é paginada pelo emissor. */
const MAX_BYTES = 8 * 1024 * 1024;
/** `producao` na chave não libera nada: o emissor ainda exige a liberação dele, e o DZ23 a confirmação da pessoa. */
export const ISSUER_KEY_SCOPES = ['leitura', 'emissao', 'eventos', 'recebidos', 'producao'] as const;
export const ISSUER_PRODUCTION_MODELS = ['nfe', 'nfce', 'nfse'] as const;

export interface IssuerConsumerClient {
  createAccount(input: { slug: string; name: string }): Promise<{ accountId: string; apiKey: string }>;
  /** `owned`: a conta é do DZ23. `null`: o nome não aparece para o DZ23. */
  findAccount(slug: string): Promise<{ accountId: string; owned: boolean } | null>;
  grantScopes(apiKey: string): Promise<{ apiKey: string }>;
  /** A chave ainda vale? `CREDENCIAL_RECUSADA` ou `SEM_PERMISSAO` (conta suspensa) quando não. */
  checkKey(apiKey: string): Promise<void>;
  configureNotices(apiKey: string, url: string): Promise<{ secret: string }>;
  readProduction(apiKey: string, company: { cnpj: string; uf: string | null; cityIbge: string | null }): Promise<IssuerProductionReading>;
}

export interface IssuerClientEnv {
  NODE_ENV: string;
  OPEN_NOTAS_BR_MODE?: OpenNotasMode | undefined;
  OPEN_NOTAS_BR_BASE_URL?: string | undefined;
  OPEN_NOTAS_BR_CONSUMER_KEY?: string | undefined;
}

export function issuerEnabled(env: Pick<IssuerClientEnv, 'NODE_ENV' | 'OPEN_NOTAS_BR_MODE'>): boolean {
  return resolveOpenNotasMode(env) !== 'none';
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const ID = /^[A-Za-z0-9-]{1,64}$/u;
const SECRET = /^[\x21-\x7e]{16,512}$/u;

function textOf(body: Json, field: string, pattern: RegExp): string {
  const value = body[field];
  if (typeof value !== 'string' || !pattern.test(value)) throw new IssuerSetupError('RESPOSTA_INVALIDA');
  return value;
}

async function readLimited(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new IssuerSetupError('RESPOSTA_INVALIDA');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** `null` quando o emissor está desligado neste servidor. Sem a credencial do DZ23, as rotas do consumidor falham com `SERVIDOR_SEM_CHAVE`. */
export function createIssuerConsumerClient(env: IssuerClientEnv, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): IssuerConsumerClient | null {
  const mode = resolveOpenNotasMode(env);
  if (mode === 'none') return null;
  const base = normalizeOpenNotasBaseUrl(env.OPEN_NOTAS_BR_BASE_URL ?? OPEN_NOTAS_SIMULATOR_DEFAULT_URL, mode === 'simulador' ? 'loopback' : 'private_or_tls');
  const fetchImpl = options.fetch ?? fetch;

  async function call(key: string, method: 'GET' | 'POST', path: string, body?: Json): Promise<{ status: number; body: unknown }> {
    let status: number;
    let bytes: Buffer;
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? (method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS)),
        headers: { accept: 'application/json', 'x-api-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      status = response.status;
      bytes = await readLimited(response);
    } catch (error) {
      // Sem a causa: ela pode trazer o endereço. O pedido pode ter chegado; quem chama confere antes de criar de novo.
      throw error instanceof IssuerSetupError ? error : new IssuerSetupError('MOTOR_FORA_DO_AR');
    }
    if (status === 401) throw new IssuerSetupError('CREDENCIAL_RECUSADA');
    if (status === 403) throw new IssuerSetupError('SEM_PERMISSAO');
    if (status === 429) throw new IssuerSetupError('MOTOR_OCUPADO');
    if (status >= 500) throw new IssuerSetupError('MOTOR_FORA_DO_AR');
    if (status === 409) throw new IssuerSetupError('CONTA_JA_EXISTE');
    if (status < 200 || status > 299) throw new IssuerSetupError('PEDIDO_RECUSADO');
    try {
      return { status, body: JSON.parse(bytes.toString('utf8')) as unknown };
    } catch {
      throw new IssuerSetupError('RESPOSTA_INVALIDA');
    }
  }

  const consumerKey = (): string => {
    const key = env.OPEN_NOTAS_BR_CONSUMER_KEY?.trim();
    if (!key) throw new IssuerSetupError('SERVIDOR_SEM_CHAVE');
    return key;
  };
  const objectOf = (value: unknown): Json => {
    if (!isRecord(value)) throw new IssuerSetupError('RESPOSTA_INVALIDA');
    return value;
  };

  return {
    async createAccount({ slug, name }) {
      const body = objectOf((await call(consumerKey(), 'POST', '/v1/consumidor/tenants', { slug, nome: name })).body);
      if (body.slug !== slug) throw new IssuerSetupError('RESPOSTA_INVALIDA');
      return { accountId: textOf(body, 'id', ID), apiKey: textOf(body, 'api_key', SECRET) };
    },
    async findAccount(slug) {
      const { body } = await call(consumerKey(), 'GET', '/v1/consumidor/tenants');
      if (!Array.isArray(body)) throw new IssuerSetupError('RESPOSTA_INVALIDA');
      const found = body.filter(isRecord).find((item) => item.slug === slug);
      return found ? { accountId: textOf(found, 'id', ID), owned: found.relacao === 'dono' } : null;
    },
    async grantScopes(apiKey) {
      const body = objectOf((await call(apiKey, 'POST', '/v1/me/rotacionar-chave', { escopos: [...ISSUER_KEY_SCOPES] })).body);
      return { apiKey: textOf(body, 'api_key', SECRET) };
    },
    async checkKey(apiKey) {
      await call(apiKey, 'GET', '/v1/me');
    },
    async configureNotices(apiKey, url) {
      // Sempre com segredo novo: o anterior pode ter se perdido no caminho (o emissor não o mostra de novo).
      const body = objectOf((await call(apiKey, 'POST', '/v1/me/webhook', { url, rotacionar_segredo: true })).body);
      return { secret: textOf(body, 'segredo', SECRET) };
    },
    async readProduction(apiKey, company) {
      const reading: IssuerProductionReading = { released: [], missing: [] };
      for (const model of ISSUER_PRODUCTION_MODELS) {
        if (model === 'nfse' ? !company.cityIbge : !company.uf) continue;
        const query = new URLSearchParams({ modelo: model, ambiente: 'producao', cnpj: company.cnpj,
          ...(company.uf ? { uf: company.uf } : {}), ...(model === 'nfse' && company.cityIbge ? { municipio: company.cityIbge } : {}) });
        let body: Json;
        try {
          body = objectOf((await call(apiKey, 'GET', `/v2/preflight?${query.toString()}`)).body);
        } catch (error) {
          // O emissor não aceita conferir (ainda sem certificado, por exemplo): o tipo segue aguardando liberação.
          if (error instanceof IssuerSetupError && error.code === 'PEDIDO_RECUSADO') continue;
          throw error;
        }
        if (body.modelo !== model || body.ambiente !== 'producao' || !Array.isArray(body.itens)) throw new IssuerSetupError('RESPOSTA_INVALIDA');
        const blocking = body.itens.filter(isRecord).filter((item) => item.bloqueia === true);
        if (body.pronto === true && blocking.length === 0) reading.released.push(model);
        for (const item of blocking) {
          if (typeof item.item === 'string' && /^[a-z_]{2,40}$/u.test(item.item) && !reading.missing.includes(item.item)) reading.missing.push(item.item);
        }
      }
      return reading;
    },
  };
}
