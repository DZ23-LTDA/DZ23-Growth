/**
 * F4-D3 (movido pela D3b, sem mudança de comportamento): rotas `/v1` do simulador do `open_notas_br` — NFS-e Nacional
 * no contrato do `openapi.json` 0.7.0 (commit a8d5f96e), usadas pelo adaptador v1 (`OPEN_NOTAS_BR_CONTRACT=1`) e pelo
 * teste `open-notas.contract.test.ts`:
 *
 *   GET  /v1/health  /health                     saúde (sem chave)
 *   GET  /v1/me                                  o tenant da chave
 *   GET  /v1/me/certificados                     o A1 ativo do tenant (metadados; FIX-O2) + os enviados
 *   POST /v1/me/certificados                     multipart (arquivo, senha, apelido) → 201 CertificadoOut (F4-PEND-SRV)
 *   DELETE /v1/me/certificados/{id}              204; 404 se o tenant não tem esse certificado (F4-PEND-SRV)
 *   POST /v1/emissoes                            Idempotency-Key (ou idempotency_key no corpo)
 *   GET  /v1/emissoes?limite&deslocamento        lista do tenant (mais recentes primeiro)
 *   GET  /v1/emissoes/{id}                       detalhe com `xml_autorizado`
 *   POST /v1/emissoes/{id}/reconciliar           fatura em `processing`: pergunta à "SEFIN" pela DPS
 *   POST /v1/emissoes/{id}/cancelamento          { c_motivo 1|2|9, x_motivo 15–255 }
 *   GET  /v1/emissoes/cancelamento/motivos
 *   POST /v1/emissoes/{id}/eventos               eventos do catálogo (101101 tem rota própria)
 *   GET  /v1/emissoes/{id}/danfse                PDF com a faixa "SIMULAÇÃO — SEM VALOR FISCAL"
 *
 * Cenários pelo FINAL da Idempotency-Key: ...AMBIGUO, ...REJ, ...INDISP, ...QUEDA, ...LENTO (ver D3).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { pdfSintetico } from './prova.js';

/** Códigos SINTÉTICOS (faixa 99xxxxx, inexistente no IBGE) para não sugerir fato sobre município real. */
export const NFSE_SIM_MUNICIPIO_ADERENTE = '9900001';
export const NFSE_SIM_MUNICIPIO_NAO_ADERENTE = '9900002';
const SIM_VERSION = '0.7.0-simulador-dz23';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CANCEL_REASONS: Readonly<Record<string, string>> = Object.freeze({ 1: 'Erro na Emissão', 2: 'Serviço não Prestado', 9: 'Outros' });

/** `pis_cofins_opcional`: ONB-R27-12 e ONB-R27-03 (NF-e sem PIS e COFINS depois da extinção, declarada em `/v2/capacidades`). */
export type PedidoEmAberto = '404_declara_nao_processado' | 'pis_cofins_opcional';

/** Campos de `TenantFiscalConfigOut` que o teste muda; o resto vem com o padrão do emissor. */
export interface ConfigFiscalSimulada {
  municipio_ibge: string;
  codigo_tributacao_nacional?: string;
  /** Fração em texto (`0.0200` = 2 %), como o emissor publica. */
  aliquota_iss?: string | null;
  simples_nacional?: boolean;
  optante_mei?: boolean;
  inscricao_municipal?: string | null;
  aderente_emissor_nacional?: boolean;
}

export interface TenantSimulado {
  apiKey: string;
  cnpj: string;
  name: string;
  id: string;
  /** Numeração do v1 (NFS-e Nacional). */
  nextNumber: number;
  /**
   * F4-M9 (ONB-181): papéis em que o tenant está credenciado para a DC-e (`marketplace`, `emissao_propria`, `transportadora`),
   * declarados no item `dce` de `/v2/capacidades`. Ausente = o serviço não informa (o DZ23 trata como credenciamento pendente).
   */
  dcePapeis?: readonly string[];
  /**
   * F4-FIX-O15 (ONB-T29): CNPJs de estabelecimentos do tenant cujo RNTRC do transportador está no cofre do serviço (ONB-073);
   * `/v2/capacidades` declara `transportador.rntrcConfigurado[<CNPJ>] = true` só para eles (sim/não; o número nunca sai).
   */
  rntrcConfigurado: Set<string>;
  /** R27-B0: o que o emissor guarda para a NFS-e (`GET /v1/me/config-fiscal`), por município. */
  configFiscal: ReadonlyArray<ConfigFiscalSimulada>;
  /** R27-B0: pedidos do DZ23 ainda não atendidos pelo emissor, que o teste liga para provar o caminho futuro. */
  pedidosEmAberto: ReadonlySet<PedidoEmAberto>;
  /** Versão do emissor que ainda não declara `conteudo_fiscal_no_pedido` na NFS-e nacional. */
  emissorAnterior: boolean;
}

type Status = 'pending' | 'processing' | 'authorized' | 'rejected' | 'error' | 'cancelled';

interface Invoice {
  id: string;
  seq: number;
  tenant: TenantSimulado;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: Status;
  valor: string;
  ambiente: 'homologacao' | 'producao';
  erro: string | null;
  sefinNote: { chave: string; number: number; documentId: string; issuedAt: string; xml: string } | null;
  cancelledAt: string | null;
  events: Array<{ codigo: string; at: string }>;
}

export function problemV1(status: number, detail: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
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

export function sendJson(response: ServerResponse, status: number, body: unknown, contentType = 'application/json; charset=utf-8'): void {
  const text = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const type = status >= 400 && contentType.startsWith('application/json') ? 'application/problem+json; charset=utf-8' : contentType;
  response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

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

const EMISSAO_FIELDS = new Set(['idempotency_key', 'valor', 'descricao', 'competencia', 'tomador_documento', 'tomador_nome', 'tomador_email', 'referencia_externa', 'origem', 'ambiente', 'municipio_ibge']);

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

export interface RotasV1 {
  health(): Record<string, unknown>;
  /** Trata a rota `/v1/*` autenticada; devolve false se não for dela. */
  handle(input: {
    tenant: TenantSimulado; method: string; path: string; url: URL; headers: Record<string, string>; body: unknown; rawBody: Buffer; request: IncomingMessage;
    response: ServerResponse;
  }): boolean;
}

interface CofreEntrada {
  tenant: TenantSimulado;
  out: Record<string, unknown>;
}

/** `contador.transmissions` é compartilhado com o v2 (DPS/documentos que chegaram à "autoridade"). */
export function criarRotasV1(options: { slowDelayMs: number; startedAt: number; contador: { transmissions: number } }): RotasV1 {
  const invoices = new Map<string, Invoice>();
  let seq = 0;
  const vault = new Map<string, CofreEntrada>();
  const removedFixed = new Set<TenantSimulado>();

  /** POST /v1/me/certificados (multipart: arquivo, senha, apelido 1–100) → 201 CertificadoOut, sem PFX nem senha. */
  const storeCertificate = async (tenant: TenantSimulado, headers: Record<string, string>, rawBody: Buffer, response: ServerResponse): Promise<void> => {
    let form: FormData;
    try {
      form = await new Request('http://simulador.local/', { method: 'POST', headers: { 'content-type': headers['content-type'] ?? '' }, body: new Uint8Array(rawBody) }).formData();
    } catch {
      sendJson(response, 422, problemV1(422, [{ loc: ['body'], msg: 'multipart inválido', type: 'value_error' }]));
      return;
    }
    const arquivo = form.get('arquivo');
    const senha = form.get('senha');
    const apelido = form.get('apelido');
    if (!(arquivo instanceof Blob) || arquivo.size === 0 || typeof senha !== 'string' || senha === '' || typeof apelido !== 'string' || apelido.length < 1 || apelido.length > 100) {
      sendJson(response, 422, problemV1(422, [{ loc: ['body'], msg: 'arquivo, senha e apelido (1–100) são obrigatórios', type: 'missing' }]));
      return;
    }
    const id = randomUUID();
    const out = {
      id, apelido, cnpj: tenant.cnpj, subject_cn: `EMPRESA SINTETICO:${tenant.cnpj}`, emissor: 'AC SIMULADOR-DZ23', numero_serie: null,
      valido_de: null, valido_ate: null, fingerprint_sha256: null, ativo: true, created_at: new Date().toISOString(), dias_restantes: null,
    };
    vault.set(id, { tenant, out });
    sendJson(response, 201, out);
  };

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

  const sefinError = (tipo: string, resumo: string, mensagens: Array<{ codigo: string | null; descricao: string; complemento: string | null }>) => problemV1(502, `erro estruturado: tipo=${tipo}`, {
    tipo,
    resumo,
    http_status: tipo === 'ambiguo' ? null : 400,
    mensagens,
    pode_ter_sido_processada: tipo === 'ambiguo',
    transitorio: tipo === 'ambiguo' || tipo === 'indisponivel',
  });

  const handleEmit = (tenant: TenantSimulado, headers: Record<string, string>, body: unknown, request: IncomingMessage, response: ServerResponse): void => {
    const errors = validateEmissao(body);
    if (errors.length > 0) return sendJson(response, 422, problemV1(422, errors));
    const data = body as Record<string, unknown>;
    if (data.ambiente === 'producao') {
      return sendJson(response, 422, problemV1(422, 'o simulador SINTETICO só atende homologação (tpAmb 2); produção nunca é simulada'));
    }
    const key = headers['idempotency-key'] ?? (typeof data.idempotency_key === 'string' ? data.idempotency_key : '');
    if (!key) return sendJson(response, 422, problemV1(422, 'informe a chave de idempotência no header `Idempotency-Key` (recomendado) ou no campo `idempotency_key` do body'));
    if (key.length < 8 || key.length > 128) return sendJson(response, 422, problemV1(422, 'a chave de idempotência deve ter de 8 a 128 caracteres'));
    const payload = Object.fromEntries(Object.entries(data).filter(([field]) => field !== 'idempotency_key'));
    if (typeof payload.valor === 'number') payload.valor = String(payload.valor);

    const existing = [...invoices.values()].find((item) => item.tenant === tenant && item.idempotencyKey === key);
    if (existing) {
      if (JSON.stringify(existing.payload) !== JSON.stringify(payload)) {
        return sendJson(response, 409, problemV1(409, 'esta `Idempotency-Key` já foi usada com um corpo diferente. Reenvio idêntico devolve a emissão original; para um documento novo, use outra chave.'));
      }
      return sendJson(response, 200, out(existing, true));
    }

    seq += 1;
    const invoice: Invoice = {
      id: randomUUID(), seq, tenant, idempotencyKey: key, payload, status: 'pending', valor: Number(payload.valor).toFixed(2),
      ambiente: payload.ambiente === 'producao' ? 'producao' : 'homologacao', erro: null, sefinNote: null, cancelledAt: null, events: [],
    };
    invoices.set(invoice.id, invoice);

    const municipio = typeof payload.municipio_ibge === 'string' ? payload.municipio_ibge : NFSE_SIM_MUNICIPIO_ADERENTE;
    if (municipio === NFSE_SIM_MUNICIPIO_NAO_ADERENTE) {
      return sendJson(response, 422, problemV1(422, `rota de emissão não permitida: município ${municipio} não aderente ao Emissor Nacional (parâmetro confirmado) e contribuinte fora da obrigação nacional; a emissão precisa ir pela integração MUNICIPAL. Pendência: emitir pelo provedor municipal (SINTETICO)`));
    }
    if (municipio !== NFSE_SIM_MUNICIPIO_ADERENTE) {
      return sendJson(response, 422, problemV1(422, `configuração fiscal ausente para o município ${municipio} no ambiente ${invoice.ambiente} (SINTETICO)`));
    }

    const upper = key.toUpperCase();
    invoice.status = 'processing';
    options.contador.transmissions += 1;
    if (upper.endsWith('REJ')) {
      invoice.status = 'rejected';
      invoice.erro = 'SEFIN recusou a DPS: [E0312] Serviço não administrado pelo município de incidência (SINTETICO) — confira a adesão do município';
      return sendJson(response, 502, sefinError('rejeicao', 'SEFIN recusou a DPS', [{ codigo: 'E0312', descricao: 'Serviço não administrado pelo município de incidência (SINTETICO)', complemento: 'confira a adesão do município' }]));
    }
    if (upper.endsWith('INDISP')) {
      invoice.status = 'error';
      invoice.erro = 'SEFIN indisponível (SINTETICO)';
      return sendJson(response, 502, sefinError('indisponivel', 'SEFIN indisponível (SINTETICO)', []));
    }
    authorize(invoice, municipio);
    if (upper.endsWith('AMBIGUO')) {
      return sendJson(response, 502, sefinError('ambiguo', 'a conexão caiu antes da resposta — o documento pode ter sido gerado (SINTETICO)', []));
    }
    invoice.status = 'authorized';
    if (upper.endsWith('QUEDA')) {
      request.socket.destroy();
      return undefined;
    }
    if (upper.endsWith('LENTO') && options.slowDelayMs > 0) {
      const timer = setTimeout(() => sendJson(response, 201, out(invoice, false)), options.slowDelayMs);
      response.on('close', () => clearTimeout(timer));
      return undefined;
    }
    return sendJson(response, 201, out(invoice, false));
  };

  return {
    health: () => ({
      status: 'ok',
      versao: SIM_VERSION,
      ambiente: 'simulador',
      uptime_segundos: (Date.now() - options.startedAt) / 1000,
      nfse_adapter: 'simulador',
      worker: { ok: true, ultimo_batimento: new Date().toISOString(), detalhe: null },
      verificacoes: { banco: 'ok', redis: 'ok' },
    }),
    handle: ({ tenant, method, path, url, headers, body, rawBody, request, response }) => {
      if (method === 'GET' && path === '/v1/me/certificados') {
        const fixed = removedFixed.has(tenant) ? [] : [{
          id: tenant.id, apelido: 'A1 SINTETICO', cnpj: tenant.cnpj, subject_cn: `EMPRESA SINTETICO:${tenant.cnpj}`, emissor: 'AC SIMULADOR-DZ23',
          numero_serie: '00SINTETICO', valido_de: '2026-01-01T00:00:00Z', valido_ate: '2027-12-31T23:59:59Z', fingerprint_sha256: null,
          ativo: true, created_at: new Date(options.startedAt).toISOString(), dias_restantes: 365,
        }];
        const uploaded = [...vault.values()].filter((entry) => entry.tenant === tenant).map((entry) => entry.out);
        sendJson(response, 200, [...fixed, ...uploaded]);
        return true;
      }
      // F4-PEND-SRV (item 1): cofre de certificados do contrato (POST multipart e DELETE /{id}). O simulador não abre o PFX:
      // guarda só o tamanho e devolve o CNPJ do tenant, sem impressão digital (o DZ23 aceita `null`).
      if (method === 'POST' && path === '/v1/me/certificados') {
        void storeCertificate(tenant, headers, rawBody, response);
        return true;
      }
      const certificate = /^\/v1\/me\/certificados\/([^/]+)$/u.exec(path);
      if (certificate && method === 'DELETE') {
        const id = certificate[1] ?? '';
        if (!UUID_PATTERN.test(id)) {
          sendJson(response, 422, problemV1(422, [{ loc: ['path', 'certificado_id'], msg: 'Input should be a valid UUID', type: 'uuid_parsing' }]));
          return true;
        }
        const entry = vault.get(id.toLowerCase());
        if (entry && entry.tenant === tenant) {
          vault.delete(id.toLowerCase());
        } else if (id.toLowerCase() === tenant.id && !removedFixed.has(tenant)) {
          removedFixed.add(tenant);
        } else {
          sendJson(response, 404, problemV1(404, 'certificado não encontrado'));
          return true;
        }
        response.writeHead(204);
        response.end();
        return true;
      }
      if (method === 'GET' && path === '/v1/me') {
        sendJson(response, 200, { id: tenant.id, slug: 'empresa-sintetica', nome: tenant.name, status: 'ativo', email_contato: null, api_key_prefix: tenant.apiKey.slice(0, 8), webhook_url: null, created_at: new Date(options.startedAt).toISOString() });
        return true;
      }
      if (path === '/v1/emissoes' && method === 'POST') {
        if (body === undefined) sendJson(response, 422, problemV1(422, [{ loc: ['body'], msg: 'JSON decode error', type: 'json_invalid' }]));
        else handleEmit(tenant, headers, body, request, response);
        return true;
      }
      if (path === '/v1/emissoes' && method === 'GET') {
        const limit = Number(url.searchParams.get('limite') ?? '50');
        const offset = Number(url.searchParams.get('deslocamento') ?? '0');
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) {
          sendJson(response, 422, problemV1(422, [{ loc: ['query', 'limite'], msg: 'Input should be between 1 and 200', type: 'value_error' }]));
          return true;
        }
        const list = [...invoices.values()].filter((item) => item.tenant === tenant).sort((a, b) => b.seq - a.seq).slice(offset, offset + limit);
        sendJson(response, 200, list.map((item) => out(item, false)));
        return true;
      }
      if (path === '/v1/emissoes/cancelamento/motivos' && method === 'GET') {
        sendJson(response, 200, CANCEL_REASONS);
        return true;
      }
      const match = /^\/v1\/emissoes\/([^/]+)(?:\/(reconciliar|cancelamento|eventos|danfse))?$/u.exec(path);
      if (!match) return false;
      const [, id, action] = match;
      if (!id || !UUID_PATTERN.test(id)) {
        sendJson(response, 422, problemV1(422, [{ loc: ['path', 'invoice_id'], msg: 'Input should be a valid UUID', type: 'uuid_parsing' }]));
        return true;
      }
      const invoice = invoices.get(id.toLowerCase());
      if (!invoice || invoice.tenant !== tenant) {
        sendJson(response, 404, problemV1(404, 'emissão não encontrada'));
        return true;
      }
      if (!action && method === 'GET') {
        const note = invoice.status === 'processing' ? null : invoice.sefinNote;
        sendJson(response, 200, { ...out(invoice, false), xml_autorizado: note?.xml ?? null });
        return true;
      }
      if (action === 'reconciliar' && method === 'POST') {
        if (invoice.status !== 'processing') sendJson(response, 409, problemV1(409, 'a fatura não está em PROCESSANDO'));
        else {
          if (invoice.sefinNote) invoice.status = 'authorized';
          sendJson(response, 200, { ...out(invoice, false), xml_autorizado: invoice.status === 'authorized' ? invoice.sefinNote?.xml ?? null : null });
        }
        return true;
      }
      if (action === 'cancelamento' && method === 'POST') {
        const data = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
        if (typeof data.c_motivo !== 'string' || typeof data.x_motivo !== 'string' || data.x_motivo.length < 15 || data.x_motivo.length > 255) {
          sendJson(response, 422, problemV1(422, [{ loc: ['body', 'x_motivo'], msg: 'String should have 15 to 255 characters', type: 'string_too_short' }]));
        } else if (!Object.hasOwn(CANCEL_REASONS, data.c_motivo)) {
          sendJson(response, 422, problemV1(422, `cMotivo deve ser um de 1, 2, 9; recebeu '${data.c_motivo}'`));
        } else if (invoice.status === 'cancelled') {
          sendJson(response, 409, problemV1(409, 'esta fatura já está cancelada'));
        } else if (invoice.status !== 'authorized' || !invoice.sefinNote) {
          sendJson(response, 409, problemV1(409, 'só documento autorizado pode ser cancelado'));
        } else {
          invoice.status = 'cancelled';
          invoice.cancelledAt = new Date().toISOString();
          invoice.events.push({ codigo: '101101', at: invoice.cancelledAt });
          sendJson(response, 200, { invoice_id: invoice.id, status: 'cancelled', chave: invoice.sefinNote.chave, data_processamento: invoice.cancelledAt, motivos: CANCEL_REASONS });
        }
        return true;
      }
      if (action === 'eventos' && method === 'POST') {
        const data = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
        if (data.codigo === '101101') sendJson(response, 422, problemV1(422, 'cancelamento (101101) tem rota própria: POST /v1/emissoes/{id}/cancelamento'));
        else if (typeof data.codigo !== 'string' || !/^\d{6}$/u.test(data.codigo)) sendJson(response, 422, problemV1(422, 'código do tipo de evento inválido'));
        else if (invoice.status !== 'authorized') sendJson(response, 409, problemV1(409, 'emissão sem documento autorizado'));
        else {
          const at = new Date().toISOString();
          invoice.events.push({ codigo: data.codigo, at });
          sendJson(response, 200, { invoice_id: invoice.id, codigo: data.codigo, status: 'registrado', data_processamento: at });
        }
        return true;
      }
      if (action === 'danfse' && method === 'GET') {
        const note = invoice.status === 'authorized' || invoice.status === 'cancelled' ? invoice.sefinNote : null;
        if (!note) {
          sendJson(response, 422, problemV1(422, 'emissão sem XML autorizado'));
          return true;
        }
        const pdf = pdfSintetico([
          'SIMULAÇÃO — SEM VALOR FISCAL',
          'DANFSe SINTETICO gerado pelo simulador do DZ23 (SIMULADOR-DZ23)',
          `Chave de acesso: ${note.chave}`,
          `Numero: ${note.number}   Valor: ${invoice.valor}`,
          invoice.status === 'cancelled' ? 'NFS-e CANCELADA' : 'NFS-e autorizada no simulador',
        ]);
        response.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdf.length, 'content-disposition': `inline; filename="danfse-${note.chave}.pdf"` });
        response.end(pdf);
        return true;
      }
      sendJson(response, 405, problemV1(405, 'Method Not Allowed'));
      return true;
    },
  };
}
