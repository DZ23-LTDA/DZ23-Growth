/**
 * F2-B5: adaptador da consulta de crédito da Serasa Experian (API REST "Relatório Avançado PF/PJ").
 *
 * Contrato público conferido em 2026-12-01 no portal do desenvolvedor (sem cadastro):
 *   https://developer.serasaexperian.com.br/api/relatorio-avancado-pj  (versão 1.13, 02/09/2024)
 *   https://developer.serasaexperian.com.br/api/relatorio-avancado-pf
 *   (resumo e trechos em evidencias/F02/B5/00-contrato-serasa-publico.txt)
 *
 *   Token:  POST {base}/security/iam/v1/client-identities/login
 *           Authorization: Basic <credencial IAM fornecida pela Serasa>, Content-Type: application/json
 *           → accessToken, tokenType ("Bearer"), expiresIn (uma hora), scope
 *   PF:     GET  {base}/credit-services/person-information-report/v1/creditreport?reportName=<relatório>
 *   PJ:     GET  {base}/credit-services/business-information-report/v1/reports?reportName=<relatório>
 *           Authorization: Bearer <token>, X-Document-Id: <CPF 11 | CNPJ 14>
 *   Erros:  400, 401 Authorization Failed, 404 [DOCUMENT_NOT_FOUND], 412 [INVALID-REQUEST] /
 *           [USER-NOT-AUTHORIZED], 429, 500; corpo [{ "code": "412", "message": "..." }]
 *   Blocos: anotações negativas pefin, refin, collectionRecords (dívida vencida), check (cheque sem
 *           fundo), notary (protesto), judgementFilings (ação judicial) e bankrupts (falência), cada um
 *           com `summary { count, balance }`; score com `score` (0–1000).
 *
 * O QUE A DOCUMENTAÇÃO PÚBLICA NÃO MOSTRA EM TEXTO (só em imagens/sandbox) — BLOCKED, aguardando
 * credencial/sandbox: o caminho exato dos blocos dentro do JSON da resposta. A suposição está num
 * lugar só (`SERASA_REPORT_PATHS`) e o simulador responde nela; o teste de contrato roda contra o
 * sandbox real quando SERASA_SANDBOX_URL existir. Se a resposta não trouxer os blocos esperados, o
 * adaptador FALHA FECHADO (CREDIT_PROVIDER_INVALID_RESPONSE): dado que falta nunca vira "aprovar".
 * O protocolo da consulta é do DZ23 (a documentação não publica um número de protocolo).
 *
 * Rede: `public` (produção) sai por `fetchPinnedPublicUrl` (só https, só endereço público);
 * `loopback` (simulador local, nunca em produção — o env recusa) só fala com 127.0.0.1/localhost/::1.
 * Prazo: 10 s para a consulta inteira (token + relatório). Dinheiro em centavos inteiros (toCents).
 */
import { randomUUID } from 'node:crypto';

import { MoneyError, toCents } from '../../../shared/src/money.js';
import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';
import { CreditProviderError, assessCredit } from './credit-check.port.js';

import type { CreditCheckProvider, CreditDocument, CreditProviderId, CreditReport } from './credit-check.port.js';

export const SERASA_DEFAULT_BASE_URL = 'https://api.serasaexperian.com.br';
export const SERASA_TIMEOUT_MS = 10_000;
export const SERASA_LOGIN_PATH = '/security/iam/v1/client-identities/login';
export const SERASA_REPORT_ENDPOINTS: Readonly<Record<CreditDocument['kind'], { path: string; reportName: string }>> = Object.freeze({
  cpf: { path: '/credit-services/person-information-report/v1/creditreport', reportName: 'RELATORIO_AVANCADO_TOP_SCORE_PF' },
  cnpj: { path: '/credit-services/business-information-report/v1/reports', reportName: 'RELATORIO_AVANCADO_TOP_SCORE_PJ' },
});

/**
 * SUPOSIÇÃO (BLOCKED até o sandbox): onde ficam os blocos documentados dentro do JSON. Nomes dos
 * blocos e de `summary.count/balance` e `score` vêm da documentação; o caminho até eles não.
 */
export const SERASA_REPORT_PATHS = Object.freeze({
  report: ['reports', 0] as const,
  negativeData: ['negativeData'] as const,
  facts: ['facts'] as const,
  score: ['score', 'score'] as const,
  /** Somam em "negativações". */
  negativeBlocks: ['pefin', 'refin', 'collectionRecords', 'check'] as const,
  protestBlock: 'notary',
  lawsuitBlock: 'judgementFilings',
  bankruptcyBlock: 'bankrupts',
});

/** Relatório grande (sócios, consultas, anotações): 2 MB cobre com folga. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Renova o token um minuto antes de vencer. */
const TOKEN_SAFETY_MS = 60_000;
const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;

export type SerasaNetwork = 'public' | 'loopback';

export interface SerasaAdapterOptions {
  baseUrl?: string;
  network: SerasaNetwork;
  clientId: string;
  clientSecret: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

function isLoopbackHost(url: URL): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

const authError = () => new CreditProviderError('CREDIT_PROVIDER_AUTH', 'A Serasa recusou a credencial do DZ23. Nada foi cobrado; peça ao administrador para conferir a credencial em Configurações > Integrações.', 502);
const timeoutError = () => new CreditProviderError('CREDIT_PROVIDER_TIMEOUT', 'A Serasa não respondeu em 10 segundos. Nada foi gravado; tente de novo em alguns minutos.', 504);
const unavailableError = () => new CreditProviderError('CREDIT_PROVIDER_UNAVAILABLE', 'A consulta de crédito da Serasa está fora do ar agora. Nada foi gravado; tente de novo mais tarde.', 503);
const rateLimitedError = () => new CreditProviderError('CREDIT_PROVIDER_RATE_LIMITED', 'A Serasa pediu para esperar antes de novas consultas. Tente de novo em alguns minutos.', 503);
const rejectedError = () => new CreditProviderError('CREDIT_PROVIDER_REJECTED', 'A Serasa recusou o pedido (documento ou contrato não autorizado). Confira o CPF/CNPJ da pessoa; se estiver certo, avise o administrador.', 422);
const notFoundError = () => new CreditProviderError('CREDIT_DOCUMENT_NOT_FOUND', 'A Serasa não tem registro deste CPF/CNPJ. Confira o documento no cadastro da pessoa.', 422);
const invalidResponseError = () => new CreditProviderError('CREDIT_PROVIDER_INVALID_RESPONSE', 'A Serasa devolveu um relatório em formato inesperado. Nada foi gravado; avise o suporte do DZ23.', 502);

class ResponseTooLargeError extends Error {}

async function readBodyWithLimit(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function at(value: unknown, path: readonly (string | number)[]): unknown {
  let current = value;
  for (const step of path) {
    if (typeof step === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[step];
    } else {
      if (!isRecord(current)) return undefined;
      current = current[step];
    }
  }
  return current;
}

/** Campo pelo nome sem diferenciar maiúsculas (a documentação grafa "Summary"/"summary", "Balance"/"balance"). */
function field(record: Record<string, unknown>, ...names: string[]): unknown {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const [key, value] of Object.entries(record)) if (wanted.has(key.toLowerCase())) return value;
  return undefined;
}

type Summary = { count: number; totalCents: number };

/** `{ summary: { count, balance } }` → contagem e centavos; formato fora do esperado → null. */
function summaryOf(block: unknown): Summary | null {
  if (!isRecord(block)) return null;
  const summary = field(block, 'summary');
  if (!isRecord(summary)) return null;
  const count = field(summary, 'count');
  const balance = field(summary, 'balance') ?? 0;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
  if (typeof balance !== 'number' || !Number.isFinite(balance) || balance < 0) return null;
  try {
    return { count, totalCents: toCents(balance) };
  } catch (error) {
    if (error instanceof MoneyError) return null;
    throw error;
  }
}

/**
 * Relatório da Serasa → `CreditReport` da porta. Exportado para o teste e para conferência no
 * sandbox. Lança CREDIT_PROVIDER_INVALID_RESPONSE se faltar bloco obrigatório (negativações e
 * protestos); ações judiciais, falência e score podem faltar (viram null e a regra não aprova).
 */
export function mapSerasaReport(body: unknown, meta: { provider: CreditProviderId; protocol: string; checkedAt: string }): CreditReport {
  const paths = SERASA_REPORT_PATHS;
  const report = at(body, paths.report);
  if (!isRecord(report)) throw invalidResponseError();
  const negativeData = at(report, paths.negativeData);
  if (!isRecord(negativeData)) throw invalidResponseError();

  let negativeCount = 0;
  let negativeCents = 0;
  for (const name of paths.negativeBlocks) {
    const summary = summaryOf(field(negativeData, name));
    if (!summary) throw invalidResponseError();
    negativeCount += summary.count;
    negativeCents += summary.totalCents;
  }
  const protests = summaryOf(field(negativeData, paths.protestBlock));
  if (!protests) throw invalidResponseError();

  const facts = at(report, paths.facts);
  const lawsuitBlock = isRecord(facts) ? field(facts, paths.lawsuitBlock) : undefined;
  const bankruptcyBlock = isRecord(facts) ? field(facts, paths.bankruptcyBlock) : undefined;
  const lawsuits = lawsuitBlock === undefined ? null : summaryOf(lawsuitBlock);
  const bankrupts = bankruptcyBlock === undefined ? null : summaryOf(bankruptcyBlock);
  if ((lawsuitBlock !== undefined && !lawsuits) || (bankruptcyBlock !== undefined && !bankrupts)) throw invalidResponseError();

  const rawScore = at(report, paths.score);
  let score: number | null = null;
  if (rawScore !== undefined && rawScore !== null) {
    if (typeof rawScore !== 'number' || !Number.isSafeInteger(rawScore) || rawScore < 0 || rawScore > 1000) throw invalidResponseError();
    score = rawScore;
  }

  const bankruptcy = bankrupts ? bankrupts.count > 0 : null;
  const assessment = assessCredit({
    score,
    negativeCount,
    protestCount: protests.count,
    lawsuitCount: lawsuits ? lawsuits.count : null,
    bankruptcy,
  });
  return {
    provider: meta.provider,
    protocol: meta.protocol,
    checkedAt: meta.checkedAt,
    score,
    riskBand: assessment.riskBand,
    negativeRecords: { count: negativeCount, totalCents: negativeCents },
    protests: { count: protests.count, totalCents: protests.totalCents },
    lawsuits: lawsuits ? { count: lawsuits.count } : null,
    bankruptcy,
    recommendation: assessment.recommendation,
  };
}

/** Documento no formato do cabeçalho X-Document-Id: CPF 11 dígitos; CNPJ 14 posições (aceita o alfanumérico). */
function documentHeader(document: CreditDocument): string {
  const value = document.value.replace(/[.\-/\s]/gu, '').toUpperCase();
  const valid = document.kind === 'cpf' ? /^\d{11}$/u.test(value) : /^[0-9A-Z]{12}\d{2}$/u.test(value);
  if (!valid) throw rejectedError();
  return value;
}

export class SerasaAdapter implements CreditCheckProvider {
  readonly id: CreditProviderId;
  private readonly baseUrl: string;
  private readonly network: SerasaNetwork;
  private readonly basic: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => Date;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(options: SerasaAdapterOptions) {
    const base = new URL(options.baseUrl ?? SERASA_DEFAULT_BASE_URL);
    if (options.network === 'public' && base.protocol !== 'https:') throw new Error('SERASA_BASE_URL_MUST_USE_HTTPS');
    if (options.network === 'loopback' && !isLoopbackHost(base)) throw new Error('SERASA_SIMULATOR_REQUIRES_LOOPBACK');
    if (base.username || base.password || base.search || base.hash) throw new Error('SERASA_BASE_URL_INVALID');
    if (!options.clientId || !options.clientSecret) throw new Error('SERASA_CREDENTIALS_REQUIRED');
    this.id = options.network === 'public' ? 'serasa' : 'simulador';
    this.baseUrl = base.toString().replace(/\/+$/u, '');
    this.network = options.network;
    this.basic = Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64');
    this.timeoutMs = options.timeoutMs ?? SERASA_TIMEOUT_MS;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? (() => new Date());
  }

  async check(input: { document: CreditDocument; purpose: 'concessao_credito' }): Promise<CreditReport> {
    if (input.purpose !== 'concessao_credito') throw rejectedError();
    const documentId = documentHeader(input.document);
    const endpoint = SERASA_REPORT_ENDPOINTS[input.document.kind];
    const url = new URL(`${this.baseUrl}${endpoint.path}`);
    url.searchParams.set('reportName', endpoint.reportName);

    // Um prazo só para a consulta inteira (token + relatório), valendo também na leitura do corpo.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const deadline = { signal: controller.signal, timedOut: () => timedOut };
      const cached = this.token !== null && this.token.expiresAt > this.now().getTime();
      let token = await this.accessToken(deadline);
      let response = await this.send(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, 'x-document-id': documentId, accept: 'application/json' } }, deadline);
      if (response.status === 401 && cached) {
        // Token guardado pode ter sido revogado: um novo login, uma nova tentativa (401 não é cobrado).
        await response.body?.cancel().catch(() => undefined);
        this.token = null;
        token = await this.accessToken(deadline);
        response = await this.send(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, 'x-document-id': documentId, accept: 'application/json' } }, deadline);
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        this.token = null;
        throw authError();
      }
      const raw = await this.readOk(response, deadline);
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        throw invalidResponseError();
      }
      return mapSerasaReport(body, { provider: this.id, protocol: `dz23-${randomUUID()}`, checkedAt: this.now().toISOString() });
    } finally {
      clearTimeout(timer);
    }
  }

  private async accessToken(deadline: Deadline): Promise<string> {
    const nowMs = this.now().getTime();
    if (this.token && this.token.expiresAt > nowMs) return this.token.value;
    const response = await this.send(new URL(`${this.baseUrl}${SERASA_LOGIN_PATH}`), {
      method: 'POST',
      headers: { authorization: `Basic ${this.basic}`, 'content-type': 'application/json', accept: 'application/json' },
    }, deadline);
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw authError();
    }
    const raw = await this.readOk(response, deadline);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw invalidResponseError();
    }
    if (!isRecord(parsed)) throw invalidResponseError();
    // A documentação grafa "AcessToken"/"TokenType"/"ExpiresIn"; aceita a grafia sem diferenciar maiúsculas.
    const value = field(parsed, 'accessToken', 'acessToken');
    const type = field(parsed, 'tokenType');
    if (typeof value !== 'string' || value.length === 0 || value.length > 8192) throw invalidResponseError();
    if (type !== undefined && (typeof type !== 'string' || type.toLowerCase() !== 'bearer')) throw invalidResponseError();
    const expiresIn = Number(field(parsed, 'expiresIn'));
    const ttlMs = Number.isFinite(expiresIn) && expiresIn > 0 ? Math.min(expiresIn * 1000, DEFAULT_TOKEN_TTL_MS) : DEFAULT_TOKEN_TTL_MS;
    this.token = { value, expiresAt: nowMs + Math.max(ttlMs - TOKEN_SAFETY_MS, 0) };
    return value;
  }

  private async send(url: URL, init: { method: 'GET' | 'POST'; headers: Record<string, string> }, deadline: Deadline): Promise<Response> {
    const request: RequestInit = { ...init, redirect: 'error', signal: deadline.signal };
    try {
      return this.network === 'public'
        ? await fetchPinnedPublicUrl(url, request, this.fetchImpl)
        : await (this.fetchImpl ?? globalThis.fetch)(url, request);
    } catch {
      if (deadline.timedOut()) throw timeoutError();
      throw unavailableError();
    }
  }

  /** 2xx → corpo (com limite); demais estados → erro da porta. */
  private async readOk(response: Response, deadline: Deadline): Promise<string> {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404) throw notFoundError();
      if (response.status === 400 || response.status === 412) throw rejectedError();
      if (response.status === 429) throw rateLimitedError();
      throw unavailableError();
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw invalidResponseError();
    }
    try {
      return await readBodyWithLimit(response);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw invalidResponseError();
      if (deadline.timedOut()) throw timeoutError();
      throw unavailableError();
    }
  }
}

type Deadline = { signal: AbortSignal; timedOut: () => boolean };
