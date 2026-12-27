/**
 * F7-ON-AUTO: rotas da CONTA no simulador do `open_notas_br`, pelos esquemas publicados do motor (`TenantDoConsumidorCriadoOut`,
 * `TenantDoConsumidorOut`, `RotacionarChaveIn`/`TenantKeyRotacionadaOut`, webhook do tenant e `PreflightOut`):
 *
 *   POST /v1/consumidor/tenants      credencial do consumidor; 201 com `api_key` uma única vez; slug repetido → 409
 *   GET  /v1/consumidor/tenants      lista sem chave, com `relacao`
 *   POST /v1/me/rotacionar-chave     chave nova com escopos; a anterior para na hora
 *   POST /v1/me/webhook              url https + segredo (só aparece quando novo ou girado)
 *   GET  /v2/preflight               a produção responde sempre `falta` em `ambiente` (homologação real pendente)
 *
 * A conta criada pelo consumidor nasce com a chave SEM escopos e, como no motor, ela não transmite. Tudo SINTÉTICO.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { problemV1, sendJson, type TenantSimulado } from './v1-nfse-nacional.js';
import { problema } from './v2.js';

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const ESCOPOS = ['leitura', 'emissao', 'eventos', 'recebidos', 'producao'];
const objeto = (valor: unknown): valor is Record<string, unknown> => typeof valor === 'object' && valor !== null && !Array.isArray(valor);

export interface ContaSimulada {
  tenant: TenantSimulado;
  slug: string;
  relacao: 'dono' | 'vinculado';
  webhookUrl: string | null;
  webhookSegredo: string | null;
}

export interface ConsumidorSimulado {
  readonly contas: readonly ContaSimulada[];
  /** O próximo pedido a esta rota é EXECUTADO e a conexão cai sem resposta. */
  perderResposta(path: string): void;
  /** Slug já ocupado por outro consumidor: a criação dá 409 e a lista não o mostra. */
  ocuparSlug(slug: string): void;
  /** A chave da conta deixa de valer (revogada pela operação do emissor): 401. Devolve como fazê-la valer de novo. */
  revogarChave(slug: string): () => void;
}

export function criarRotasConsumidor(opcoes: { chave: string | null; tenants: Map<string, TenantSimulado> }) {
  const contas: ContaSimulada[] = [];
  const deOutros = new Set<string>();
  const perder = new Set<string>();
  const novaChave = () => `nb_SINTETICO${randomBytes(24).toString('hex')}`;
  const contaDe = (tenant: TenantSimulado) => contas.find((item) => item.tenant === tenant);
  const criadaEm = new Date().toISOString();
  const visao = (conta: ContaSimulada) => ({ id: conta.tenant.id, slug: conta.slug, nome: conta.tenant.name, status: 'ativo', relacao: conta.relacao, created_at: criadaEm });

  const responder = (request: IncomingMessage, response: ServerResponse, path: string, status: number, corpo: unknown): true => {
    if (perder.delete(path)) {
      request.socket.destroy();
      return true;
    }
    sendJson(response, status, corpo);
    return true;
  };

  return {
    controle: {
      contas,
      perderResposta: (path: string) => { perder.add(path); },
      ocuparSlug: (slug: string) => { deOutros.add(slug); },
      revogarChave: (slug: string) => {
        const { tenant } = contas.find((conta) => conta.slug === slug)!;
        opcoes.tenants.delete(tenant.apiKey);
        return () => { opcoes.tenants.set(tenant.apiKey, tenant); };
      },
    } satisfies ConsumidorSimulado,

    /** Rotas da credencial do consumidor; `false` = não é daqui. */
    consumidor(input: { chave: string | undefined; method: string; path: string; body: unknown; request: IncomingMessage; response: ServerResponse }): boolean {
      const { method, path, body, request, response } = input;
      if (path !== '/v1/consumidor/tenants') return false;
      if (!opcoes.chave || input.chave !== opcoes.chave) return responder(request, response, path, 401, problemV1(401, 'credencial de consumidor inválida'));
      if (method === 'GET') return responder(request, response, path, 200, contas.map(visao));
      if (method !== 'POST') return responder(request, response, path, 405, problemV1(405, 'Method Not Allowed'));
      const extras = objeto(body) ? Object.keys(body).filter((campo) => !['slug', 'nome', 'email_contato', 'webhook_url'].includes(campo)) : [];
      if (!objeto(body) || extras.length > 0 || typeof body.slug !== 'string' || body.slug.length < 2 || !SLUG.test(body.slug)
        || typeof body.nome !== 'string' || body.nome.length < 2 || body.nome.length > 200) {
        return responder(request, response, path, 422, problemV1(422, 'corpo inválido'));
      }
      if (deOutros.has(body.slug) || contas.some((conta) => conta.slug === body.slug)) {
        return responder(request, response, path, 409, problemV1(409, `já existe tenant com o slug '${body.slug}'`));
      }
      const tenant: TenantSimulado = { apiKey: novaChave(), cnpj: '', name: body.nome, id: randomUUID(), nextNumber: 1, rntrcConfigurado: new Set(), escopos: null };
      opcoes.tenants.set(tenant.apiKey, tenant);
      const conta: ContaSimulada = { tenant, slug: body.slug, relacao: 'dono', webhookUrl: null, webhookSegredo: null };
      contas.push(conta);
      return responder(request, response, path, 201, { ...visao(conta), api_key: tenant.apiKey, webhook_secret: null });
    },

    /** Rotas da chave da empresa; `false` = não é daqui. */
    tenant(input: { tenant: TenantSimulado; method: string; path: string; url: URL; body: unknown; request: IncomingMessage; response: ServerResponse }): boolean {
      const { tenant, method, path, url, body, request, response } = input;
      if (path === '/v1/me/rotacionar-chave' && method === 'POST') {
        const escopos = objeto(body) ? body.escopos : undefined;
        if (escopos !== undefined && (!Array.isArray(escopos) || escopos.some((item) => !ESCOPOS.includes(item as string)))) {
          return responder(request, response, path, 422, problemV1(422, 'escopo inválido'));
        }
        opcoes.tenants.delete(tenant.apiKey);
        tenant.apiKey = novaChave();
        tenant.escopos = (escopos as string[] | undefined) ?? null;
        opcoes.tenants.set(tenant.apiKey, tenant);
        return responder(request, response, path, 200, { tenant_id: tenant.id, api_key: tenant.apiKey, api_key_prefix: tenant.apiKey.slice(0, 10), api_key_expira_em: null, api_key_escopos: tenant.escopos });
      }
      const conta = contaDe(tenant);
      if (path === '/v1/me/webhook' && method === 'POST' && conta) {
        if (!objeto(body) || typeof body.url !== 'string' || !/^https:\/\/(?!localhost|127\.|\[::1\])/u.test(body.url)) {
          return responder(request, response, path, 422, problemV1(422, 'destino do webhook não permitido'));
        }
        const novo = conta.webhookSegredo === null || body.rotacionar_segredo === true;
        if (novo) conta.webhookSegredo = `whsec_SINTETICO${randomBytes(24).toString('hex')}`;
        conta.webhookUrl = body.url;
        return responder(request, response, path, 200, { url: body.url, tem_segredo: true, segredo: novo ? conta.webhookSegredo : null, aviso: 'guarde o segredo (SINTETICO)' });
      }
      if (path === '/v2/preflight' && method === 'GET') {
        const modelo = url.searchParams.get('modelo') ?? '';
        const cnpj = url.searchParams.get('cnpj') ?? '';
        if (!['nfe', 'nfce', 'nfse'].includes(modelo) || tenant.cnpj === '' || cnpj.slice(0, 8) !== tenant.cnpj.slice(0, 8)) {
          return responder(request, response, path, 422, problema(422, 'PEDIDO_INVALIDO', 'o CNPJ não é desta conta (SINTETICO)'));
        }
        const ambiente = url.searchParams.get('ambiente') ?? 'homologacao';
        const itens = [
          ambiente === 'producao'
            ? { item: 'ambiente', situacao: 'falta', bloqueia: true, detalhe: 'homologação real pendente (SINTETICO)', dependencia: 'AUTORIZACAO_DO_DONO', fonte: null }
            : { item: 'ambiente', situacao: 'ok', bloqueia: false, detalhe: 'ok (SINTETICO)', dependencia: null, fonte: null },
          { item: 'certificado', situacao: 'ok', bloqueia: false, detalhe: 'A1 ativo (SINTETICO)', dependencia: null, fonte: null },
          ...(modelo === 'nfce' ? [{ item: 'csc', situacao: 'falta', bloqueia: true, detalhe: 'sem CSC no cofre (SINTETICO)', dependencia: null, fonte: null }] : []),
        ];
        return responder(request, response, path, 200, {
          modelo, ambiente, cnpj, uf: url.searchParams.get('uf') ?? '', municipio: url.searchParams.get('municipio'), pronto: itens.every((item) => !item.bloqueia), itens,
        });
      }
      return false;
    },
  };
}
