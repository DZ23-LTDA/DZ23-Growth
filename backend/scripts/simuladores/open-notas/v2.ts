/**
 * F4-D3b (DEC-69): rotas `/v2` do simulador do `open_notas_br` — o contrato de `planos/open-notas-br-requisitos-dz23.md`
 * (ONB-002 a ONB-091) para TODOS os modelos com motor, no modo `simulacao` do serviço (ONB-070): sem rede, autoridade
 * `simulador`, `tpAmb` 2, PDF com a faixa "SIMULAÇÃO — SEM VALOR FISCAL". Tudo SINTÉTICO.
 *
 *  - envelope e ONB-013 (unidades, totais, NBR 5891) → recusa 422 SEM transmitir (`envelope.ts`, `modelos/*`);
 *  - idempotência da ONB-021 (tabela inteira): 201 nova · 200 `ja_existia` sem retransmitir · 409 conflito · 409 em
 *    andamento · `substitui_referencia` só de tentativa que terminou sem nota · reconsulta de situação incerta e reenvio
 *    com a MESMA referência (mesmo número e chave) depois de a "autoridade" dizer que não recebeu;
 *  - estados com prova (ONB-030 a 033), eventos (ONB-040/041, `eventos.ts`), XML com `X-Sha256` e PDF (ONB-050/051),
 *    capacidades por modelo (ONB-003/210), recebidos (§4) e aviso assinado (ONB-060, `webhook.ts`);
 *  - regras de teste pelo final da referência (`regras-teste.ts`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { conferirEvento, eventosDoModelo, type DefinicaoEvento } from './eventos.js';
import { Recusa, conferir, ehObjeto, hashCanonico, pegar, referenciaValida, validarEnvelope, type Envelope } from './envelope.js';
import { MODELOS_SEM_MOTOR, MODELOS_SIMULADOS, modeloPorRota, type ModeloSimulado } from './modelos/index.js';
import { conferirReferencias } from './referencias.js';
import {
  chave44Sintetica,
  chave50Sintetica,
  codigoVerificacaoSintetico,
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
/** Só substitui tentativa que terminou SEM nota (ONB-021). */
const ESTADOS_SUBSTITUIVEIS: ReadonlySet<string> = new Set(['rejeitado', 'erro_envio', 'denegado']);

interface EventoSimulado {
  tipo: string;
  seq: number;
  idempotencia: string;
  hash: string;
  prova: Record<string, unknown>;
  xml: string;
  resposta: Record<string, unknown>;
}

/**
 * FIX-O18 (R3): pedido de cancelamento que a autoridade recusou (fora do prazo, cStat 501). Fica na listagem de eventos
 * (`GET …/eventos`, `estado: rejeitado` + `rejeicao`), como a reconsulta do DZ23 lê; o pedido em si continua respondendo a recusa.
 */
interface EventoRecusado {
  tipo: string;
  seq: number;
  idempotencia: string;
  hash: string;
  recusa: Recusa;
  rejeicao: { cStat: string; xMotivo: string };
}

interface DocSimulado {
  tenant: TenantSimulado;
  modelo: ModeloSimulado;
  referencia: string;
  hash: string;
  envelope: Envelope;
  estado: string;
  prova: Record<string, unknown> | null;
  provaEvento: Record<string, unknown> | null;
  rejeicao: Record<string, unknown> | null;
  erro: Record<string, unknown> | null;
  numero: number;
  serie: number;
  chave: string | null;
  codigoVerificacao: string | null;
  criadoEm: number;
  autorizadoEm: number | null;
  reconsultas: number;
  regra: RegraTeste | null;
  emVoo: boolean;
  reenviavel: boolean;
  retransmissoes: number;
  substitui: string | null;
  substituidaPor: string | null;
  avisoSeq: number;
  xml: string | null;
  apurado: Record<string, number> | null;
  eventos: EventoSimulado[];
  eventosRecusados: EventoRecusado[];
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
  /** F7-ON-AUTO: número único por CNPJ, modelo e série entre TODAS as contas (como a SEFAZ). */
  autoridadeCompartilhada?: boolean;
}

export interface RotasV2 {
  /** Trata a rota `/v2/*` autenticada; devolve false se não for dela. */
  handle(input: { tenant: TenantSimulado; method: string; path: string; url: URL; headers: Record<string, string>; body: unknown; rawBodyInvalid: boolean; request: IncomingMessage; response: ServerResponse }): boolean;
}

export function versaoV2(): Record<string, unknown> {
  return {
    api: '2.0.0-simulador-dz23', contrato_dz23: 2, commit: 'simulador-dz23',
    leiautes: MODELOS_SIMULADOS.map((modelo) => ({ modelo: modelo.rota, ...modelo.leiaute })),
  };
}

export function problema(status: number, codigo: string, mensagem: string, extra: { detalhes?: unknown[]; pode?: boolean; [key: string]: unknown } = {}): Record<string, unknown> {
  const { detalhes, pode, ...resto } = extra;
  return {
    codigo, status, titulo: codigo.replaceAll('_', ' ').toLowerCase(), mensagem,
    proxima_acao: RETRYABLE.has(codigo) ? 'tente de novo mais tarde (reconsulte antes de reenviar)' : 'corrija o pedido',
    retryable: RETRYABLE.has(codigo), origem: 'OPEN_NOTAS_BR_SIMULADOR',
    pode_ter_sido_processada: pode ?? false, detalhes: detalhes ?? [], ...resto,
  };
}

/**
 * FIX-O19 (T8): o próximo `nSeqEvento` do documento para o tipo de evento — sequência única por documento e tipo (como o
 * nSeqEvento da autoridade, por tpEvento), contando os registrados E os recusados: duas recusas seguidas não repetem o número.
 */
function proximoSeqEvento(doc: DocSimulado, tipo: string): number {
  return doc.eventos.filter((item) => item.tipo === tipo).length + doc.eventosRecusados.filter((item) => item.tipo === tipo).length + 1;
}

function responder(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const json = !Buffer.isBuffer(body) && typeof body !== 'string';
  const type = headers['content-type'] ?? (json ? (status >= 400 ? 'application/problem+json; charset=utf-8' : 'application/json; charset=utf-8') : 'text/plain; charset=utf-8');
  response.writeHead(status, { ...headers, 'content-type': type, 'content-length': text.length });
  response.end(text);
}

function recusar(response: ServerResponse, erro: Recusa): void {
  responder(response, erro.status, problema(erro.status, erro.codigo, erro.mensagem, { detalhes: erro.detalhes, ...erro.extra }));
}

export function criarRotasV2(opcoes: OpcoesV2): RotasV2 {
  const documentos = new Map<string, DocSimulado>();
  const numeracao = new Map<string, number>();
  const lacunas = new Map<string, number[]>();
  const inutilizacoes = new Map<string, { hash: string; resposta: Record<string, unknown> }>();
  const recebidosPorTenant = new Map<string, Recebido[]>();
  const manifestacoes = new Map<string, { hash: string; resposta: Record<string, unknown> }>();

  const chaveDoc = (tenant: TenantSimulado, rota: string, referencia: string) => `${tenant.id}|${rota}|${referencia}`;
  const chaveSerie = (tenant: TenantSimulado, rota: string, serie: number) => `${tenant.id}|${rota}|${serie}`;

  const serieDe = (envelope: Envelope): number => {
    const valor = pegar(envelope.documento, 'ide.serie').find((item) => typeof item === 'string' || typeof item === 'number');
    const numero = Number(valor ?? 1);
    return Number.isInteger(numero) && numero >= 0 && numero <= 999 ? numero : 1;
  };

  /** F7-ON-AUTO: números que a autoridade já autorizou, por CNPJ, modelo e série. */
  const usados = new Set<string>();
  const chaveAutoridade = (doc: DocSimulado) => `${String(doc.envelope.emitente.CNPJ ?? '')}|${doc.modelo.rota}|${doc.serie}|${doc.numero}`;

  /** F4-E5: referências cujo 1º pedido "caiu" (regra PERDIDO): o 2º é processado. */
  const perdidos = new Set<string>();
  /** A regra CONTING só vale onde o modelo tem contingência (ONB-043); nos outros, o simulador não inventa contingência. */
  const emContingencia = (doc: DocSimulado): boolean => doc.regra === 'CONTING' && doc.modelo.contingencia.length > 0;

  /**
   * cUF da chave = UF do EMITENTE: o ide.cUF informado; sem ele, os 2 primeiros dígitos do município IBGE do emitente
   * (enderEmit.cMun) ou do fato gerador (ide.cMunFG) — FIX-O15 2c. FIX-O16 (6): sem nenhum deles, `undefined` e a recepção
   * RECUSA (leiaute sem a UF do emitente), como o emissor real; antes caía em '52' fixo.
   */
  const ufDoEmitente = (envelope: Envelope): string | undefined => {
    const ufIbge = (valor: unknown, formato: RegExp) => (typeof valor === 'string' && formato.test(valor) ? valor.slice(0, 2) : undefined);
    return pegar(envelope.documento, 'ide.cUF').map((item) => ufIbge(item, /^\d{2}$/u)).find(Boolean)
      ?? pegar(envelope.emitente, 'enderEmit.cMun').map((item) => ufIbge(item, /^[1-5]\d{6}$/u)).find(Boolean)
      ?? pegar(envelope.documento, 'ide.cMunFG').map((item) => ufIbge(item, /^[1-5]\d{6}$/u)).find(Boolean);
  };

  const reservar = (doc: DocSimulado): void => {
    const chave = chaveSerie(doc.tenant, doc.modelo.rota, doc.serie);
    doc.numero = numeracao.get(chave) ?? 1;
    numeracao.set(chave, doc.numero + 1);
    const cnpj = String(doc.envelope.emitente.CNPJ ?? doc.envelope.emitente.CPF ?? doc.tenant.cnpj);
    if (doc.modelo.prova === 'chave44') {
      // A UF já foi conferida na recepção (`ufDoEmitente`; sem ela o pedido é recusado antes de reservar).
      const cUF = ufDoEmitente(doc.envelope) ?? '';
      doc.chave = chave44Sintetica({
        cUF, dhEmi: doc.envelope.dhEmi, cnpj, mod: doc.modelo.mod ?? '55', serie: doc.serie,
        numero: doc.numero, tpEmis: emContingencia(doc) ? '9' : '1',
      });
    } else if (doc.modelo.prova === 'chave50') {
      const municipio = pegar(doc.envelope.documento, 'cLocEmi').find((item) => typeof item === 'string' && /^\d{7}$/u.test(item));
      doc.chave = chave50Sintetica(typeof municipio === 'string' ? municipio : '9900001', cnpj, doc.numero, doc.envelope.dhEmi);
    } else {
      doc.codigoVerificacao = codigoVerificacaoSintetico();
    }
  };

  const provaDe = (doc: DocSimulado, agora: number): Record<string, unknown> => {
    if (doc.modelo.prova === 'chave44') {
      return {
        cStat: doc.modelo.cStatAutorizado, xMotivo: 'Autorizado o uso (SIMULADOR-DZ23, SINTETICO)', nProt: protocoloSintetico(doc.modelo.digitosProtocolo ?? 15),
        chave: doc.chave, tpAmb: '2', dhRecbto: isoBrasilia(agora), digVal: digValSintetico(`${doc.chave}|${doc.hash}`),
      };
    }
    if (doc.modelo.prova === 'chave50') return { cStat: '100', chave: doc.chave, nNFSe: String(doc.numero), dhProc: isoBrasilia(agora), tpAmb: '2' };
    return { numero: `2026${String(doc.numero).padStart(9, '0')}`, codigoVerificacao: doc.codigoVerificacao, dataEmissao: isoBrasilia(agora), tpAmb: '2' };
  };

  const xmlDe = (doc: DocSimulado): string => xmlAutorizadoSintetico({
    procRoot: doc.modelo.procRoot, docRoot: doc.modelo.docRoot, chave: doc.chave ?? doc.codigoVerificacao ?? doc.referencia,
    cnpj: String(doc.envelope.emitente.CNPJ ?? doc.envelope.emitente.CPF ?? ''), dhEmi: doc.envelope.dhEmi, prova: doc.prova ?? {},
    extra: `<mod>${doc.modelo.mod ?? doc.modelo.rota}</mod><nDoc>${doc.numero}</nDoc>`,
  });

  const autorizar = (doc: DocSimulado): void => {
    const agora = opcoes.agora();
    doc.estado = 'autorizado';
    usados.add(chaveAutoridade(doc));
    doc.prova = provaDe(doc, agora);
    doc.autorizadoEm = agora;
    doc.rejeicao = null;
    doc.erro = null;
    doc.xml = xmlDe(doc);
    if (doc.modelo.apurar) doc.apurado = doc.modelo.apurar(doc.envelope.documento);
  };

  const avisar = (doc: DocSimulado, evento = 'documento.estado_alterado'): void => {
    if (!opcoes.segredoAviso) return;
    doc.avisoSeq += 1;
    const montado = montarAviso(opcoes.segredoAviso, evento, {
      modelo: doc.modelo.rota, referencia: doc.referencia, estado: doc.estado, sequencia_aviso: doc.avisoSeq, ocorrido_em: isoBrasilia(opcoes.agora()),
    }, Date.now());
    const aviso: AvisoSimulado = { url: opcoes.urlAviso, body: montado.body, headers: montado.headers, entregue: opcoes.urlAviso ? null : false };
    opcoes.avisos.push(aviso);
    entregarAviso(aviso);
  };

  const saida = (doc: DocSimulado, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    modelo: doc.modelo.rota,
    referencia: doc.referencia,
    substitui_referencia: doc.substitui,
    substituida_por: doc.substituidaPor,
    estado: doc.estado,
    prova: doc.prova,
    prova_evento: doc.provaEvento,
    rejeicao: doc.rejeicao,
    erro: doc.erro,
    // F4-E5: o que o emissor informa da contingência (modalidade do modelo, entrada e motivo), só enquanto durar.
    ...(doc.estado === 'em_contingencia' ? {
      contingencia: { modalidade: doc.modelo.contingencia[0] ?? null, dhCont: isoBrasilia(doc.criadoEm), xJust: 'Autoridade normal indisponivel (SINTETICO SIMULADOR-DZ23)' },
    } : {}),
    autoridade: 'simulador',
    ambiente: 'simulacao',
    leiaute: doc.modelo.leiaute,
    calculo: doc.envelope.calculo,
    numero: doc.numero,
    serie: doc.serie,
    ...(doc.apurado ? { apurado_pela_autoridade: doc.apurado } : {}),
    criado_em: isoBrasilia(doc.criadoEm),
    ja_existia: false,
    ...extra,
  });

  /** Aplica a regra de teste à transmissão; devolve o que responder (ou null = a resposta é tratada aqui). */
  const transmitir = (doc: DocSimulado, request: IncomingMessage, response: ServerResponse, status: number, extra: Record<string, unknown>): void => {
    opcoes.contador.transmissions += 1;
    const primeira = doc.retransmissoes === 0;
    if (opcoes.autoridadeCompartilhada && usados.has(chaveAutoridade(doc))) {
      // Como o motor: 539 nunca é recusa simples (a original pode ser esta); quem decide é a consulta pela chave.
      doc.estado = 'situacao_incerta';
      doc.rejeicao = { cStat: '539', xMotivo: `Rejeicao: Duplicidade de NF-e com diferenca na Chave de Acesso [chNFe:${'9'.repeat(44)}] (SINTETICO)` };
      avisar(doc);
      responder(response, status, saida(doc, extra));
      return;
    }
    switch (primeira ? doc.regra : null) {
      case 'REJ':
        doc.estado = 'rejeitado';
        doc.rejeicao = { cStat: '999', xMotivo: 'Rejeicao SINTETICA do simulador (SIMULADOR-DZ23)' };
        break;
      case 'DENEG': {
        doc.estado = 'denegado';
        doc.rejeicao = { cStat: '302', xMotivo: 'Uso Denegado: irregularidade fiscal do destinatario (SINTETICO)' };
        const chave = chaveSerie(doc.tenant, doc.modelo.rota, doc.serie);
        lacunas.set(chave, [...(lacunas.get(chave) ?? []), doc.numero]);
        break;
      }
      case 'PROC':
        doc.estado = 'processando';
        break;
      case 'CONTING':
        if (!emContingencia(doc)) {
          autorizar(doc);
          break;
        }
        doc.estado = 'em_contingencia';
        doc.xml = xmlDe(doc);
        break;
      case 'AMBIGUO':
        doc.estado = 'situacao_incerta';
        avisar(doc);
        responder(response, 504, problema(504, 'AUTORIZADOR_TIMEOUT', 'a autoridade não respondeu a tempo; o documento pode ter sido processado (SINTETICO)', { pode: true, referencia: doc.referencia }));
        return;
      default:
        autorizar(doc);
    }
    avisar(doc);
    if (primeira && doc.regra === 'QUEDA') {
      request.socket.destroy();
      return;
    }
    if (primeira && doc.regra === 'LENTO' && opcoes.slowDelayMs > 0) {
      doc.emVoo = true;
      const timer = setTimeout(() => {
        doc.emVoo = false;
        responder(response, status, saida(doc, extra));
      }, opcoes.slowDelayMs);
      response.on('close', () => {
        clearTimeout(timer);
        doc.emVoo = false;
      });
      return;
    }
    responder(response, status, saida(doc, extra));
  };

  const emitir = (tenant: TenantSimulado, modelo: ModeloSimulado, headers: Record<string, string>, body: unknown, request: IncomingMessage, response: ServerResponse): void => {
    const envelope = validarEnvelope(body);
    // F7-ON-AUTO: a chave sem escopos da conta recém-criada não transmite, nem em homologação.
    if (tenant.escopos === null || (tenant.escopos && !tenant.escopos.includes('emissao'))) throw new Recusa(403, 'ESCOPO_INSUFICIENTE', 'a chave não tem o escopo de emissão');
    if (tenant.escopos && tenant.cnpj === '') throw new Recusa(422, 'CERTIFICADO_AUSENTE', 'a conta não tem certificado A1');
    if (headers['idempotency-key'] !== envelope.referencia) {
      throw new Recusa(422, 'IDEMPOTENCIA_CABECALHO_DIVERGENTE', 'o cabeçalho Idempotency-Key tem de ser igual à referencia');
    }
    if (envelope.ambiente === 'producao') throw new Recusa(403, 'AMBIENTE_PRODUCAO_NAO_HABILITADO', 'o simulador nunca emite em produção');
    if (envelope.ambiente !== 'simulacao') throw new Recusa(409, 'CAPACIDADE_INDISPONIVEL', 'o simulador só atende o ambiente simulacao (homologação é do serviço real)');
    const hash = hashCanonico(envelope);
    const existente = documentos.get(chaveDoc(tenant, modelo.rota, envelope.referencia));
    if (existente) {
      if (existente.emVoo) throw new Recusa(409, 'IDEMPOTENCIA_EM_ANDAMENTO', 'o pedido anterior com esta referência ainda está em processamento');
      if (existente.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'esta referência já foi usada com outro corpo; nada mudou', [], { hash_guardado: existente.hash, hash_recebido: hash });
      if (existente.reenviavel) {
        existente.reenviavel = false;
        existente.retransmissoes += 1;
        transmitir(existente, request, response, 200, { ja_existia: true, retransmitido: true });
        return;
      }
      responder(response, 200, saida(existente, { ja_existia: true }));
      return;
    }
    let anterior: DocSimulado | undefined;
    if (envelope.substitui_referencia) {
      if (envelope.substitui_referencia === envelope.referencia) throw new Recusa(422, 'PEDIDO_INVALIDO', 'substitui_referencia igual à referencia');
      anterior = documentos.get(chaveDoc(tenant, modelo.rota, envelope.substitui_referencia));
      if (!anterior) throw new Recusa(422, 'PEDIDO_INVALIDO', 'substitui_referencia não existe para este modelo');
      if (!ESTADOS_SUBSTITUIVEIS.has(anterior.estado) || anterior.reenviavel || anterior.substituidaPor) {
        throw new Recusa(409, 'TENTATIVA_ANTERIOR_NAO_FINAL', `a tentativa anterior está ${anterior.estado}; só se substitui tentativa que terminou sem nota`);
      }
    }
    const emitente = String(envelope.emitente.CNPJ ?? envelope.emitente.CPF ?? '').toUpperCase();
    if (emitente.slice(0, 8) !== tenant.cnpj.slice(0, 8)) {
      throw new Recusa(422, 'CERTIFICADO_CNPJ_BASE_DIVERGENTE', 'CNPJ-Base do emitente difere do CNPJ-Base do certificado (regra 213 do MOC 7.0)');
    }
    conferir(envelope.documento, modelo.conferencias, envelope.emitente);
    conferirReferencias(modelo, envelope.documento);
    if (modelo.prova === 'chave44' && ufDoEmitente(envelope) === undefined) {
      throw new Recusa(422, 'PEDIDO_INVALIDO', 'UF do emitente ausente: informe ide.cUF (código IBGE da UF do emitente) ou enderEmit.cMun',
        [{ campo: 'ide.cUF', problema: 'obrigatório' }]);
    }
    const regra = regraDaReferencia(envelope.referencia, opcoes.regrasForcadas);
    const chavePerdido = chaveDoc(tenant, modelo.rota, envelope.referencia);
    if (regra === 'PERDIDO' && !perdidos.has(chavePerdido)) {
      // F4-E5: o pedido "não chega": nada é guardado nem transmitido; a conexão cai sem resposta.
      perdidos.add(chavePerdido);
      request.socket.destroy();
      return;
    }

    const doc: DocSimulado = {
      tenant, modelo, referencia: envelope.referencia, hash, envelope, estado: 'recebido', prova: null, provaEvento: null, rejeicao: null,
      erro: null, numero: 0, serie: serieDe(envelope), chave: null, codigoVerificacao: null, criadoEm: opcoes.agora(), autorizadoEm: null,
      reconsultas: 0, regra, emVoo: false, reenviavel: false, retransmissoes: 0,
      substitui: envelope.substitui_referencia, substituidaPor: null, avisoSeq: 0, xml: null, apurado: null, eventos: [], eventosRecusados: [],
    };
    documentos.set(chaveDoc(tenant, modelo.rota, doc.referencia), doc);
    if (anterior) anterior.substituidaPor = doc.referencia;
    reservar(doc);
    transmitir(doc, request, response, 201, {});
  };

  const reconsultar = (doc: DocSimulado): void => {
    const antes = doc.estado;
    if (doc.estado === 'processando' || doc.estado === 'em_contingencia') {
      doc.reconsultas += 1;
      if (doc.reconsultas >= 2) autorizar(doc);
    } else if (doc.estado === 'situacao_incerta' && doc.rejeicao?.cStat === '539') {
      // A consulta pela chave DESTA nota responde 217 (não consta): ela não saiu; o motivo original fica em `rejeicao`.
      doc.estado = 'erro_envio';
    } else if (doc.estado === 'situacao_incerta' && doc.regra === 'AMBIGUO' && doc.retransmissoes === 0) {
      doc.estado = 'erro_envio';
      doc.reenviavel = true;
      doc.erro = { codigo: 'NAO_RECEBIDO_PELA_AUTORIDADE', mensagem: 'A autoridade não recebeu o documento (SINTETICO); reenvie com a mesma referência.', reenvio_mesma_referencia: true };
    }
    if (doc.estado !== antes) avisar(doc);
  };

  const evento = (doc: DocSimulado, headers: Record<string, string>, body: unknown, response: ServerResponse): void => {
    if (!ehObjeto(body)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'corpo do evento inválido');
    const idempotencia = body.idempotencia;
    if (typeof idempotencia !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/u.test(idempotencia)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'idempotencia do evento obrigatória');
    if (headers['idempotency-key'] !== undefined && headers['idempotency-key'] !== idempotencia) throw new Recusa(422, 'IDEMPOTENCIA_CABECALHO_DIVERGENTE', 'Idempotency-Key diferente da idempotencia do evento');
    const hash = hashCanonico(body);
    const repetido = doc.eventos.find((item) => item.idempotencia === idempotencia);
    if (repetido) {
      if (repetido.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'esta chave de evento já foi usada com outro corpo');
      responder(response, 200, repetido.resposta);
      return;
    }
    const recusado = doc.eventosRecusados.find((item) => item.idempotencia === idempotencia);
    if (recusado) {
      if (recusado.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'esta chave de evento já foi usada com outro corpo');
      throw recusado.recusa;
    }
    const agora = opcoes.agora();
    let definicao: DefinicaoEvento;
    try {
      definicao = conferirEvento(doc.modelo.rota, body.tipo, body.dados, doc.estado, doc.autorizadoEm, agora);
    } catch (erro) {
      // FIX-O18 (R3): o cancelamento fora do prazo é recusado pela AUTORIDADE (o pedido chegou a ela): fica na listagem de eventos.
      if (erro instanceof Recusa && erro.codigo === 'EVENTO_FORA_DO_PRAZO' && body.tipo === 'cancelamento') {
        doc.eventosRecusados.push({
          tipo: 'cancelamento', seq: proximoSeqEvento(doc, 'cancelamento'), idempotencia, hash, recusa: erro,
          rejeicao: { cStat: '501', xMotivo: 'Rejeição: prazo de cancelamento superior ao previsto na legislação (SINTETICO)' },
        });
      }
      throw erro;
    }
    const tipo = String(body.tipo);
    const seq = proximoSeqEvento(doc, tipo);
    // FIX-O13 (item 7b): a NFS-e (Nacional e municipal) não tem nProt na AUTORIZAÇÃO, mas o evento registrado tem o número
    // dele (ONB-031 "protocolo do evento"; rota ONB-052 "XML do evento com o protocolo do evento"): a prova e o XML do
    // evento levam um protocolo SINTÉTICO de 15 dígitos (antes não levavam, e o DZ23 recusava o XML do cancelamento).
    const prova: Record<string, unknown> = doc.modelo.digitosProtocolo === null
      ? { tpEvento: definicao.tpEvento, nSeqEvento: seq, nProt: protocoloSintetico(15), cStat: '135', xMotivo: 'Evento registrado (SINTETICO)', dhProc: isoBrasilia(agora) }
      : { tpEvento: definicao.tpEvento, nSeqEvento: seq, nProt: protocoloSintetico(doc.modelo.digitosProtocolo), cStat: '135', xMotivo: 'Evento registrado e vinculado (SINTETICO)', dhRegEvento: isoBrasilia(agora) };
    // F4-FIX-O8 (item 6): a prova do evento de nota com chave traz a chave da nota e o ambiente (o DZ23 exige).
    if (doc.chave !== null) prova.chave = doc.chave;
    prova.tpAmb = '2';
    if (definicao.efeito) {
      doc.estado = definicao.efeito;
      doc.provaEvento = prova;
    }
    const xml = xmlEventoSintetico({ chave: doc.chave ?? doc.referencia, prova });
    const resposta = { tipo, estado: 'registrado', prova, documento: saida(doc) };
    doc.eventos.push({ tipo, seq, idempotencia, hash, prova, xml, resposta });
    avisar(doc, 'evento.registrado');
    responder(response, 201, resposta);
  };

  const enviarXml = (response: ServerResponse, xml: string): void => {
    const bytes = Buffer.from(xml, 'utf8');
    const sha = sha256Hex(bytes);
    responder(response, 200, bytes, { 'content-type': 'application/xml; charset=utf-8', etag: `"${sha}"`, 'x-sha256': sha });
  };

  const recebidosDo = (tenant: TenantSimulado): Recebido[] => {
    let lista = recebidosPorTenant.get(tenant.id);
    if (!lista) {
      lista = recebidosSinteticos();
      recebidosPorTenant.set(tenant.id, lista);
    }
    return lista;
  };

  const rotasRecebidos = (tenant: TenantSimulado, method: string, path: string, url: URL, headers: Record<string, string>, body: unknown, response: ServerResponse): boolean => {
    if (path === '/v2/recebidos' && method === 'GET') {
      const modelo = url.searchParams.get('modelo');
      const limite = Math.min(Math.max(Number(url.searchParams.get('limite') ?? '50') || 50, 1), 200);
      const cursor = url.searchParams.get('cursor');
      const inicio = cursor ? Number(Buffer.from(cursor, 'base64url').toString('utf8')) : 0;
      if (!Number.isInteger(inicio) || inicio < 0) throw new Recusa(422, 'PEDIDO_INVALIDO', 'cursor inválido');
      const todos = recebidosDo(tenant).filter((item) => !modelo || item.modelo === modelo);
      const pagina = todos.slice(inicio, inicio + limite);
      const fim = inicio + pagina.length;
      responder(response, 200, { itens: pagina, proximo_cursor: fim < todos.length ? Buffer.from(String(fim)).toString('base64url') : null, lacunas: [], completo: true });
      return true;
    }
    if (path === '/v2/recebidos/sincronizar' && method === 'POST') {
      responder(response, 202, { sincronizado_em: isoBrasilia(opcoes.agora()), novos: 0 });
      return true;
    }
    const match = /^\/v2\/recebidos\/([0-9A-Z]{44,50})\/(manifestacao|xml)$/u.exec(path);
    if (!match) return false;
    const [, chave, acao] = match;
    const item = recebidosDo(tenant).find((entry) => entry.chave === chave);
    if (!item) throw new Recusa(404, 'DOCUMENTO_NAO_ENCONTRADO', 'recebido não encontrado');
    if (acao === 'xml' && method === 'GET') {
      // FIX-O13 (item 7a): XML completo SINTÉTICO no leiaute do modelo (o DZ23 confere e guarda), não mais uma marcação.
      enviarXml(response, xmlRecebidoSintetico(item, tenant.cnpj));
      return true;
    }
    if (acao === 'manifestacao' && method === 'POST') {
      if (item.modelo !== 'nfe') throw new Recusa(422, 'EVENTO_INEXISTENTE_NO_MODELO', 'manifestação do destinatário só existe na NF-e');
      if (!ehObjeto(body) || typeof body.tipo !== 'string' || !Object.hasOwn(MANIFESTACAO_TP_EVENTO, body.tipo)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'tipo de manifestação inválido');
      if (body.tipo === 'nao_realizada' && (typeof body.justificativa !== 'string' || body.justificativa.length < 15 || body.justificativa.length > 255)) {
        throw new Recusa(422, 'PEDIDO_INVALIDO', 'justificativa de 15 a 255 caracteres');
      }
      const idempotencia = typeof body.idempotencia === 'string' ? body.idempotencia : headers['idempotency-key'] ?? '';
      const chaveIdem = `${tenant.id}|${chave}|${idempotencia}`;
      const hash = hashCanonico(body);
      const anterior = manifestacoes.get(chaveIdem);
      if (anterior) {
        if (anterior.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'manifestação repetida com outro corpo');
        responder(response, 200, anterior.resposta);
        return true;
      }
      const resposta = {
        estado: 'registrado',
        prova: { tpEvento: MANIFESTACAO_TP_EVENTO[body.tipo], nSeqEvento: 1, nProt: protocoloSintetico(15), cStat: '135', xMotivo: 'Evento registrado (SINTETICO)', dhRegEvento: isoBrasilia(opcoes.agora()), chave: item.chave, tpAmb: '2' },
      };
      item.manifestacao = body.tipo;
      // FIX-O13 (item 7a): com ciência ou confirmação, a SEFAZ passa a distribuir a NF-e COMPLETA (procNFe) num NSU novo; o
      // simulador acrescenta o documento completo ao fim da distribuição do tenant (a captura seguinte baixa o XML).
      if (item.modelo === 'nfe' && item.tipo === 'resumo' && (body.tipo === 'ciencia' || body.tipo === 'confirmacao')) {
        const lista = recebidosDo(tenant);
        const ultimo = lista.reduce((maior, entrada) => (entrada.nsu > maior ? entrada.nsu : maior), '0');
        const nsu = String(BigInt(ultimo) + 1n).padStart(ultimo.length, '0');
        lista.push({ ...item, nsu, tipo: 'completo', manifestacao: body.tipo });
      }
      manifestacoes.set(chaveIdem, { hash, resposta });
      responder(response, 201, resposta);
      return true;
    }
    responder(response, 405, problema(405, 'METODO_NAO_PERMITIDO', 'método não permitido'));
    return true;
  };

  const rotasModelo = (tenant: TenantSimulado, modelo: ModeloSimulado, method: string, resto: string, headers: Record<string, string>, body: unknown, rawBodyInvalid: boolean, request: IncomingMessage, response: ServerResponse): boolean => {
    if (resto === '/documentos' && method === 'POST') {
      if (rawBodyInvalid) throw new Recusa(422, 'PEDIDO_INVALIDO', 'JSON inválido');
      emitir(tenant, modelo, headers, body, request, response);
      return true;
    }
    if (resto === '/inutilizacoes' && method === 'POST') {
      if (!modelo.inutilizacao) throw new Recusa(422, 'EVENTO_INEXISTENTE_NO_MODELO', `inutilização não existe no modelo ${modelo.rota} (ONB-042)`);
      if (!ehObjeto(body) || typeof body.serie !== 'string' || !Number.isSafeInteger(body.numero_inicial) || !Number.isSafeInteger(body.numero_final)
        || (body.numero_final as number) < (body.numero_inicial as number) || typeof body.justificativa !== 'string' || body.justificativa.length < 15 || body.justificativa.length > 255) {
        throw new Recusa(422, 'PEDIDO_INVALIDO', 'serie, numero_inicial, numero_final e justificativa (15 a 255) obrigatórios');
      }
      const chave = `${tenant.id}|${modelo.rota}|${String(body.idempotencia ?? '')}`;
      const hash = hashCanonico(body);
      const anterior = inutilizacoes.get(chave);
      if (anterior) {
        if (anterior.hash !== hash) throw new Recusa(409, 'IDEMPOTENCIA_CONFLITO', 'inutilização repetida com outro corpo');
        responder(response, 200, anterior.resposta);
        return true;
      }
      const resposta = { estado: 'registrado', prova: { cStat: '102', xMotivo: 'Inutilizacao de numero homologado (SINTETICO)', nProt: protocoloSintetico(15), dhRecbto: isoBrasilia(opcoes.agora()), tpAmb: '2' } };
      inutilizacoes.set(chave, { hash, resposta });
      responder(response, 201, resposta);
      return true;
    }
    const serie = /^\/series\/(\d{1,3})$/u.exec(resto);
    if (serie && method === 'GET') {
      const numero = Number(serie[1]);
      const chave = chaveSerie(tenant, modelo.rota, numero);
      const proximo = numeracao.get(chave) ?? 1;
      responder(response, 200, { serie: String(numero), proximo_numero: proximo, reservados: Array.from({ length: proximo - 1 }, (_, index) => index + 1), lacunas: lacunas.get(chave) ?? [] });
      return true;
    }
    if (resto === '/status-servico' && method === 'GET') {
      responder(response, 200, { modelo: modelo.rota, status: 'em_operacao', autoridade: 'simulador', ambiente: 'simulacao' });
      return true;
    }
    const match = /^\/documentos\/([^/]+)(\/reconsultar|\/xml|\/pdf|\/eventos|\/eventos\/([a-z_]+)\/(\d{1,3})\/xml)?$/u.exec(resto);
    if (!match) return false;
    const [, referencia, acao, tipoEvento, seqEvento] = match;
    if (!referenciaValida(referencia)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'referencia fora do formato');
    const doc = documentos.get(chaveDoc(tenant, modelo.rota, referencia));
    if (!doc) throw new Recusa(404, 'DOCUMENTO_NAO_ENCONTRADO', 'documento não encontrado para esta referência');
    if (!acao && method === 'GET') {
      responder(response, 200, saida(doc));
      return true;
    }
    if (acao === '/reconsultar' && method === 'POST') {
      reconsultar(doc);
      responder(response, 200, saida(doc));
      return true;
    }
    if (acao === '/xml' && method === 'GET') {
      if (!ESTADOS_COM_XML.has(doc.estado) || !doc.xml) throw new Recusa(409, 'DOCUMENTO_SEM_XML_AUTORIZADO', `documento ${doc.estado} não tem XML autorizado`);
      enviarXml(response, doc.xml);
      return true;
    }
    if (acao === '/pdf' && method === 'GET') {
      if (!ESTADOS_COM_XML.has(doc.estado)) throw new Recusa(409, 'DOCUMENTO_SEM_XML_AUTORIZADO', `documento ${doc.estado} não tem representação`);
      const pdf = pdfSintetico([
        'SIMULAÇÃO — SEM VALOR FISCAL',
        `${doc.modelo.representacao} SINTETICO gerado pelo simulador do DZ23 (SIMULADOR-DZ23)`,
        `Chave/verificacao: ${doc.chave ?? doc.codigoVerificacao ?? ''}`,
        `Numero: ${doc.numero}   Situacao: ${doc.estado}`,
      ]);
      responder(response, 200, pdf, { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${doc.modelo.rota}-${doc.referencia}.pdf"` });
      return true;
    }
    if (acao === '/eventos' && method === 'POST') {
      evento(doc, headers, body, response);
      return true;
    }
    if (acao === '/eventos' && method === 'GET') {
      // FIX-O18 (R3): cada item diz o `estado` (registrado, com a prova; rejeitado, com a `rejeicao`), como o DZ23 lê.
      responder(response, 200, { eventos: [
        // FIX-O21 (V1): cada item traz a chave do evento que o cliente mandou (`idempotencia`; pedido ONB-T30), para o DZ23 casar a
        // recusa com o pedido de cancelamento atual.
        ...doc.eventosRecusados.map((item) => ({ tipo: item.tipo, nSeqEvento: item.seq, idempotencia: item.idempotencia, estado: 'rejeitado', rejeicao: item.rejeicao })),
        ...doc.eventos.map((item) => ({ tipo: item.tipo, nSeqEvento: item.seq, idempotencia: item.idempotencia, estado: 'registrado', prova: item.prova })),
      ] });
      return true;
    }
    if (tipoEvento && seqEvento && method === 'GET') {
      const achado = doc.eventos.find((item) => item.tipo === tipoEvento && item.seq === Number(seqEvento));
      if (!achado) throw new Recusa(404, 'DOCUMENTO_NAO_ENCONTRADO', 'evento não encontrado');
      enviarXml(response, achado.xml);
      return true;
    }
    responder(response, 405, problema(405, 'METODO_NAO_PERMITIDO', 'método não permitido'));
    return true;
  };

  return {
    handle: ({ tenant, method, path, url, headers, body, rawBodyInvalid, request, response }) => {
      try {
        if (path === '/v2/capacidades' && method === 'GET') {
          responder(response, 200, {
            modelos: [
              ...MODELOS_SIMULADOS.map((modelo) => ({
                modelo: modelo.rota, motor: true, emitir: true, eventos: eventosDoModelo(modelo.rota),
                inutilizacao: { disponivel: modelo.inutilizacao, ate: null }, recebidos: modelo.recebidos, contingencia: modelo.contingencia, pdf: true,
                leiaute: modelo.leiaute, finalidades: [...(modelo.finalidades ?? [])],
                // F4-M9 (ONB-181): o papel credenciado da DC-e, só quando o tenant tem (sem a lista = não informado).
                ...(modelo.tipo === 'dce' && tenant.dcePapeis ? { papeis: [...tenant.dcePapeis] } : {}),
              })),
              ...MODELOS_SEM_MOTOR.map((modelo) => ({ modelo, motor: false })),
            ],
            // F4-FIX-O15 (ONB-T29): RNTRC do transportador no cofre, por CNPJ do estabelecimento — só sim/não, nunca o número;
            // sem nenhum declarado, o campo não vem (o DZ23 trata como não configurado).
            ...(tenant.rntrcConfigurado.size > 0
              ? { transportador: { rntrcConfigurado: Object.fromEntries([...tenant.rntrcConfigurado].map((cnpj) => [cnpj, true])) } } : {}),
          });
          return true;
        }
        if (path.startsWith('/v2/recebidos')) return rotasRecebidos(tenant, method, path, url, headers, body, response);
        const match = /^\/v2\/([a-z0-9-]+)(\/.*)$/u.exec(path);
        if (!match) return false;
        const [, rota, resto] = match as unknown as [string, string, string];
        if (MODELOS_SEM_MOTOR.includes(rota)) throw new Recusa(501, 'MODELO_SEM_MOTOR', `o modelo ${rota} está previsto mas ainda não tem motor (ONB-210)`);
        const modelo = modeloPorRota(rota);
        if (!modelo) return false;
        return rotasModelo(tenant, modelo, method, resto, headers, body, rawBodyInvalid, request, response);
      } catch (erro) {
        if (erro instanceof Recusa) {
          recusar(response, erro);
          return true;
        }
        throw erro;
      }
    },
  };
}
