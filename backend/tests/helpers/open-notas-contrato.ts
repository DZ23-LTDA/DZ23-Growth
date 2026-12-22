/**
 * R27-B0: apoio dos testes que falam com o `open_notas_br` no formato PUBLICADO por ele. O envelope do DZ23 (tags do leiaute) vira o corpo
 * público pelo código do produto (`paraContrato`); as respostas montadas à mão nos testes antigos viram a forma do contrato aqui.
 * Dados SINTETICOS.
 */
import { paraContrato, type DadosDoEmissor } from '../../api/src/fiscal/providers/open-notas/v2/contrato/index.js';
import { OPEN_NOTAS_V2_ROUTE } from '../../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { conferir, conferirContrato } from '../../scripts/simuladores/open-notas/envelope.js';
import { modeloPorRota } from '../../scripts/simuladores/open-notas/modelos/index.js';

import type { DocumentKind } from '../../api/src/fiscal/providers/index.js';
import type { OpenNotasV2Body } from '../../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre

/** RNTRC SINTETICO do cadastro do estabelecimento (o roteador o põe na credencial da chamada). */
export const RNTRC_SINTETICO = '12345678';

/** Configuração fiscal SINTETICA da empresa no emissor (`GET /v1/me/config-fiscal`): serviço 010701, ISS de 2 %. */
export function configFiscal(municipio: string, simples: boolean): NonNullable<DadosDoEmissor['configFiscal']> {
  return [{ municipio_ibge: municipio, codigo_tributacao_nacional: '010701', aliquota_iss: '0.0200', simples_nacional: simples, regime_tributario: simples ? 1 : 0 }];
}

/** Envelope do DZ23 → corpo do contrato, pelo código do produto. */
export function corpoPublico(envelope: unknown, tipo: DocumentKind, dados: DadosDoEmissor = {}): Json {
  return paraContrato(envelope as OpenNotasV2Body, tipo, { rntrc: RNTRC_SINTETICO, ...dados }).corpo as Json;
}

/** O que o simulador faz com um corpo público: contrato publicado e, depois, as regras do leiaute do modelo. Lança como ele recusa. */
export function simuladorConfere(corpo: Json, tipo: DocumentKind): void {
  const rota = OPEN_NOTAS_V2_ROUTE[tipo];
  conferirContrato('POST', `/v2/${rota}/documentos`, corpo);
  conferir(corpo, modeloPorRota(rota)!.conferencias);
}

/** Cópia do corpo sem o campo do caminho (`itens.0.uCom`). */
export function semCampo(corpo: Json, caminho: string): Json {
  const copia = structuredClone(corpo);
  const partes = caminho.split('.');
  let no: Json = copia;
  for (const parte of partes.slice(0, -1)) no = no[parte] as Json;
  if (!(partes.at(-1)! in no)) throw new Error(`o corpo não tem ${caminho}`);
  delete no[partes.at(-1)!];
  return copia;
}

/**
 * R27-B0: o que o emissor exige e o DZ23 ainda não guarda — coordenada da unidade, banco e agência da fatura e histórico de consumo. Sem eles a
 * NFGas é recusada (teste próprio); com eles, o resto do documento do DZ23 é aceito.
 */
export function nfgasCompleta(documento: unknown): Json {
  const copia = structuredClone(documento) as Json;
  Object.assign(copia.documento.instalacao, { latGPS: '-23.550520', longGPS: '-46.633308' });
  Object.assign(copia.documento.gFat, { codBanco: '001', codAgencia: '1234' });
  copia.documento.gAgencia = { nomeAgenciaAtend: 'Agencia SINTETICA', gHistCons: [{ xHistorico: 'Consumo em m3', gCons: [{ CompetFat: '202610', uMed: '1', qtdDias: '30', consumo_dec: '48.0000', vFat_cents: 24_960 }], medMensal_dec: '48.0000' }] };
  return copia;
}

/** Evento como o contrato o publica (`EventoOut`): `sequencia` e `prova_evento`; o documento não vem junto. */
export function eventoPublico(item: Json): Json {
  const { nSeqEvento, prova, documento: _documento, ...resto } = item;
  return { ja_existia: false, rejeicao: null, ...resto, sequencia: nSeqEvento === undefined ? null : Number(nSeqEvento), prova_evento: prova ?? null };
}

/** JUNCAO-R27-W1: manda o simulador buscar as notas recebidas (NF-e), como o cliente do DZ23 faz; sem isto a lista vem vazia, igual ao emissor. */
export async function buscarRecebidas(url: string, apiKey: string): Promise<void> {
  const resposta = await fetch(`${url}/v2/recebidos/sincronizar`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey }, body: JSON.stringify({ modelo: 'nfe' }) });
  if (resposta.status !== 200) throw new Error(`busca das recebidas no simulador: ${resposta.status}`);
}
