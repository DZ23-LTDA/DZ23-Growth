/**
 * F4-D3b (DEC-69), refeito na R27-B0 (R-27-20): rotas `/v2` do simulador do `open_notas_br` no contrato que o emissor PUBLICA
 * (`contrato/openapi.json.gz`), para todos os modelos que o DZ23 emite, no ambiente `simulacao`: sem rede, autoridade `simulador`,
 * `tpAmb` 2, PDF com a faixa "SIMULAÇÃO — SEM VALOR FISCAL". Tudo SINTÉTICO.
 *
 *  - pedido fora do contrato → 422 de formato (sem `codigo`), como no emissor; depois as conferências do modelo (`envelope.ts`);
 *  - toda resposta 2xx em JSON é conferida contra o contrato antes de sair: um simulador que responde mais, ou menos, que o emissor
 *    derruba o teste em vez de esconder defeito do leitor;
 *  - idempotência: 201 nova · 200 `ja_existia` sem transmitir de novo, em QUALQUER estado · 409 conflito · 409 em andamento ·
 *    `substitui_referencia` só de `rejeitado` ou `erro_envio` (nunca de denegado, que gastou o número);
 *  - eventos com `prova_evento` (chave e `tpAmb` só no transporte e na NFS-e; nos outros, só o XML do evento os traz), séries com as
 *    lacunas em faixas, inutilização, recebidos e aviso assinado;
 *  - regras de teste pelo final da referência (`regras-teste.ts`).
 *
 * O que o DZ23 PEDIU ao emissor e ainda não existe lá só aparece quando o teste liga (`pedidosEmAberto`, `dcePapeis`,
 * `rntrcConfigurado` do tenant): por padrão, o simulador é o emissor de hoje.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { problemasDaResposta } from './contrato/validar.js';
import { EVENTOS_POR_MODELO, conferirEvento, type DefinicaoEvento } from './eventos.js';
import { Recusa, RecusaDeFormato, conferir, conferirContrato, hashCanonico, pegar, referenciaValida } from './envelope.js';
import { PIS_COFINS_EXTINTOS } from './modelos/nfe.js';
import { MODELOS_SEM_MOTOR, MODELOS_SIMULADOS, modeloPorRota, type ModeloSimulado } from './modelos/index.js';
import {
  chave44Sintetica,
  chave50Sintetica,
  digValSintetico,
  isoBrasilia,
  pdfSintetico,
  protocoloSintetico,
  sha256Hex,
  xmlAutorizadoSintetico,
  xmlEventoSintetico,
} from './prova.js';
import { MANIFESTACAO_TP_EVENTO, recebidosSinteticos, xmlRecebidoSintetico, type Recebido } from './recebidos.js';
import { regraDaReferencia, type RegraTeste } from './regras-teste.js';
import type { TenantSimulado } from './v1-nfse-nacional.js';
import { entregarAviso, montarAviso, type AvisoSimulado } from './webhook.js';

const RETRYABLE: ReadonlySet<string> = new Set(['IDEMPOTENCIA_EM_ANDAMENTO', 'AUTORIZADOR_INACESSIVEL', 'AUTORIZADOR_TIMEOUT', 'COTA_EXCEDIDA']);
const ESTADOS_COM_XML: ReadonlySet<string> = new Set(['autorizado', 'cancelado', 'encerrado', 'em_contingencia']);
const ESTADOS_SUBSTITUIVEIS: ReadonlySet<string> = new Set(['rejeitado', 'erro_envio']);
/** O emissor põe chave e `tpAmb` na prova do evento só no transporte e na NFS-e. */
const PROVA_DO_EVENTO_COM_CHAVE: ReadonlySet<string> = new Set(['cte', 'cteos', 'cte-simplificado', 'mdfe', 'nfse-nacional']);

interface Pedido {
  referencia: string;
  substitui: string | null;
  calculo: Record<string, unknown>;
  dhEmi: string;
  serie: number;
  /** CNPJ ou CPF de quem assina. */
  emitente: string;
  corpo: Record<string, unknown>;
}

interface EventoSimulado {
  tipo: string;
  seq: number;
  idempotencia: string;
  hash: string;
  estado: 'registrado' | 'rejeitado';
  prova: Record<string, unknown>;
  rejeicao: { cStat: string; xMotivo: string } | null;
  xml: string | null;
}

interface DocSimulado {
  tenant: TenantSimulado;
  modelo: ModeloSimulado;
  pedido: Pedido;
  hash: string;
  estado: string;
  prova: Record<string, unknown> | null;
  rejeicao: Record<string, unknown> | null;
  numero: number;
  chave: string | null;
  autorizadoEm: number | null;
  reconsultas: number;
  regra: RegraTeste | null;
  emVoo: boolean;
  avisoSeq: number;
  xml: string | null;
  eventos: EventoSimulado[];
}

export interface OpcoesV2 {
  slowDelayMs: number;
  agora: () => number;
  contador: { transmissions: number };
  segredoAviso: string | null;
  urlAviso: string | null;
  avisos: AvisoSimulado[];
  /** F4-E5: regra de teste por referência (vale como o sufixo; `regras-teste.ts`). */
  regrasForcadas?: ReadonlyMap<string, RegraTeste>;
}

interface Entrada {
  tenant: TenantSimulado; method: string; path: string; url: URL; headers: Record<string, string>; body: unknown; rawBodyInvalid: boolean;
  request: IncomingMessage; response: ServerResponse;
}

export interface RotasV2 {
  /** Trata a rota `/v2/*` autenticada; devolve false se não for dela. */
  handle(input: Entrada): boolean;
}

export function versaoV2(): Record<string, unknown> {
  return { api: 'simulador-dz23', contrato: 2, commit: null, leiautes: MODELOS_SIMULADOS.map((modelo) => ({ modelo: modelo.rota, ...modelo.leiaute })) };
}

/** Problema no formato do emissor (RFC 7807 + `codigo`, `proxima_acao`, `retryable`, `origem`). */
export function problema(status: number, codigo: string, mensagem: string, extra: { detalhes?: unknown[]; [key: string]: unknown } = {}): Record<string, unknown> {
  const { detalhes, ...resto } = extra;
  return {
    type: `https://opennotas.dev/errors/${codigo.toLowerCase().replaceAll('_', '-')}`, title: codigo.replaceAll('_', ' ').toLowerCase(), status, detail: mensagem,
    origem: 'VALIDACAO', retryable: RETRYABLE.has(codigo), codigo,
    proxima_acao: RETRYABLE.has(codigo) ? 'reconsulte antes de repetir' : 'corrija o campo citado e envie de novo',
    ...(detalhes && detalhes.length > 0 ? { detalhes } : {}), ...resto,
  };
}

function responder(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const type = headers['content-type'] ?? (status >= 400 ? 'application/problem+json; charset=utf-8' : 'application/json; charset=utf-8');
  response.writeHead(status, { ...headers, 'content-type': type, 'content-length': text.length });
  response.end(text);
}

/** Resposta 2xx em JSON, conferida contra o contrato (falha alto: é defeito do simulador). */
function responderJson(response: ServerResponse, method: string, path: string, status: number, body: unknown): void {
  const problemas = problemasDaResposta(method, path, status, body);
  if (problemas.length > 0) throw new Error(`SIMULADOR_FORA_DO_CONTRATO ${method} ${path} ${status}: ${JSON.stringify(problemas.slice(0, 5))}`);
  responder(response, status, body);
}

function enviarXml(response: ServerResponse, xml: string): void {
  const bytes = Buffer.from(xml, 'utf8');
  const sha = sha256Hex(bytes);
  responder(response, 200, bytes, { 'content-type': 'application/xml; charset=utf-8', etag: `"${sha}"`, 'x-sha256': sha });
}

/** Números soltos → faixas (`{ inicio, fim }`), como o emissor publica as lacunas. */
function faixas(numeros: readonly number[]): Array<{ inicio: number; fim: number }> {
  const lista: Array<{ inicio: number; fim: number }> = [];
  for (const numero of [...numeros].sort((a, b) => a - b)) {
    const ultima = lista[lista.length - 1];
    if (ultima && ultima.fim + 1 === numero) ultima.fim = numero;
    else lista.push({ inicio: numero, fim: numero });
  }
  return lista;
}

/** Configuração fiscal do tenant (`GET /v1/me/config-fiscal`): de onde o emissor tira serviço, ISS e regime da NFS-e. */
export function configsFiscais(tenant: TenantSimulado): Array<Record<string, unknown>> {
  const agora = '2026-12-01T00:00:00-03:00';
  return tenant.configFiscal.map((config, indice) => ({
    municipio_nome: null, uf: null, aderente_emissor_nacional: true, provedor: 'nacional', ambiente: 'homologacao', regime_tributario: 3, simples_nacional: false, optante_mei: false,
    aliquota_iss: null, serie_dps: '1', proximo_numero_dps: 1, cnpj_prestador: null, inscricao_municipal: null, cnae_principal: null, codigo_tributacao_nacional: null, ...config,
    id: `00000000-0000-4000-8000-${String(indice + 1).padStart(12, '0')}`, tenant_id: tenant.id, created_at: agora, updated_at: agora,
  }));
}

function capacidades(tenant: TenantSimulado): Record<string, unknown> {
  const evento = ([tipo, item]: [string, DefinicaoEvento]) => ({
    tipo, codigo: item.tpEvento, implementado: item.implementado, prazo_horas: item.prazoDe === 'servico' ? item.prazoHoras ?? null : null, fonte_prazo: null,
  });
  const servicos = (deNumero: boolean) => ({ inutilizacao: deNumero, series: deNumero, status_servico: deNumero, contingencia_transmitida: false });
  return {
    contrato: 2,
    modelos: [
      ...MODELOS_SIMULADOS.map((modelo) => ({
        modelo: modelo.rota, codigo: modelo.mod, motor_v2: true, motor_v1: true, ambientes: ['simulacao', 'homologacao'], producao_habilitada: false, leiaute: modelo.leiaute,
        servicos: servicos(modelo.servicosDeNumero),
        // Pedido ONB-R27-12, em aberto no emissor: só quando o teste liga.
        conteudo_fiscal: modelo.tipo === 'nfe' && tenant.pedidosEmAberto.has('pis_cofins_opcional')
          ? { pis_cofins_opcional: { disponivel: true, desde: PIS_COFINS_EXTINTOS, fonte: 'NT 2025.002 v1.61, Q01-20 e S01-20, exceção 2' } }
          : modelo.tipo === 'nfse_nacional' && !tenant.emissorAnterior ? { conteudo_fiscal_no_pedido: { disponivel: true, desde: null, fonte: 'Anexo I v1.02, infDPS' } } : null,
        eventos: Object.entries(EVENTOS_POR_MODELO[modelo.rota] ?? {}).map(evento),
        // Pedido ONB-181, em aberto no emissor: só quando o teste liga.
        ...(modelo.tipo === 'dce' && tenant.dcePapeis ? { papeis: [...tenant.dcePapeis] } : {}),
      })),
      ...MODELOS_SEM_MOTOR.map((modelo) => ({
        modelo, codigo: null, motor_v2: false, motor_v1: modelo === 'nfse-municipal', ambientes: [], producao_habilitada: false, leiaute: null, servicos: servicos(false),
        conteudo_fiscal: null, eventos: [],
      })),
    ],
    // Pedido ONB-T29, em aberto no emissor: só quando o teste liga.
    ...(tenant.rntrcConfigurado.size > 0 ? { transportador: { rntrcConfigurado: Object.fromEntries([...tenant.rntrcConfigurado].map((cnpj) => [cnpj, true])) } } : {}),
  };
}

/** O município emissor da NFS-e nacional (`cLocEmi`), que escolhe a configuração fiscal do tenant. */
const municipioDaNfse = (corpo: Record<string, unknown>): string => String(pegar(corpo, 'documento.cLocEmi')[0]);

export function criarRotasV2(opcoes: OpcoesV2): RotasV2 {
  const documentos = new Map<string, DocSimulado>();
  const numeracao = new Map<string, number>();
  const inutilizacoes = new Map<string, { hash: string; resposta: Record<string, unknown>; chaveSerie: string; inicio: number; fim: number }>();
  const recebidosPorTenant = new Map<string, Recebido[]>();
  const manifestacoes = new Map<string, Record<string, unknown>>();
  /** F4-E5: referências cujo 1º pedido "caiu" (regra PERDIDO): o 2º é processado. */
  const perdidos = new Set<string>();

  const chaveDoc = (tenant: TenantSimulado, rota: string, referencia: string) => `${tenant.id}|${rota}|${referencia}`;
  const chaveSerie = (tenant: TenantSimulado, rota: string, serie: number) => `${tenant.id}|${rota}|${serie}`;

  /** O que o simulador precisa do corpo público, seja qual for o vocabulário do modelo. */
  const lerPedido = (tenant: TenantSimulado, corpo: Record<string, unknown>): Pedido => {
    const texto = (caminho: string) => pegar(corpo, caminho).find((item): item is string => typeof item === 'string' && item !== '');
    return {
      referencia: String(corpo.referencia), substitui: typeof corpo.substitui_referencia === 'string' ? corpo.substitui_referencia : null,
      calculo: corpo.calculo as Record<string, unknown>, dhEmi: texto('dhEmi') ?? texto('data_emissao') ?? isoBrasilia(opcoes.agora()),
      serie: typeof corpo.serie === 'number' ? corpo.serie : 1,
      emitente: (texto('emitente.cnpj') ?? texto('emitente.CNPJ') ?? texto('emitente.cpf') ?? texto('emissor.CNPJ') ?? tenant.cnpj).toUpperCase(), corpo,
    };
  };

  const emContingencia = (doc: DocSimulado): boolean => doc.regra === 'CONTING' && doc.modelo.contingencia;

  /** ONB-022: a tentativa nova reaproveita o número da que ela substitui (NF-e e NFC-e, mesma série, uma vez só). */
  const numeroDaSubstituida = (doc: DocSimulado): number | undefined => {
    const anterior = doc.pedido.substitui ? documentos.get(chaveDoc(doc.tenant, doc.modelo.rota, doc.pedido.substitui)) : undefined;
    if (!anterior?.numero || !doc.modelo.servicosDeNumero || anterior.pedido.serie !== doc.pedido.serie) return undefined;
    const usado = [...documentos.values()].some((outro) => outro !== doc && outro !== anterior && outro.pedido.substitui === anterior.pedido.referencia && outro.tenant === doc.tenant);
    return usado ? undefined : anterior.numero;
  };

  const reservar = (doc: DocSimulado): void => {
    const chave = chaveSerie(doc.tenant, doc.modelo.rota, doc.pedido.serie);
    const reaproveitado = numeroDaSubstituida(doc);
    doc.numero = reaproveitado ?? numeracao.get(chave) ?? 1;
    if (reaproveitado === undefined) numeracao.set(chave, doc.numero + 1);
    if (doc.modelo.prova === 'chave50') {
      doc.chave = chave50Sintetica(municipioDaNfse(doc.pedido.corpo), doc.pedido.emitente, doc.numero, doc.pedido.dhEmi);
      return;
    }
    const municipio = pegar(doc.pedido.corpo, doc.modelo.municipioEmitente!).find((item) => typeof item === 'string') as string;
    doc.chave = chave44Sintetica({
      cUF: municipio.slice(0, 2), dhEmi: doc.pedido.dhEmi, cnpj: doc.pedido.emitente, mod: doc.modelo.mod ?? '55', serie: doc.pedido.serie, numero: doc.numero,
      tpEmis: emContingencia(doc) ? '9' : '1',
    });
  };

  const provaVazia = (doc: DocSimulado): Record<string, unknown> => ({
    cStat: null, xMotivo: null, nProt: null, chave: null, tpAmb: null, dhRecbto: null, digVal: null, ...(doc.modelo.prova === 'chave50' ? { nNFSe: null, dhProc: null } : {}),
  });

  const xmlDe = (doc: DocSimulado): string => xmlAutorizadoSintetico({
    procRoot: doc.modelo.procRoot, docRoot: doc.modelo.docRoot, chave: doc.chave ?? doc.pedido.referencia, cnpj: doc.pedido.emitente, dhEmi: doc.pedido.dhEmi, prova: doc.prova ?? {},
    extra: `<mod>${doc.modelo.mod ?? doc.modelo.rota}</mod><nDoc>${doc.numero}</nDoc>`,
  });

  const autorizar = (doc: DocSimulado): void => {
    const agora = opcoes.agora();
    doc.estado = 'autorizado';
    doc.autorizadoEm = agora;
    doc.rejeicao = null;
    doc.prova = doc.modelo.prova === 'chave50'
      ? { ...provaVazia(doc), cStat: '100', chave: doc.chave, nNFSe: String(doc.numero), dhProc: isoBrasilia(agora), tpAmb: '2' }
      : {
        cStat: doc.modelo.cStatAutorizado, xMotivo: 'SIMULACAO: Autorizado o uso (SIMULADOR-DZ23, SINTETICO)', nProt: protocoloSintetico(doc.modelo.digitosProtocolo ?? 15),
        chave: doc.chave, tpAmb: '2', dhRecbto: isoBrasilia(agora), digVal: digValSintetico(`${doc.chave}|${doc.hash}`),
      };
    doc.xml = xmlDe(doc);
  };

  const avisar = (doc: DocSimulado, evento = 'documento.estado_alterado'): void => {
    doc.avisoSeq += 1;
    if (!opcoes.segredoAviso) return;
    const montado = montarAviso(opcoes.segredoAviso, evento, {
      modelo: doc.modelo.rota, referencia: doc.pedido.referencia, estado: doc.estado, sequencia_aviso: doc.avisoSeq, ocorrido_em: isoBrasilia(opcoes.agora()),
    }, Date.now());
    const aviso: AvisoSimulado = { url: opcoes.urlAviso, body: montado.body, headers: montado.headers, entregue: opcoes.urlAviso ? null : false };
    opcoes.avisos.push(aviso);
    entregarAviso(aviso);
  };

  const saida = (doc: DocSimulado, jaExistia = false): Record<string, unknown> => ({
    modelo: doc.modelo.rota, referencia: doc.pedido.referencia, estado: doc.estado, ja_existia: jaExistia, ambiente: 'simulacao', autoridade: 'simulador',
    numero: doc.numero, serie: doc.modelo.prova === 'chave50' ? null : doc.pedido.serie, chave: doc.chave, prova: doc.prova ?? provaVazia(doc), rejeicao: doc.rejeicao,
    leiaute: doc.modelo.leiaute, calculo: doc.pedido.calculo, substitui_referencia: doc.pedido.substitui, sequencia_aviso: doc.avisoSeq,
  });

  /** Aplica a regra de teste à transmissão e responde. */
  const transmitir = (doc: DocSimulado, { path, request, response }: Entrada): void => {
    opcoes.contador.transmissions += 1;
    if (doc.regra === 'REJ') {
      doc.estado = 'rejeitado';
      doc.rejeicao = { cStat: '999', xMotivo: 'SIMULACAO: Rejeicao SINTETICA (SIMULADOR-DZ23)' };
    } else if (doc.regra === 'DENEG') {
      doc.estado = 'denegado';
      doc.rejeicao = { cStat: '302', xMotivo: 'SIMULACAO: Uso Denegado: irregularidade fiscal do destinatario (SINTETICO)' };
    } else if (doc.regra === 'PROC') doc.estado = 'processando';
    else if (emContingencia(doc)) {
      doc.estado = 'em_contingencia';
      doc.xml = xmlDe(doc);
    } else if (doc.regra === 'AMBIGUO') {
      doc.estado = 'situacao_incerta';
      avisar(doc);
      responder(response, 504, problema(504, 'AUTORIZADOR_TIMEOUT', 'o autorizador não respondeu; o documento pode ter sido processado (SINTETICO)', { pode_ter_sido_processada: true, referencia: doc.pedido.referencia }));
      return;
    } else autorizar(doc);
    avisar(doc);
    if (doc.regra === 'QUEDA') {
      request.socket.destroy();
      return;
    }
    if (doc.regra === 'LENTO' && opcoes.slowDelayMs > 0) {
      doc.emVoo = true;
      const timer = setTimeout(() => {
        doc.emVoo = false;
        responderJson(response, 'POST', path, 201, saida(doc));
      }, opcoes.slowDelayMs);
      response.on('close', () => {
        clearTimeout(timer);
        doc.emVoo = false;
      });
      return;
    }
    responderJson(response, 'POST', path, 201, saida(doc));
  };

  const emitir = (modelo: ModeloSimulado, entrada: Entrada): void => {
    const { tenant, path, headers, body, request, response } = entrada;
    conferirContrato('POST', path, body);
    const pedido = lerPedido(tenant, body as Record<string, unknown>);
    if (headers['idempotency-key'] !== pedido.referencia) throw new Recusa(422, 'IDEMPOTENCIA_CABECALHO_DIVERGENTE', 'o cabeçalho Idempotency-Key precisa ser igual à `referencia` do corpo');
    if (pedido.corpo.ambiente !== 'simulacao') throw new Recusa(409, 'CAPACIDADE_INDISPONIVEL', 'o simulador só atende o ambiente simulacao; produção não é liberada por aqui');
    const hash = hashCanonico(body);
    const chave = chaveDoc(tenant, modelo.rota, pedido.referencia);
    const existente = documentos.get(chave);
    if (existente) {
      if (existente.emVoo) throw new Recusa(409, 'IDEMPOTENCIA_EM_ANDAMENTO', 'outra requisição com a mesma referência ainda está sendo processada');
      if (existente.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'a mesma referência já existe com corpo diferente; nada foi alterado');
      responderJson(response, 'POST', path, 200, saida(existente, true));
      return;
    }
    if (pedido.substitui) {
      const anterior = documentos.get(chaveDoc(tenant, modelo.rota, pedido.substitui));
      if (!anterior || pedido.substitui === pedido.referencia) throw new Recusa(422, 'PEDIDO_INVALIDO', `substitui_referencia ${pedido.substitui} não existe`);
      if (!ESTADOS_SUBSTITUIVEIS.has(anterior.estado)) throw new Recusa(409, 'TENTATIVA_ANTERIOR_NAO_FINAL', '`substitui_referencia` só vale para documento rejeitado ou com erro de envio');
    }
    if (pedido.emitente.slice(0, 8) !== tenant.cnpj.slice(0, 8)) throw new Recusa(422, 'CERTIFICADO_CNPJ_BASE_DIVERGENTE', 'o CNPJ-Base do emitente difere do certificado (regra 213 do MOC 7.0)');
    if (modelo.rota === 'nfse-nacional' && !configsFiscais(tenant).some((config) => config.municipio_ibge === municipioDaNfse(pedido.corpo))) {
      throw new Recusa(422, 'PEDIDO_INVALIDO', 'o tenant não tem configuração fiscal para este município: PUT /v1/me/config-fiscal');
    }
    if (modelo.ufsComAutorizador) {
      const municipio = String(pegar(pedido.corpo, modelo.municipioEmitente!).find((item) => typeof item === 'string') ?? '');
      if (!modelo.ufsComAutorizador.includes(municipio.slice(0, 2))) {
        throw new Recusa(409, 'CAPACIDADE_INDISPONIVEL', `a página oficial de serviços do modelo ${modelo.rota} não diz qual autorizador atende a UF do município ${municipio}: emissão recusada em vez de supor a SEFAZ virtual`);
      }
    }
    conferir(pedido.corpo, modelo.conferencias, tenant.pedidosEmAberto);
    const regra = regraDaReferencia(pedido.referencia, opcoes.regrasForcadas);
    if (regra === 'PERDIDO' && !perdidos.has(chave)) {
      perdidos.add(chave);
      request.socket.destroy();
      return;
    }
    const doc: DocSimulado = {
      tenant, modelo, pedido, hash, estado: 'recebido', prova: null, rejeicao: null, numero: 0, chave: null, autorizadoEm: null, reconsultas: 0,
      regra, emVoo: false, avisoSeq: 0, xml: null, eventos: [],
    };
    documentos.set(chave, doc);
    reservar(doc);
    transmitir(doc, entrada);
  };

  const reconsultar = (doc: DocSimulado): void => {
    const antes = doc.estado;
    if (doc.estado === 'processando' || doc.estado === 'em_contingencia') {
      doc.reconsultas += 1;
      if (doc.reconsultas >= 2) autorizar(doc);
    } else if (doc.estado === 'situacao_incerta' && doc.regra === 'AMBIGUO') {
      doc.estado = 'erro_envio';
      doc.rejeicao = { cStat: '217', xMotivo: 'SIMULACAO: Rejeição: documento não consta na base de dados da autoridade' };
    }
    if (doc.estado !== antes) avisar(doc);
  };

  const saidaEvento = (item: EventoSimulado, jaExistia = false): Record<string, unknown> => ({
    tipo: item.tipo, idempotencia: item.idempotencia, estado: item.estado, ja_existia: jaExistia, sequencia: item.seq, prova_evento: item.prova, rejeicao: item.rejeicao,
  });

  const evento = (doc: DocSimulado, { path, body, response }: Entrada): void => {
    conferirContrato('POST', path, body);
    const { tipo, idempotencia, dados } = body as { tipo: string; idempotencia: string; dados?: unknown };
    const hash = hashCanonico(body);
    const repetido = doc.eventos.find((item) => item.idempotencia === idempotencia);
    if (repetido) {
      if (repetido.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'a mesma idempotência já existe com corpo diferente; nada foi alterado');
      responderJson(response, 'POST', path, 201, saidaEvento(repetido, true));
      return;
    }
    const agora = opcoes.agora();
    const { definicao, recusaDaAutoridade } = conferirEvento(doc.modelo.rota, tipo, dados, doc.estado, doc.autorizadoEm, agora);
    // Sequência única por documento e tipo, contando registrados e recusados (FIX-O19, T8).
    const seq = doc.eventos.filter((item) => item.tipo === tipo).length + 1;
    const semProva = { cStat: null, xMotivo: null, nProt: null, tpEvento: null, nSeqEvento: null, dhRegEvento: null };
    const comum = { tipo, seq, idempotencia, hash };
    if (recusaDaAutoridade) {
      const recusado: EventoSimulado = { ...comum, estado: 'rejeitado', prova: semProva, rejeicao: recusaDaAutoridade, xml: null };
      doc.eventos.push(recusado);
      responderJson(response, 'POST', path, 201, saidaEvento(recusado));
      return;
    }
    const prova = {
      tpEvento: definicao.tpEvento, nSeqEvento: String(seq), cStat: '135', xMotivo: 'SIMULACAO: Evento registrado e vinculado (SINTETICO)',
      nProt: protocoloSintetico(doc.modelo.digitosProtocolo ?? 15), dhRegEvento: isoBrasilia(agora),
    };
    const registrado: EventoSimulado = {
      ...comum, estado: 'registrado', prova: PROVA_DO_EVENTO_COM_CHAVE.has(doc.modelo.rota) ? { ...prova, chave: doc.chave, tpAmb: '2' } : prova, rejeicao: null,
      xml: xmlEventoSintetico({ tagChave: doc.modelo.tagChave, chave: doc.chave ?? doc.pedido.referencia, prova }),
    };
    doc.eventos.push(registrado);
    if (definicao.efeito) doc.estado = definicao.efeito;
    avisar(doc, 'evento.registrado');
    responderJson(response, 'POST', path, 201, saidaEvento(registrado));
  };

  const recebidosDo = (tenant: TenantSimulado): Recebido[] => {
    let lista = recebidosPorTenant.get(tenant.id);
    if (!lista) {
      lista = recebidosSinteticos(tenant.cnpj);
      recebidosPorTenant.set(tenant.id, lista);
    }
    return lista;
  };

  /** JUNCAO-R27-W1: como no emissor de verdade, a distribuição existe só para NF-e e CT-e (o DZ23 não usa a do MDF-e) e só depois de alguém pedir. */
  const sincronizados = new Map<string, string>();
  const modeloDistribuido = (modelo: string): string => {
    if (modelo !== 'nfe' && modelo !== 'cte') throw new Recusa(501, 'MODELO_SEM_MOTOR', `o modelo ${modelo} não tem distribuição de documentos recebidos`);
    return modelo;
  };

  const listarRecebidos = ({ tenant, method, path, url, response }: Entrada): void => {
    const modelo = modeloDistribuido(url.searchParams.get('modelo') ?? 'nfe');
    const limite = Number(url.searchParams.get('limite') ?? '50');
    if (!Number.isInteger(limite) || limite < 1 || limite > 100) throw new Recusa(422, 'PEDIDO_INVALIDO', 'limite de 1 a 100');
    const cursor = url.searchParams.get('cursor');
    const inicio = cursor ? Number(Buffer.from(cursor, 'base64url').toString('utf8')) : 0;
    if (!Number.isInteger(inicio) || inicio < 0) throw new Recusa(422, 'PEDIDO_INVALIDO', 'cursor inválido');
    const interessado = url.searchParams.get('interessado');
    const ate = sincronizados.get(`${tenant.id}|${modelo}`);
    const todos = recebidosDo(tenant).filter((item) => item.modelo === modelo && ate !== undefined && item.nsu <= ate && (!interessado || item.interessado === interessado));
    const pagina = todos.slice(inicio, inicio + limite);
    const fim = inicio + pagina.length;
    responderJson(response, method, path, 200, { itens: pagina, proximo_cursor: fim < todos.length ? Buffer.from(String(fim)).toString('base64url') : null, lacunas: [], completo: ate !== undefined });
  };

  const sincronizarRecebidos = ({ tenant, method, path, body, response }: Entrada): void => {
    conferirContrato(method, path, body);
    const pedido = body as { modelo?: string; ambiente?: string; interessado?: string | null; uf_autor?: string | null };
    const modelo = modeloDistribuido(pedido.modelo ?? 'nfe');
    if (modelo === 'cte' && !pedido.uf_autor) throw new Recusa(422, 'PEDIDO_INVALIDO', 'modelo=cte exige uf_autor');
    if (modelo !== 'cte' && pedido.uf_autor) throw new Recusa(422, 'PEDIDO_INVALIDO', 'uf_autor é só do CT-e');
    const chave = `${tenant.id}|${modelo}`;
    const antes = sincronizados.get(chave) ?? '';
    const doModelo = recebidosDo(tenant).filter((item) => item.modelo === modelo);
    const novos = doModelo.filter((item) => item.nsu > antes).length;
    const ultimo = doModelo.map((item) => item.nsu).sort().at(-1) ?? '000000000000000';
    sincronizados.set(chave, ultimo);
    responderJson(response, method, path, 200, {
      modelo, ambiente: pedido.ambiente ?? 'homologacao', interessado: pedido.interessado ?? tenant.cnpj, modo: 'distNSU', cstat: novos > 0 ? '138' : '137',
      motivo: novos > 0 ? 'SIMULACAO: Documento localizado' : 'SIMULACAO: Nenhum documento localizado', ultimo_nsu: ultimo, max_nsu: ultimo, nsus_gravados: novos, nsus_repetidos: 0, nsus_recusados: [],
      documentos_novos: novos, documentos_atualizados: 0, lacunas: [],
      // O emissor de verdade responde 429 até esta hora; o simulador só a informa, porque o e2e adianta o relógio do worker e não o dele.
      proxima_consulta_em: new Date(opcoes.agora() + 3_600_000).toISOString(), motivo_espera: 'sem_documentos', deve_continuar: false,
    });
  };

  const manifestar = (item: Recebido, { tenant, method, path, body, response }: Entrada): void => {
    conferirContrato(method, path, body);
    if (item.modelo !== 'nfe') throw new Recusa(422, 'EVENTO_INEXISTENTE_NO_MODELO', 'manifestação do destinatário só existe na NF-e');
    const { tipo, justificativa } = body as { tipo: string; justificativa?: string | null };
    if (tipo === 'nao_realizada' && (justificativa ?? '').length < 15) throw new Recusa(422, 'PEDIDO_INVALIDO', 'justificativa de 15 a 255 caracteres');
    const chave = `${tenant.id}|${item.chave}|${tipo}`;
    const anterior = manifestacoes.get(chave);
    if (anterior) {
      responderJson(response, method, path, 200, { ...anterior, ja_estava_registrada: true });
      return;
    }
    const registradaEm = isoBrasilia(opcoes.agora());
    item.manifestacao = tipo;
    item.manifestacao_em = registradaEm;
    const resposta = {
      chave: item.chave, tipo, tipo_evento: MANIFESTACAO_TP_EVENTO[tipo], descricao: 'Manifestacao SINTETICA', sequencia: 1, cstat: '135', motivo: 'SIMULACAO: Evento registrado',
      protocolo: protocoloSintetico(15), registrada_em: registradaEm, ja_estava_registrada: false, estado: 'registrado', proxima_acao: null, nova_sequencia_declarada: false,
      prova_evento: {}, documento: { ...item },
    };
    // FIX-O13 (item 7a): com ciência ou confirmação, a SEFAZ passa a distribuir a NF-e COMPLETA num NSU novo.
    if (item.tipo === 'resumo' && (tipo === 'ciencia' || tipo === 'confirmacao')) {
      const lista = recebidosDo(tenant);
      const ultimo = lista.reduce((maior, entrada) => (entrada.nsu > maior ? entrada.nsu : maior), '0');
      // Uma linha por chave, como no emissor: a mesma nota passa de resumo a completa, com o NSU novo (aparece na próxima busca).
      lista.splice(lista.indexOf(item), 1);
      lista.push({ ...item, nsu: String(BigInt(ultimo) + 1n).padStart(ultimo.length, '0'), tipo: 'completo', xml_completo: true });
    }
    manifestacoes.set(chave, resposta);
    responderJson(response, method, path, 200, resposta);
  };

  const rotasRecebidos = (entrada: Entrada): boolean => {
    const { tenant, method, path, response } = entrada;
    if (path === '/v2/recebidos' && method === 'GET') {
      listarRecebidos(entrada);
      return true;
    }
    if (path === '/v2/recebidos/sincronizar' && method === 'POST') {
      sincronizarRecebidos(entrada);
      return true;
    }
    const match = /^\/v2\/recebidos\/([0-9A-Z]{44,50})\/(manifestacao|xml)$/u.exec(path);
    if (!match) return false;
    const item = recebidosDo(tenant).find((entry) => entry.chave === match[1]);
    if (!item) throw new Recusa(404, 'DOCUMENTO_RECEBIDO_NAO_ENCONTRADO', 'o tenant não tem este documento na distribuição');
    if (match[2] === 'xml' && method === 'GET') enviarXml(response, xmlRecebidoSintetico(item, tenant.cnpj));
    else if (match[2] === 'manifestacao' && method === 'POST') manifestar(item, entrada);
    else responder(response, 405, { detail: 'Method Not Allowed' });
    return true;
  };

  const inutilizar = (modelo: ModeloSimulado, { tenant, method, path, body, response }: Entrada): void => {
    if (!modelo.servicosDeNumero) throw new Recusa(409, 'CAPACIDADE_INDISPONIVEL', `inutilização não existe no modelo ${modelo.rota}`);
    conferirContrato(method, path, body);
    const pedido = body as { referencia: string; ambiente: string; serie: number; numero_inicial: number; numero_final: number };
    if (pedido.numero_final < pedido.numero_inicial) throw new Recusa(422, 'PEDIDO_INVALIDO', 'numero_final menor que numero_inicial');
    const chave = `${tenant.id}|${modelo.rota}|${pedido.referencia}`;
    const hash = hashCanonico(body);
    const anterior = inutilizacoes.get(chave);
    if (anterior) {
      if (anterior.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'a mesma referência já existe com corpo diferente; nada foi alterado');
      responderJson(response, method, path, 200, { ...anterior.resposta, ja_existia: true });
      return;
    }
    const resposta = {
      modelo: modelo.rota, referencia: pedido.referencia, ambiente: pedido.ambiente, estado: 'homologada', ja_existia: false, serie: pedido.serie, numero_inicial: pedido.numero_inicial,
      numero_final: pedido.numero_final, rejeicao: null,
      prova: { cStat: '102', xMotivo: 'SIMULACAO: Inutilizacao de numero homologado', nProt: protocoloSintetico(15), dhRecbto: isoBrasilia(opcoes.agora()) },
    };
    inutilizacoes.set(chave, { hash, resposta, chaveSerie: chaveSerie(tenant, modelo.rota, pedido.serie), inicio: pedido.numero_inicial, fim: pedido.numero_final });
    responderJson(response, method, path, 201, resposta);
  };

  const lerSerie = (modelo: ModeloSimulado, serie: number, { tenant, method, path, response }: Entrada): void => {
    if (!modelo.servicosDeNumero) throw new Recusa(409, 'CAPACIDADE_INDISPONIVEL', `série não é consultada no modelo ${modelo.rota}`);
    const chave = chaveSerie(tenant, modelo.rota, serie);
    const dela = [...documentos.values()].filter((doc) => chaveSerie(doc.tenant, doc.modelo.rota, doc.pedido.serie) === chave);
    const com = (...estados: string[]) => dela.filter((doc) => estados.includes(doc.estado)).map((doc) => doc.numero);
    const inutilizadas = [...inutilizacoes.values()].filter((item) => item.chaveSerie === chave).map(({ inicio, fim }) => ({ inicio, fim }));
    const autorizados = com('autorizado', 'cancelado', 'encerrado');
    responderJson(response, method, path, 200, {
      modelo: modelo.rota, serie, proximo_numero: numeracao.get(chave) ?? 1, ultimo_autorizado: autorizados.length > 0 ? Math.max(...autorizados) : null, denegados: com('denegado'),
      em_aberto: com('processando', 'situacao_incerta', 'em_contingencia'), inutilizadas, em_inutilizacao: [], inutilizacao_disponivel: dela.length > 0 ? true : null,
      lacunas: faixas(com('rejeitado', 'erro_envio').filter((numero) => !autorizados.includes(numero) && !inutilizadas.some((faixa) => numero >= faixa.inicio && numero <= faixa.fim))),
    });
  };

  const rotasDocumento = (modelo: ModeloSimulado, resto: string, entrada: Entrada): boolean => {
    const { tenant, method, path, response } = entrada;
    const match = /^\/documentos\/([^/]+)(\/reconsultar|\/xml|\/pdf|\/eventos|\/eventos\/([a-z_]+)\/(\d{1,3})\/xml|\/eventos\/([^/]+)\/reconsultar)?$/u.exec(resto);
    if (!match) return false;
    const [, referencia, acao = '', tipoEvento, seqEvento, eventoReconsultado] = match;
    if (!referenciaValida(referencia)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'referencia fora do formato');
    const doc = documentos.get(chaveDoc(tenant, modelo.rota, referencia));
    if (!doc) {
      // O emissor não declara `pode_ter_sido_processada` no 404 (pedido em aberto); só quando o teste liga o campo vem.
      throw new Recusa(404, 'DOCUMENTO_NAO_ENCONTRADO', 'a referência informada não corresponde a documento deste tenant', [],
        tenant.pedidosEmAberto.has('404_declara_nao_processado') ? { pode_ter_sido_processada: false } : {});
    }
    if (tipoEvento && method === 'GET') {
      const achado = doc.eventos.find((item) => item.tipo === tipoEvento && item.seq === Number(seqEvento));
      if (!achado?.xml) throw new Recusa(404, 'EVENTO_NAO_ENCONTRADO', 'evento não encontrado');
      enviarXml(response, achado.xml);
      return true;
    }
    // A reconsulta do evento não existe na NFCom nem na NFGas (contrato publicado).
    if (eventoReconsultado && method === 'POST' && modelo.rota !== 'nfcom' && modelo.rota !== 'nfgas') {
      const achado = doc.eventos.find((item) => item.idempotencia === decodeURIComponent(eventoReconsultado));
      if (!achado) throw new Recusa(404, 'EVENTO_NAO_ENCONTRADO', 'evento não encontrado');
      responderJson(response, method, path, 200, saidaEvento(achado, true));
      return true;
    }
    switch (`${method} ${acao}`) {
      case 'POST /reconsultar':
        reconsultar(doc);
        responderJson(response, method, path, 200, saida(doc));
        return true;
      case 'GET ':
        responderJson(response, method, path, 200, saida(doc));
        return true;
      case 'GET /xml':
      case 'GET /pdf':
        if (!ESTADOS_COM_XML.has(doc.estado) || !doc.xml) throw new Recusa(409, 'DOCUMENTO_SEM_XML_AUTORIZADO', `documento ${doc.estado} não tem XML autorizado`);
        if (acao === '/xml') enviarXml(response, doc.xml);
        else {
          responder(response, 200, pdfSintetico([
            'SIMULAÇÃO — SEM VALOR FISCAL', `${modelo.representacao} SINTETICO gerado pelo simulador do DZ23 (SIMULADOR-DZ23)`, `Chave: ${doc.chave ?? ''}`,
            `Numero: ${doc.numero}   Situacao: ${doc.estado}`,
          ]), { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${modelo.rota}-${referencia}.pdf"` });
        }
        return true;
      case 'POST /eventos':
        evento(doc, entrada);
        return true;
      case 'GET /eventos':
        responderJson(response, method, path, 200, doc.eventos.map((item) => saidaEvento(item)));
        return true;
      default:
        responder(response, 405, { detail: 'Method Not Allowed' });
        return true;
    }
  };

  const rotear = (entrada: Entrada): boolean => {
    const { tenant, method, path, rawBodyInvalid, response } = entrada;
    if (rawBodyInvalid) throw new RecusaDeFormato([{ loc: ['body'], msg: 'JSON decode error', type: 'json_invalid' }]);
    if (path === '/v2/capacidades' && method === 'GET') {
      responder(response, 200, capacidades(tenant));
      return true;
    }
    if (path.startsWith('/v2/recebidos')) return rotasRecebidos(entrada);
    const match = /^\/v2\/([a-z0-9-]+)(\/.*)$/u.exec(path);
    if (!match) return false;
    const [, rota, resto] = match as unknown as [string, string, string];
    if (MODELOS_SEM_MOTOR.includes(rota)) throw new Recusa(501, 'MODELO_SEM_MOTOR', `o modelo ${rota} não tem motor no contrato v2`);
    const modelo = modeloPorRota(rota);
    if (!modelo) return false;
    const serie = /^\/series\/(\d{1,3})$/u.exec(resto);
    if (resto === '/documentos' && method === 'POST') emitir(modelo, entrada);
    else if (resto === '/inutilizacoes' && method === 'POST') inutilizar(modelo, entrada);
    else if (serie && method === 'GET') lerSerie(modelo, Number(serie[1]), entrada);
    else return rotasDocumento(modelo, resto, entrada);
    return true;
  };

  return {
    handle: (entrada) => {
      try {
        return rotear(entrada);
      } catch (erro) {
        if (erro instanceof RecusaDeFormato) {
          responder(entrada.response, 422, { type: 'https://opennotas.dev/errors/validacao', title: 'Requisição inválida', status: 422, detail: erro.campos });
          return true;
        }
        if (erro instanceof Recusa) {
          responder(entrada.response, erro.status, problema(erro.status, erro.codigo, erro.mensagem, { detalhes: erro.detalhes, instance: entrada.path, ...erro.extra }));
          return true;
        }
        throw erro;
      }
    },
  };
}
