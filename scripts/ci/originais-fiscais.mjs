#!/usr/bin/env node
/**
 * Atos oficiais (leis, decreto, nota técnica) que a carga das regras fiscais confere por SHA-256, guardados num pacote
 * para o CI. A lista de fontes é a do projeto: `documentFile` + `source.documentSha256` de `backend/data/regras-fiscais/*.json`.
 *
 *   node scripts/ci/originais-fiscais.mjs extrair <pasta>     confere o pacote e extrai (é o que o CI roda)
 *   node scripts/ci/originais-fiscais.mjs conferir            só confere
 *   node scripts/ci/originais-fiscais.mjs montar <originais>  refaz o pacote e o .sha256 depois que a lista mudar
 *
 * `montar` lê os arquivos da pasta `referencia/tabelas-fiscais/originais` e recusa qualquer um com SHA-256 diferente do
 * declarado nas regras. O pacote e o `.sha256` entram no mesmo commit que a mudança nas regras.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REGRAS = 'backend/data/regras-fiscais';
export const PACOTE = '.github/ci/originais-fiscais.tgz';

const sha256 = (dados) => createHash('sha256').update(dados).digest('hex');

function caminhoSeguro(nome) {
  if (isAbsolute(nome) || /[\\:]/u.test(nome) || nome.split('/').some((parte) => parte === '' || parte === '.' || parte === '..')) {
    throw new Error(`caminho fora da pasta dos originais: ${nome}`);
  }
  return nome;
}

/** Caminho → SHA-256 de todo documento citado pelas regras do projeto. */
export function fontes(raiz = RAIZ) {
  const lista = new Map();
  for (const arquivo of readdirSync(join(raiz, REGRAS)).filter((nome) => nome.endsWith('.json'))) {
    for (const regra of JSON.parse(readFileSync(join(raiz, REGRAS, arquivo), 'utf8')).regras) {
      if (!regra.documentFile) continue;
      const nome = caminhoSeguro(regra.documentFile);
      if ((lista.get(nome) ?? regra.source.documentSha256) !== regra.source.documentSha256) throw new Error(`dois SHA-256 para o mesmo documento: ${nome}`);
      lista.set(nome, regra.source.documentSha256);
    }
  }
  return lista;
}

/** Entradas de um tar `ustar`: só arquivo comum, com caminho dentro da pasta. */
function lerTar(tar) {
  const entradas = new Map();
  for (let inicio = 0; inicio + 512 <= tar.length && tar[inicio] !== 0;) {
    const campo = (de, ate) => tar.toString('utf8', inicio + de, inicio + ate).split('\0')[0];
    const nome = caminhoSeguro(campo(0, 100));
    const tipo = campo(156, 157);
    if ((tipo !== '0' && tipo !== '') || campo(345, 500) !== '') throw new Error(`entrada que não é arquivo comum: ${nome}`);
    if (entradas.has(nome)) throw new Error(`documento repetido no pacote: ${nome}`);
    const tamanho = Number.parseInt(campo(124, 136).trim() || '0', 8);
    const dados = tar.subarray(inicio + 512, inicio + 512 + tamanho);
    if (!Number.isInteger(tamanho) || dados.length !== tamanho) throw new Error(`pacote cortado em ${nome}`);
    entradas.set(nome, dados);
    inicio += 512 + Math.ceil(tamanho / 512) * 512;
  }
  return entradas;
}

/** Confere o pacote (SHA-256 dele antes de abrir, depois cada documento contra a lista) e devolve caminho → conteúdo. */
export function conferir(pacote, shaDoPacote, lista) {
  if (sha256(pacote) !== shaDoPacote) throw new Error(`o SHA-256 do pacote não é o de ${PACOTE}.sha256`);
  const entradas = lerTar(gunzipSync(pacote));
  const faltam = [...lista].filter(([nome, sha]) => !entradas.has(nome) || sha256(entradas.get(nome)) !== sha).map(([nome]) => nome);
  const sobram = [...entradas.keys()].filter((nome) => !lista.has(nome));
  if (lista.size === 0 || faltam.length > 0 || sobram.length > 0) {
    throw new Error(`pacote diferente da lista de fontes; faltam ou mudaram: [${faltam.join(', ')}]; sobram: [${sobram.join(', ')}]`);
  }
  return entradas;
}

function conferirDoProjeto() {
  const declarado = readFileSync(join(RAIZ, `${PACOTE}.sha256`), 'utf8').trim().split(/\s+/u)[0];
  return conferir(readFileSync(join(RAIZ, PACOTE)), declarado, fontes());
}

export function gravar(entradas, pasta) {
  const base = resolve(pasta);
  for (const [nome, dados] of entradas) {
    const destino = resolve(base, caminhoSeguro(nome));
    if (!destino.startsWith(base + sep)) throw new Error(`caminho fora da pasta dos originais: ${nome}`);
    mkdirSync(dirname(destino), { recursive: true });
    writeFileSync(destino, dados);
  }
}

/** Tar `ustar` sem data, dono nem ordem variável: os mesmos documentos dão o mesmo pacote. */
export function empacotar(entradas) {
  const blocos = [];
  for (const [nome, dados] of [...entradas].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (Buffer.byteLength(nome) > 100) throw new Error(`nome longo demais para o pacote: ${nome}`);
    const cabecalho = Buffer.alloc(512);
    const escrever = (texto, posicao) => cabecalho.write(texto, posicao, 'utf8');
    escrever(nome, 0);
    for (const [texto, posicao] of [['0000644', 100], ['0000000', 108], ['0000000', 116], ['00000000000', 136], ['0', 156]]) escrever(texto, posicao);
    escrever(dados.length.toString(8).padStart(11, '0'), 124);
    escrever('ustar\u000000', 257);
    cabecalho.fill(' ', 148, 156);
    escrever(`${cabecalho.reduce((soma, byte) => soma + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    blocos.push(cabecalho, dados, Buffer.alloc((512 - (dados.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocos, Buffer.alloc(1024)]), { level: 9 });
}

function montar(originais) {
  const entradas = new Map([...fontes()].map(([nome, sha]) => {
    const dados = readFileSync(join(originais, nome));
    if (sha256(dados) !== sha) throw new Error(`o arquivo guardado não tem o SHA-256 declarado nas regras: ${nome}`);
    return [nome, dados];
  }));
  const pacote = empacotar(entradas);
  writeFileSync(join(RAIZ, PACOTE), pacote);
  writeFileSync(join(RAIZ, `${PACOTE}.sha256`), `${sha256(pacote)}  originais-fiscais.tgz\n`);
  return entradas;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [modo, pasta] = process.argv.slice(2);
  if (modo === 'montar' && pasta) console.log(`pacote refeito com ${montar(pasta).size} documentos`);
  else if (modo === 'extrair' && pasta) {
    const entradas = conferirDoProjeto();
    gravar(entradas, pasta);
    console.log(`${entradas.size} documentos conferidos e extraídos`);
  } else if (modo === 'conferir') console.log(`${conferirDoProjeto().size} documentos conferidos`);
  else {
    console.error('uso: originais-fiscais.mjs conferir | extrair <pasta> | montar <originais>');
    process.exit(2);
  }
}
