/**
 * F4-D3: simulador LOCAL do `open_notas_br` (NFS-e Nacional), no MESMO contrato HTTP do `openapi.json`
 * do open_notas_br 0.7.0 (commit a8d5f96e, lido pelo GitHub em 10/12/2026; o clone local f501310 está
 * atrasado — PEND-43). Caminhos, campos, estados (`StatusFatura`) e formato de erro (problem+json com
 * `detail`; 502 com `tipo`/`mensagens`/`pode_ter_sido_processada`) são os de lá:
 *
 *   GET  /v1/health  /health                     saúde (sem chave)
 *   GET  /v1/me                                  o tenant da chave
 *   GET  /v1/me/certificados                     o A1 ativo do tenant (metadados; FIX-O2)
 *   POST /v1/emissoes                            Idempotency-Key (ou idempotency_key no corpo)
 *        201 nova · 200 já processada · 409 mesma chave e outro corpo · 422 recusa antes de transmitir
 *        502 erro da SEFIN
 *   GET  /v1/emissoes?limite&deslocamento        lista do tenant (mais recentes primeiro)
 *   GET  /v1/emissoes/{id}                       detalhe com `xml_autorizado`
 *   POST /v1/emissoes/{id}/reconciliar           fatura em `processing`: pergunta à "SEFIN" pela DPS
 *   POST /v1/emissoes/{id}/cancelamento          { c_motivo 1|2|9, x_motivo 15–255 }
 *   GET  /v1/emissoes/cancelamento/motivos
 *   POST /v1/emissoes/{id}/eventos               eventos do catálogo (101101 tem rota própria)
 *   GET  /v1/emissoes/{id}/danfse                PDF com a faixa "SIMULAÇÃO — SEM VALOR FISCAL"
 *
 * Cenários pelo FINAL da Idempotency-Key (a referência do DZ23):
 *   ...AMBIGUO  502 `ambiguo` (pode ter sido processada): a "SEFIN" gerou a nota, a fatura fica em
 *               `processing` até a reconciliação
 *   ...REJ      502 `rejeicao` (código E0312 SINTÉTICO) → fatura `rejected`
 *   ...INDISP   502 `indisponivel` → fatura `error` (não processada)
 *   ...QUEDA    autoriza e derruba a conexão sem responder (o pedido chegou)
 *   ...LENTO    autoriza e responde só depois de `slowDelayMs` (padrão 20 s)
 * Município de incidência: `NFSE_SIM_MUNICIPIO_ADERENTE` emite; `NFSE_SIM_MUNICIPIO_NAO_ADERENTE` é
 * bloqueado ANTES de transmitir (como `app/nfse/roteamento.py`); outro → 422 sem configuração fiscal.
 *
 * Chave de acesso no formato oficial `TSChaveNFSe` (XSD v1.02), com o CNPJ do tenant; o DV é SINTÉTICO.
 * XML com `tpAmb` 2 e a marca `SIMULADOR-DZ23`. Tudo SINTÉTICO, sem valor fiscal. Escuta só em loopback.
 * Nunca em produção (o env recusa OPEN_NOTAS_BR_MODE=simulador com NODE_ENV=production).
 *
 * Uso: npm --prefix backend run simulador:nfse-nacional  (porta 4680 ou --port), depois
 * OPEN_NOTAS_BR_MODE=simulador OPEN_NOTAS_BR_BASE_URL=http://127.0.0.1:4680 no backend de desenvolvimento,
 * com a chave `NFSE_SIM_DEFAULT_API_KEY` na conexão `open_notas_br` da empresa de teste.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { redactSimulatorHeaders } from './redigir-cabecalhos.js';

export const NFSE_SIM_DEFAULT_API_KEY = 'onb-SINTETICO-simulador-dz23-0001';
/** CNPJ SINTÉTICO válido do tenant padrão. */
export const NFSE_SIM_DEFAULT_CNPJ = '11222333000181';
/** Códigos SINTÉTICOS (faixa 99xxxxx, inexistente no IBGE) para não sugerir fato sobre município real. */
export const NFSE_SIM_MUNICIPIO_ADERENTE = '9900001';
export const NFSE_SIM_MUNICIPIO_NAO_ADERENTE = '9900002';
const SIM_VERSION = '0.7.0-simulador-dz23';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_DELAY_MS = 60_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CANCEL_REASONS: Readonly<Record<string, string>> = Object.freeze({ 1: 'Erro na Emissão', 2: 'Serviço não Prestado', 9: 'Outros' });

type Status = 'pending' | 'processing' | 'authorized' | 'rejected' | 'error' | 'cancelled';

interface Tenant {
  apiKey: string;
  cnpj: string;
  name: string;
  id: string;
  nextNumber: number;
}

interface Invoice {
  id: string;
  seq: number;
  tenant: Tenant;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: Status;
  valor: string;
  ambiente: 'homologacao' | 'producao';
  erro: string | null;
  /** Nota gerada na "SEFIN" (pode existir com a fatura ainda em `processing`). */
  sefinNote: { chave: string; number: number; documentId: string; issuedAt: string; xml: string } | null;
  cancelledAt: string | null;
  events: Array<{ codigo: string; at: string }>;
}

export type NfseSimulatorRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
};

export interface NfseNacionalSimulator {
  url: string;
  readonly requests: readonly NfseSimulatorRequest[];
  /** Quantas DPS chegaram à "SEFIN" (o bloqueio de município não aderente não conta). */
  readonly transmissions: number;
  /** Próxima resposta de qualquer rota /v1/emissoes* (só ela) com este estado e corpo. */
  respondNext(status: number, body: unknown): void;
  close(): Promise<void>;
}

function problem(status: number, detail: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const title: Record<number, string> = { 401: 'Não autenticado', 404: 'Não encontrado', 409: 'Conflito', 422: 'Dados inválidos', 502: 'Erro da SEFIN' };
  return {
    type: `https://opennotas.dev/errors/http-${status}`,
    title: title[status] ?? `Erro HTTP ${status}`,
    status,
    detail,
    origem: status === 502 ? 'SEFAZ' : 'CLIENTE',
    retryable: status === 502 || status === 503,
    ...extra,
  };
}

function send(response: ServerResponse, status: number, body: unknown, contentType = 'application/json; charset=utf-8'): void {
  const text = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const type = status >= 400 && contentType.startsWith('application/json') ? 'application/problem+json; charset=utf-8' : contentType;
  response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

/** DV SINTÉTICO (módulo 11 sobre o código de cada caractere − 48); o algoritmo oficial não foi publicado em texto. */
function syntheticCheckDigit(first49: string): string {
  let sum = 0;
  let weight = 2;
  for (let index = first49.length - 1; index >= 0; index -= 1) {
    sum += (first49.charCodeAt(index) - 48) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return String(remainder < 2 ? 0 : 11 - remainder);
}

function randomAlnum(length: number): string {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let out = '';
  for (let index = 0; index < length; index += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

/** Cód.Mun.(7) + Amb.Ger.(1) + Tipo Inscr.(1) + CNPJ(14) + nNFSe(13) + AAMM(4) + Série DPS(5) + aleatório(4) + DV(1). */
function accessKey(municipio: string, cnpj: string, number: number, competence: string): string {
  const yymm = `${competence.slice(2, 4)}${competence.slice(5, 7)}`;
  const first49 = `${municipio}22${cnpj}${String(number).padStart(13, '0')}${yymm}00001${randomAlnum(4)}`;
  return `${first49}${syntheticCheckDigit(first49)}`;
}

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/gu, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char] ?? char);
}

function syntheticXml(invoice: Invoice, municipio: string, chave: string, number: number, issuedAt: string): string {
  const p = invoice.payload;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.02"><infNFSe Id="NFS${chave}">`,
    `<xLocEmi>SIMULADOR-DZ23</xLocEmi><nNFSe>${number}</nNFSe><cStat>100</cStat><dhProc>${issuedAt}</dhProc>`,
    `<DPS versao="1.02"><infDPS><tpAmb>2</tpAmb><dhEmi>${issuedAt}</dhEmi><cLocEmi>${escapeXml(municipio)}</cLocEmi>`,
    `<prest><CNPJ>${invoice.tenant.cnpj}</CNPJ></prest><serv><cServ><xDescServ>${escapeXml(String(p.descricao ?? ''))}</xDescServ></cServ></serv>`,
    `<valores><vServPrest><vServ>${escapeXml(invoice.valor)}</vServ></vServPrest></valores></infDPS></DPS>`,
    '<xOutInf>SIMULADOR-DZ23 SINTETICO - SEM VALOR FISCAL</xOutInf>',
    '</infNFSe></NFSe>',
  ].join('');
}

/** PDF de uma página, feito à mão (sem dependência), com a faixa de simulação em WinAnsi. */
function syntheticPdf(lines: string[]): Buffer {
  const winAnsi = (text: string) => text
    .replace(/[\\()]/gu, (char) => `\\${char}`)
    .replace(/Ç/gu, '\\307').replace(/Ã/gu, '\\303').replace(/—/gu, '\\227').replace(/ç/gu, '\\347').replace(/ã/gu, '\\343')
    .replace(/[^\x20-\x7E\\]/gu, '?');
  const content = ['BT', '/F1 12 Tf', '50 800 Td', '16 TL', ...lines.map((line) => `(${winAnsi(line)}) Tj T*`), 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const EMISSAO_FIELDS = new Set(['idempotency_key', 'valor', 'descricao', 'competencia', 'tomador_documento', 'tomador_nome', 'tomador_email', 'referencia_externa', 'origem', 'ambiente', 'municipio_ibge']);

/** Validação do `EmissaoIn` (extra="forbid"); devolve a lista de erros no formato do FastAPI. */
function validateEmissao(body: unknown): Array<{ loc: string[]; msg: string; type: string }> {
  const errors: Array<{ loc: string[]; msg: string; type: string }> = [];
  const add = (field: string, msg: string, type = 'value_error') => errors.push({ loc: ['body', field], msg, type });
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    add('body', 'Input should be a valid dictionary', 'dict_type');
    return errors;
  }
  const data = body as Record<string, unknown>;
  for (const key of Object.keys(data)) if (!EMISSAO_FIELDS.has(key)) add(key, 'Extra inputs are not permitted', 'extra_forbidden');
  const valor = data.valor;
  const valorText = typeof valor === 'number' ? String(valor) : typeof valor === 'string' ? valor : '';
  if (!/^\d{1,12}(\.\d{1,2})?$/u.test(valorText) || Number(valorText) <= 0) add('valor', 'Input should be greater than 0');
  if (typeof data.descricao !== 'string' || data.descricao.length < 1 || data.descricao.length > 2000) add('descricao', 'String should have 1 to 2000 characters');
  if (data.competencia !== undefined && data.competencia !== null && (typeof data.competencia !== 'string' || !/^\d{4}-\d{2}$/u.test(data.competencia))) add('competencia', "String should match pattern '^\\d{4}-\\d{2}$'");
  if (data.municipio_ibge !== undefined && data.municipio_ibge !== null && (typeof data.municipio_ibge !== 'string' || !/^\d{7}$/u.test(data.municipio_ibge))) add('municipio_ibge', "String should match pattern '^\\d{7}$'");
  if (data.origem !== undefined && !['api', 'dz23', 'brizu', 'batch', 'manual'].includes(String(data.origem))) add('origem', 'Input should be a valid OrigemFatura', 'enum');
  if (data.ambiente !== undefined && !['homologacao', 'producao'].includes(String(data.ambiente))) add('ambiente', 'Input should be a valid AmbienteFiscal', 'enum');
  if (data.tomador_documento !== undefined && data.tomador_documento !== null && (typeof data.tomador_documento !== 'string' || data.tomador_documento.length > 20)) add('tomador_documento', 'String should have at most 20 characters');
  if (data.tomador_nome !== undefined && data.tomador_nome !== null && (typeof data.tomador_nome !== 'string' || data.tomador_nome.length > 200)) add('tomador_nome', 'String should have at most 200 characters');
  if (data.tomador_email !== undefined && data.tomador_email !== null && (typeof data.tomador_email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(data.tomador_email))) add('tomador_email', 'value is not a valid email address');
  if (data.referencia_externa !== undefined && data.referencia_externa !== null && (typeof data.referencia_externa !== 'string' || data.referencia_externa.length > 255)) add('referencia_externa', 'String should have at most 255 characters');
  return errors;
}

export async function startNfseNacionalSimulator(options: {
  port?: number;
  host?: string;
  tenants?: Array<{ apiKey: string; cnpj: string; name?: string }>;
  /** Atraso do cenário ...LENTO (padrão 20 s). */
  slowDelayMs?: number;
} = {}): Promise<NfseNacionalSimulator> {
  const host = options.host ?? '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('NFSE_SIMULATOR_REQUIRES_LOOPBACK');
  const slowDelayMs = Math.min(Math.max(options.slowDelayMs ?? 20_000, 0), MAX_DELAY_MS);
  const tenants = new Map<string, Tenant>();
  for (const tenant of options.tenants ?? [{ apiKey: NFSE_SIM_DEFAULT_API_KEY, cnpj: NFSE_SIM_DEFAULT_CNPJ }]) {
    tenants.set(tenant.apiKey, { apiKey: tenant.apiKey, cnpj: tenant.cnpj.toUpperCase(), name: tenant.name ?? 'Empresa SINTETICO', id: randomUUID(), nextNumber: 1 });
  }
  const invoices = new Map<string, Invoice>();
  const requests: NfseSimulatorRequest[] = [];
  const startedAt = Date.now();
  let seq = 0;
  let transmissions = 0;
  let nextOverride: { status: number; body: unknown } | null = null;

  const out = (invoice: Invoice, alreadyExisted: boolean) => {
    const note = invoice.status === 'processing' ? null : invoice.sefinNote;
    return {
      invoice_id: invoice.id,
      status: invoice.status,
      valor: invoice.valor,
      idempotency_key: invoice.idempotencyKey,
      documento: note ? { id: note.documentId, tipo_documento: 'nfse', ambiente: invoice.ambiente, chave: note.chave, emitido_em: note.issuedAt, tem_xml_autorizado: true } : null,
      chave: note?.chave ?? null,
      erro: invoice.erro,
      ja_existia: alreadyExisted,
    };
  };

  const authorize = (invoice: Invoice, municipio: string) => {
    const issuedAt = new Date().toISOString();
    const number = invoice.tenant.nextNumber;
    invoice.tenant.nextNumber += 1;
    const chave = accessKey(municipio, invoice.tenant.cnpj, number, String(invoice.payload.competencia ?? issuedAt.slice(0, 7)));
    invoice.sefinNote = { chave, number, documentId: randomUUID(), issuedAt, xml: syntheticXml(invoice, municipio, chave, number, issuedAt) };
  };

  const sefinError = (tipo: string, resumo: string, mensagens: Array<{ codigo: string | null; descricao: string; complemento: string | null }>) => problem(502, `erro estruturado: tipo=${tipo}`, {
    tipo,
    resumo,
    http_status: tipo === 'ambiguo' ? null : 400,
    mensagens,
    pode_ter_sido_processada: tipo === 'ambiguo',
    transitorio: tipo === 'ambiguo' || tipo === 'indisponivel',
  });

  const handleEmit = (tenant: Tenant, headers: Record<string, string>, body: unknown, request: IncomingMessage, response: ServerResponse): void => {
    const errors = validateEmissao(body);
    if (errors.length > 0) return send(response, 422, problem(422, errors));
    const data = body as Record<string, unknown>;
    // FIX-O2: o simulador só existe como homologação (XML com tpAmb 2): pedido de produção é recusado, nunca simulado.
    if (data.ambiente === 'producao') {
      return send(response, 422, problem(422, 'o simulador SINTETICO só atende homologação (tpAmb 2); produção nunca é simulada'));
    }
    const key = headers['idempotency-key'] ?? (typeof data.idempotency_key === 'string' ? data.idempotency_key : '');
    if (!key) return send(response, 422, problem(422, 'informe a chave de idempotência no header `Idempotency-Key` (recomendado) ou no campo `idempotency_key` do body'));
    if (key.length < 8 || key.length > 128) return send(response, 422, problem(422, 'a chave de idempotência deve ter de 8 a 128 caracteres'));
    const payload = Object.fromEntries(Object.entries(data).filter(([field]) => field !== 'idempotency_key'));
    if (typeof payload.valor === 'number') payload.valor = String(payload.valor);

    const existing = [...invoices.values()].find((item) => item.tenant === tenant && item.idempotencyKey === key);
    if (existing) {
      if (JSON.stringify(existing.payload) !== JSON.stringify(payload)) {
        return send(response, 409, problem(409, 'esta `Idempotency-Key` já foi usada com um corpo diferente. Reenvio idêntico devolve a emissão original; para um documento novo, use outra chave.'));
      }
      return send(response, 200, out(existing, true));
    }

    seq += 1;
    const invoice: Invoice = {
      id: randomUUID(),
      seq,
      tenant,
      idempotencyKey: key,
      payload,
      status: 'pending',
      valor: Number(payload.valor).toFixed(2),
      ambiente: payload.ambiente === 'producao' ? 'producao' : 'homologacao',
      erro: null,
      sefinNote: null,
      cancelledAt: null,
      events: [],
    };
    invoices.set(invoice.id, invoice);

    const municipio = typeof payload.municipio_ibge === 'string' ? payload.municipio_ibge : NFSE_SIM_MUNICIPIO_ADERENTE;
    if (municipio === NFSE_SIM_MUNICIPIO_NAO_ADERENTE) {
      return send(response, 422, problem(422, `rota de emissão não permitida: município ${municipio} não aderente ao Emissor Nacional (parâmetro confirmado) e contribuinte fora da obrigação nacional; a emissão precisa ir pela integração MUNICIPAL. Pendência: emitir pelo provedor municipal (SINTETICO)`));
    }
    if (municipio !== NFSE_SIM_MUNICIPIO_ADERENTE) {
      return send(response, 422, problem(422, `configuração fiscal ausente para o município ${municipio} no ambiente ${invoice.ambiente} (SINTETICO)`));
    }

    const upper = key.toUpperCase();
    invoice.status = 'processing';
    transmissions += 1;
    if (upper.endsWith('REJ')) {
      invoice.status = 'rejected';
      invoice.erro = 'SEFIN recusou a DPS: [E0312] Serviço não administrado pelo município de incidência (SINTETICO) — confira a adesão do município';
      return send(response, 502, sefinError('rejeicao', 'SEFIN recusou a DPS', [{ codigo: 'E0312', descricao: 'Serviço não administrado pelo município de incidência (SINTETICO)', complemento: 'confira a adesão do município' }]));
    }
    if (upper.endsWith('INDISP')) {
      invoice.status = 'error';
      invoice.erro = 'SEFIN indisponível (SINTETICO)';
      return send(response, 502, sefinError('indisponivel', 'SEFIN indisponível (SINTETICO)', []));
    }
    authorize(invoice, municipio);
    if (upper.endsWith('AMBIGUO')) {
      // A "SEFIN" gerou a nota, mas a resposta se perdeu: a fatura fica em processing até reconciliar.
      return send(response, 502, sefinError('ambiguo', 'a conexão caiu antes da resposta — o documento pode ter sido gerado (SINTETICO)', []));
    }
    invoice.status = 'authorized';
    if (upper.endsWith('QUEDA')) {
      request.socket.destroy();
      return undefined;
    }
    if (upper.endsWith('LENTO') && slowDelayMs > 0) {
      const timer = setTimeout(() => send(response, 201, out(invoice, false)), slowDelayMs);
      response.on('close', () => clearTimeout(timer));
      return undefined;
    }
    return send(response, 201, out(invoice, false));
  };

  const handle = (request: IncomingMessage, response: ServerResponse, rawBody: Buffer): void => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[name] = value;
    let body: unknown = null;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        body = undefined;
      }
    }
    // FIX-O2: `requests` guarda a chave só como impressão digital; a checagem abaixo usa o cabeçalho original.
    requests.push({ method: request.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), headers: redactSimulatorHeaders(headers), body });
    const method = request.method ?? 'GET';
    const path = url.pathname;

    if (method === 'GET' && (path === '/v1/health' || path === '/health')) {
      return send(response, 200, {
        status: 'ok',
        versao: SIM_VERSION,
        ambiente: 'simulador',
        uptime_segundos: (Date.now() - startedAt) / 1000,
        nfse_adapter: 'simulador',
        worker: { ok: true, ultimo_batimento: new Date().toISOString(), detalhe: null },
        verificacoes: { banco: 'ok', redis: 'ok' },
      });
    }

    const apiKey = headers['x-api-key'];
    const tenant = apiKey ? tenants.get(apiKey) : undefined;
    if (!apiKey) return send(response, 401, problem(401, 'header X-API-Key ausente — ver docs/integrations/README.md'));
    if (!tenant) return send(response, 401, problem(401, 'credencial inválida — ver docs/integrations/README.md'));

    // FIX-O2: `GET /v1/me/certificados` (CertificadoOut do openapi 0.7.0): o A1 ativo do tenant, com o CNPJ dele.
    // Só metadados SINTETICOS (nunca PFX nem senha).
    if (method === 'GET' && path === '/v1/me/certificados') {
      return send(response, 200, [{
        id: tenant.id, apelido: 'A1 SINTETICO', cnpj: tenant.cnpj, subject_cn: `EMPRESA SINTETICO:${tenant.cnpj}`, emissor: 'AC SIMULADOR-DZ23',
        numero_serie: '00SINTETICO', valido_de: '2026-01-01T00:00:00Z', valido_ate: '2027-12-31T23:59:59Z', fingerprint_sha256: null,
        ativo: true, created_at: new Date(startedAt).toISOString(), dias_restantes: 365,
      }]);
    }

    if (method === 'GET' && path === '/v1/me') {
      return send(response, 200, { id: tenant.id, slug: 'empresa-sintetica', nome: tenant.name, status: 'ativo', email_contato: null, api_key_prefix: tenant.apiKey.slice(0, 8), webhook_url: null, created_at: new Date(startedAt).toISOString() });
    }

    if (path.startsWith('/v1/emissoes') && nextOverride) {
      const forced = nextOverride;
      nextOverride = null;
      return send(response, forced.status, forced.body);
    }

    if (path === '/v1/emissoes' && method === 'POST') {
      if (body === undefined) return send(response, 422, problem(422, [{ loc: ['body'], msg: 'JSON decode error', type: 'json_invalid' }]));
      return handleEmit(tenant, headers, body, request, response);
    }
    if (path === '/v1/emissoes' && method === 'GET') {
      const limit = Number(url.searchParams.get('limite') ?? '50');
      const offset = Number(url.searchParams.get('deslocamento') ?? '0');
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) {
        return send(response, 422, problem(422, [{ loc: ['query', 'limite'], msg: 'Input should be between 1 and 200', type: 'value_error' }]));
      }
      const list = [...invoices.values()].filter((item) => item.tenant === tenant).sort((a, b) => b.seq - a.seq).slice(offset, offset + limit);
      return send(response, 200, list.map((item) => out(item, false)));
    }
    if (path === '/v1/emissoes/cancelamento/motivos' && method === 'GET') return send(response, 200, CANCEL_REASONS);

    const match = /^\/v1\/emissoes\/([^/]+)(?:\/(reconciliar|cancelamento|eventos|danfse))?$/u.exec(path);
    if (!match) return send(response, 404, problem(404, 'Not Found'));
    const [, id, action] = match;
    if (!id || !UUID_PATTERN.test(id)) return send(response, 422, problem(422, [{ loc: ['path', 'invoice_id'], msg: 'Input should be a valid UUID', type: 'uuid_parsing' }]));
    const invoice = invoices.get(id.toLowerCase());
    if (!invoice || invoice.tenant !== tenant) return send(response, 404, problem(404, 'emissão não encontrada'));

    if (!action && method === 'GET') {
      const note = invoice.status === 'processing' ? null : invoice.sefinNote;
      return send(response, 200, { ...out(invoice, false), xml_autorizado: note?.xml ?? null });
    }
    if (action === 'reconciliar' && method === 'POST') {
      if (invoice.status !== 'processing') return send(response, 409, problem(409, 'a fatura não está em PROCESSANDO'));
      if (invoice.sefinNote) invoice.status = 'authorized';
      return send(response, 200, { ...out(invoice, false), xml_autorizado: invoice.status === 'authorized' ? invoice.sefinNote?.xml ?? null : null });
    }
    if (action === 'cancelamento' && method === 'POST') {
      const data = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (typeof data.c_motivo !== 'string' || typeof data.x_motivo !== 'string' || data.x_motivo.length < 15 || data.x_motivo.length > 255) {
        return send(response, 422, problem(422, [{ loc: ['body', 'x_motivo'], msg: 'String should have 15 to 255 characters', type: 'string_too_short' }]));
      }
      if (!Object.hasOwn(CANCEL_REASONS, data.c_motivo)) return send(response, 422, problem(422, `cMotivo deve ser um de 1, 2, 9; recebeu '${data.c_motivo}'`));
      if (invoice.status === 'cancelled') return send(response, 409, problem(409, 'esta fatura já está cancelada'));
      if (invoice.status !== 'authorized' || !invoice.sefinNote) return send(response, 409, problem(409, 'só documento autorizado pode ser cancelado'));
      invoice.status = 'cancelled';
      invoice.cancelledAt = new Date().toISOString();
      invoice.events.push({ codigo: '101101', at: invoice.cancelledAt });
      return send(response, 200, { invoice_id: invoice.id, status: 'cancelled', chave: invoice.sefinNote.chave, data_processamento: invoice.cancelledAt, motivos: CANCEL_REASONS });
    }
    if (action === 'eventos' && method === 'POST') {
      const data = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (data.codigo === '101101') return send(response, 422, problem(422, 'cancelamento (101101) tem rota própria: POST /v1/emissoes/{id}/cancelamento'));
      if (typeof data.codigo !== 'string' || !/^\d{6}$/u.test(data.codigo)) return send(response, 422, problem(422, 'código do tipo de evento inválido'));
      if (invoice.status !== 'authorized') return send(response, 409, problem(409, 'emissão sem documento autorizado'));
      const at = new Date().toISOString();
      invoice.events.push({ codigo: data.codigo, at });
      return send(response, 200, { invoice_id: invoice.id, codigo: data.codigo, status: 'registrado', data_processamento: at });
    }
    if (action === 'danfse' && method === 'GET') {
      const note = invoice.status === 'authorized' || invoice.status === 'cancelled' ? invoice.sefinNote : null;
      if (!note) return send(response, 422, problem(422, 'emissão sem XML autorizado'));
      const pdf = syntheticPdf([
        'SIMULAÇÃO — SEM VALOR FISCAL',
        'DANFSe SINTETICO gerado pelo simulador do DZ23 (SIMULADOR-DZ23)',
        `Chave de acesso: ${note.chave}`,
        `Numero: ${note.number}   Valor: ${invoice.valor}`,
        invoice.status === 'cancelled' ? 'NFS-e CANCELADA' : 'NFS-e autorizada no simulador',
      ]);
      response.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdf.length, 'content-disposition': `inline; filename="danfse-${note.chave}.pdf"` });
      response.end(pdf);
      return undefined;
    }
    return send(response, 405, problem(405, 'Method Not Allowed'));
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES && !aborted) {
        aborted = true;
        send(response, 413, problem(413, 'corpo grande demais'));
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
    get transmissions() {
      return transmissions;
    },
    respondNext(status: number, body: unknown) {
      nextOverride = { status, body };
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  if (process.env.NODE_ENV === 'production') throw new Error('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  const flag = process.argv.indexOf('--port');
  const port = Number(flag >= 0 ? process.argv[flag + 1] : process.env.NFSE_NACIONAL_SIMULATOR_PORT ?? '4680');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('porta do simulador inválida (use --port 4680)');
  const simulator = await startNfseNacionalSimulator({ port });
  process.stdout.write(`Simulador da NFS-e Nacional (open_notas_br) em ${simulator.url} — dados SINTÉTICOS, sem valor fiscal; use OPEN_NOTAS_BR_MODE=simulador OPEN_NOTAS_BR_BASE_URL=${simulator.url} e a chave ${NFSE_SIM_DEFAULT_API_KEY}\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
