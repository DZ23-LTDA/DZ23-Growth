import { inflateRawSync } from 'node:zlib';

import { falhar } from './b2-comum.js';

/*
 * F4-B2: leitor mínimo de planilha .xlsx (zip + XML), sem rede e sem dependência nova. Lê só o que as
 * tabelas oficiais da NF-e usam: abas, textos compartilhados, texto em linha, números e textos de fórmula.
 * O original é conferido pelo sha256 da K1 antes (lerOriginalConferido); mesmo assim há limites de
 * tamanho e de quantidade de entradas, e zip64 e entradas cifradas são recusados.
 */
export type LinhaXlsx = { numero: number; celulas: Record<string, string> };
export type AbaXlsx = { nome: string; linhas: LinhaXlsx[] };

const MAX_ENTRADAS = 500;
const MAX_ENTRADA_BYTES = 64 * 1024 * 1024;

function localizarFimDoDiretorio(bytes: Buffer): number {
  const limite = Math.max(0, bytes.length - 22 - 0xffff);
  for (let posicao = bytes.length - 22; posicao >= limite; posicao -= 1) {
    if (bytes.readUInt32LE(posicao) === 0x06054b50) return posicao;
  }
  return falhar('xlsx: não é um arquivo zip (fim do diretório central ausente).');
}

/** Entradas do zip (xlsx e ods), cada uma descompactada só quando pedida. */
export function lerEntradasDoZip(bytes: Buffer): Map<string, () => Buffer> {
  const fim = localizarFimDoDiretorio(bytes);
  const total = bytes.readUInt16LE(fim + 10);
  const tamanhoDiretorio = bytes.readUInt32LE(fim + 12);
  const inicioDiretorio = bytes.readUInt32LE(fim + 16);
  if (total === 0xffff || tamanhoDiretorio === 0xffffffff || inicioDiretorio === 0xffffffff) falhar('xlsx: zip64 não suportado.');
  if (total > MAX_ENTRADAS) falhar(`xlsx: entradas demais no zip (${total}).`);
  const entradas = new Map<string, () => Buffer>();
  let posicao = inicioDiretorio;
  for (let indice = 0; indice < total; indice += 1) {
    if (posicao + 46 > bytes.length || bytes.readUInt32LE(posicao) !== 0x02014b50) falhar('xlsx: diretório central do zip inválido.');
    const flags = bytes.readUInt16LE(posicao + 8);
    const metodo = bytes.readUInt16LE(posicao + 10);
    const tamanhoComprimido = bytes.readUInt32LE(posicao + 20);
    const tamanhoOriginal = bytes.readUInt32LE(posicao + 24);
    const tamanhoNome = bytes.readUInt16LE(posicao + 28);
    const tamanhoExtra = bytes.readUInt16LE(posicao + 30);
    const tamanhoComentario = bytes.readUInt16LE(posicao + 32);
    const deslocamentoLocal = bytes.readUInt32LE(posicao + 42);
    const nome = bytes.subarray(posicao + 46, posicao + 46 + tamanhoNome).toString('utf8');
    posicao += 46 + tamanhoNome + tamanhoExtra + tamanhoComentario;
    entradas.set(nome, () => {
      if ((flags & 1) !== 0) falhar(`xlsx: entrada cifrada (${nome}).`);
      if (tamanhoOriginal > MAX_ENTRADA_BYTES) falhar(`xlsx: entrada grande demais (${nome}).`);
      if (deslocamentoLocal + 30 > bytes.length || bytes.readUInt32LE(deslocamentoLocal) !== 0x04034b50) falhar(`xlsx: cabeçalho local inválido (${nome}).`);
      const inicio = deslocamentoLocal + 30 + bytes.readUInt16LE(deslocamentoLocal + 26) + bytes.readUInt16LE(deslocamentoLocal + 28);
      const dados = bytes.subarray(inicio, inicio + tamanhoComprimido);
      if (dados.length !== tamanhoComprimido) falhar(`xlsx: entrada truncada (${nome}).`);
      if (metodo === 0) return Buffer.from(dados);
      if (metodo !== 8) falhar(`xlsx: método de compressão ${metodo} não suportado (${nome}).`);
      const texto = inflateRawSync(dados, { maxOutputLength: MAX_ENTRADA_BYTES });
      if (texto.length !== tamanhoOriginal) falhar(`xlsx: tamanho descompactado diferente do declarado (${nome}).`);
      return texto;
    });
  }
  return entradas;
}

function desescaparXml(texto: string): string {
  return texto
    .replace(/&#x([0-9a-fA-F]+);/gu, (_todo, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_todo, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/_x([0-9A-Fa-f]{4})_/gu, (_todo, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&');
}

function atributo(marcador: string, nome: string): string | null {
  const achado = new RegExp(`\\b${nome}="([^"]*)"`, 'u').exec(marcador);
  return achado === null ? null : desescaparXml(achado[1]!);
}

function textoDe(bloco: string): string {
  const semFonetica = bloco.replace(/<rPh\b[\s\S]*?<\/rPh>/gu, '');
  let texto = '';
  for (const parte of semFonetica.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)) texto += parte[1]!;
  return desescaparXml(texto);
}

function textosCompartilhados(entradas: Map<string, () => Buffer>): string[] {
  const leitura = entradas.get('xl/sharedStrings.xml');
  if (leitura === undefined) return [];
  const xml = leitura().toString('utf8');
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu)].map((item) => textoDe(item[1]!));
}

function caminhoDaAba(alvo: string): string {
  return alvo.startsWith('/') ? alvo.slice(1) : `xl/${alvo}`;
}

function lerAba(xml: string, compartilhados: readonly string[], nome: string): LinhaXlsx[] {
  const linhas: LinhaXlsx[] = [];
  for (const linha of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/gu)) {
    const numero = Number(atributo(linha[1]!, 'r'));
    if (!Number.isSafeInteger(numero) || numero < 1) falhar(`xlsx (${nome}): linha sem número.`);
    const celulas: Record<string, string> = {};
    for (const celula of (linha[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
      const referencia = atributo(celula[1]!, 'r') ?? '';
      const coluna = /^([A-Z]+)\d+$/u.exec(referencia)?.[1];
      if (coluna === undefined) falhar(`xlsx (${nome}), linha ${numero}: célula sem referência.`);
      const corpo = celula[2] ?? '';
      const tipo = atributo(celula[1]!, 't');
      let valor: string | null = null;
      if (tipo === 'inlineStr') {
        valor = textoDe(/<is\b[^>]*>([\s\S]*?)<\/is>/u.exec(corpo)?.[1] ?? '');
      } else {
        const bruto = /<v\b[^>]*>([\s\S]*?)<\/v>/u.exec(corpo)?.[1];
        if (bruto !== undefined) {
          if (tipo === 's') {
            const texto = compartilhados[Number(bruto)];
            if (texto === undefined) falhar(`xlsx (${nome}), linha ${numero}: texto compartilhado ${bruto} inexistente.`);
            valor = texto;
          } else if (tipo === 'e') {
            falhar(`xlsx (${nome}), linha ${numero}: célula com erro de fórmula.`);
          } else {
            valor = desescaparXml(bruto);
          }
        }
      }
      if (valor !== null && valor !== '') celulas[coluna] = valor;
    }
    if (Object.keys(celulas).length > 0) linhas.push({ numero, celulas });
  }
  return linhas;
}

/** Todas as abas da planilha, na ordem do arquivo. Linhas sem nenhum valor são omitidas. */
export function lerXlsx(bytes: Uint8Array): AbaXlsx[] {
  const entradas = lerEntradasDoZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const pasta = entradas.get('xl/workbook.xml');
  const relacionamentos = entradas.get('xl/_rels/workbook.xml.rels');
  if (pasta === undefined || relacionamentos === undefined) return falhar('xlsx: workbook.xml ausente.');
  const alvos = new Map<string, string>();
  for (const rel of relacionamentos().toString('utf8').matchAll(/<Relationship\b[^>]*>/gu)) {
    const id = atributo(rel[0], 'Id');
    const alvo = atributo(rel[0], 'Target');
    if (id !== null && alvo !== null) alvos.set(id, alvo);
  }
  const compartilhados = textosCompartilhados(entradas);
  const abas: AbaXlsx[] = [];
  for (const aba of pasta().toString('utf8').matchAll(/<sheet\b[^>]*>/gu)) {
    const nome = atributo(aba[0], 'name');
    const id = /\br:id="([^"]*)"/u.exec(aba[0])?.[1];
    const alvo = id === undefined ? undefined : alvos.get(id);
    const leitura = alvo === undefined ? undefined : entradas.get(caminhoDaAba(alvo));
    if (nome === null || leitura === undefined) falhar('xlsx: aba sem arquivo correspondente.');
    abas.push({ nome, linhas: lerAba(leitura().toString('utf8'), compartilhados, nome) });
  }
  return abas;
}

/** Aba pelo nome exato; falha se não existir (a planilha oficial mudou de forma). */
export function abaPorNome(abas: readonly AbaXlsx[], nome: string): AbaXlsx {
  const aba = abas.find((candidata) => candidata.nome === nome);
  return aba ?? falhar(`xlsx: aba ${JSON.stringify(nome)} não encontrada (abas: ${abas.map((item) => item.nome).join(', ')}).`);
}
