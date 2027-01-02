/**
 * R27-B0: respostas do contrato publicado do `open_notas_br` → a forma que o DZ23 já lê (`status-mapping.ts`, `status-v2.ts`, telas e
 * arquivo fiscal). Só muda NOME e LUGAR do que o emissor disse; nada é inventado: o que ele não informa fica de fora e a conferência
 * de quem lê continua valendo (sem prova, a situação fica incerta).
 */
import { createHash } from 'node:crypto';

import type { DocumentKind, FiscalEnvironment, ModelCapabilities, ProviderEventKind } from '../../../fiscal-provider.port.js';
import { isRecord } from '../models/spec.js';
import { tipoDoEvento } from './index.js';
import type { Json } from './leitor.js';

/** Campos com valor (o contrato manda `null` no que não tem). */
export function semNulos(valor: unknown): Json {
  return isRecord(valor) ? Object.fromEntries(Object.entries(valor).filter(([, item]) => item !== null && item !== undefined)) : {};
}

/** A `idempotencia` do evento vai até 64 posições; chave maior do DZ23 vira um resumo fixo dela (o mesmo pedido dá a mesma chave). */
export function idempotenciaDoEvento(chave: string): string {
  return chave.length <= 64 ? chave : `dz23-${createHash('sha256').update(chave, 'utf8').digest('hex').slice(0, 59)}`;
}

const TIPO_NO_DZ23: Readonly<Record<string, ProviderEventKind>> = { cancelamento_comprovante: 'cancelamento_comprovante_entrega', gtv: 'informacoes_gtv' };

/**
 * Evento do contrato (`prova_evento`, `sequencia`) → a forma da linha do tempo do DZ23 (`prova`, `nSeqEvento`). `nao_registrado` (a
 * autoridade respondeu que não tem o evento) é recusa: a nota segue como estava e o pedido pode ser feito de novo.
 */
export function eventoDoContrato(item: Json): Json {
  const { prova_evento: provaEvento, sequencia, tipo, estado, rejeicao, ...resto } = item;
  const prova = semNulos(provaEvento);
  const naoRegistrado = estado === 'nao_registrado';
  return {
    ...resto, tipo: typeof tipo === 'string' ? TIPO_NO_DZ23[tipo] ?? tipo : tipo, estado: naoRegistrado ? 'rejeitado' : estado,
    ...(typeof sequencia === 'number' ? { nSeqEvento: sequencia } : {}), ...(Object.keys(prova).length > 0 ? { prova } : {}),
    ...(isRecord(rejeicao) ? { rejeicao } : naoRegistrado ? { rejeicao: { codigo: 'nao_registrado', mensagem: 'A autoridade não registrou o evento. O pedido pode ser feito de novo.' } } : {}),
  };
}

const EFEITO: Readonly<Record<string, (tipo: string) => boolean>> = {
  cancelado: (tipo) => tipo === 'cancelamento' || tipo === 'cancelamento_substituicao',
  encerrado: (tipo) => tipo === 'encerramento',
};

/** O documento cancelado ou encerrado precisa da prova do evento, que o contrato só traz na lista de eventos. */
export function faltaProvaDoEvento(documento: Json): boolean {
  return typeof documento.estado === 'string' && Object.hasOwn(EFEITO, documento.estado) && !isRecord(documento.prova_evento);
}

export function comProvaDoEvento(documento: Json, eventos: readonly Json[]): Json {
  const serve = EFEITO[String(documento.estado)]!;
  const prova = eventos.filter((item) => item.estado === 'registrado' && serve(String(item.tipo))).map((item) => item.prova).find(isRecord);
  return prova ? { ...documento, prova_evento: prova } : documento;
}

const ESTADO_DA_INUTILIZACAO: Readonly<Record<string, string>> = { homologada: 'registrado', rejeitada: 'rejeitado' };

/** Inutilização: `homologada` (cStat 102 ou 256 com protocolo) e `rejeitada` são o `registrado` e o `rejeitado` dos eventos do DZ23. */
export function inutilizacaoDoContrato(json: Json): Json {
  return { ...json, estado: ESTADO_DA_INUTILIZACAO[String(json.estado)] ?? json.estado, prova: semNulos(json.prova) };
}

const MAX_LACUNAS = 1_000;

/** Lacunas em faixas (`{ inicio, fim }`) → números soltos, como o DZ23 mostra e propõe inutilizar; a faixa original vai junto. */
export function serieDoContrato(json: Json): Json {
  const faixas = (Array.isArray(json.lacunas) ? json.lacunas : []).filter(isRecord);
  const numeros: number[] = [];
  for (const { inicio, fim } of faixas) {
    if (!Number.isSafeInteger(inicio) || !Number.isSafeInteger(fim)) continue;
    for (let numero = inicio as number; numero <= (fim as number) && numeros.length < MAX_LACUNAS; numero += 1) numeros.push(numero);
  }
  return { ...json, serie: String(json.serie), lacunas: numeros, lacunas_em_faixas: faixas };
}

/** Manifestação (`ManifestacaoRecebidoOut`) → evento com prova; o ambiente é o do documento recebido. */
export function manifestacaoDoContrato(json: Json): Json {
  const documento = isRecord(json.documento) ? json.documento : {};
  return {
    estado: 'registrado', ja_estava_registrada: json.ja_estava_registrada === true,
    prova: semNulos({
      tpEvento: json.tipo_evento, nSeqEvento: json.sequencia, nProt: json.protocolo, cStat: json.cstat, xMotivo: json.motivo, dhRegEvento: json.registrada_em, chave: json.chave,
      tpAmb: documento.ambiente === 'producao' ? '1' : documento.ambiente === 'homologacao' ? '2' : undefined,
    }),
  };
}

/** Item de `/v2/capacidades` → o que o DZ23 usa, sempre dentro do que o DZ23 sabe fazer (`contrato`). */
export function capacidadeDoContrato(item: Json, contrato: ModelCapabilities): ModelCapabilities {
  const eventos = (Array.isArray(item.eventos) ? item.eventos : []).filter(isRecord).filter((evento) => evento.implementado === true).map((evento) => evento.tipo);
  const servicos = isRecord(item.servicos) ? item.servicos : {};
  return {
    ...contrato, events: contrato.events.filter((evento) => evento === 'manifestacao' || eventos.includes(tipoDoEvento(evento))),
    voidNumbers: { available: contrato.voidNumbers.available && servicos.inutilizacao === true, until: null },
  };
}

/** UF do estabelecimento pela configuração fiscal do emissor; duas UFs diferentes = não dá para saber. */
export function ufDaConfiguracao(configs: ReadonlyArray<{ municipio_ibge?: unknown }>, ufPorCodigo: (codigo: string) => string | undefined): string | undefined {
  const ufs = new Set(configs.map((config) => (typeof config.municipio_ibge === 'string' ? ufPorCodigo(config.municipio_ibge.slice(0, 2)) : undefined)));
  return ufs.size === 1 ? [...ufs][0] : undefined;
}

/** `ambiente` das rotas de recebidos: só homologação e produção existem lá (a simulação do DZ23 lê a de homologação). */
export function ambienteDosRecebidos(ambiente: FiscalEnvironment): 'homologacao' | 'producao' {
  return ambiente === 'producao' ? 'producao' : 'homologacao';
}

/** Modelos cuja rota de reconsulta de evento existe no contrato. */
export function reconsultaEvento(modelo: DocumentKind): boolean {
  return modelo !== 'nfcom' && modelo !== 'nfgas';
}
