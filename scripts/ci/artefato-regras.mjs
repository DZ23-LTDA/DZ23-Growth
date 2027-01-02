/**
 * O que pode sair de uma jornada em navegador (o repositório é público). No CI sobem, de `ci-falhas/`: um resumo em texto só
 * com campos montados aqui (nunca a mensagem do erro, o endereço ou o corpo) e a foto de tela sem nenhum campo nem assunto
 * de segredo. Mensagem, traço e relatório ficam na rodada local. A conferência antes do envio é a segunda barreira.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const PASTA = 'ci-falhas';

/** Nomes permitidos na pasta que sobe; qualquer outra coisa é apagada e reprova. */
export const PERMITIDO = /^[a-z0-9-]+\.(png|txt)$/u;

const CHAVE_SECRETA = /password|senha|secret|token|csc|openNotasKey|cookie/iu;
const OCULTO = '[oculto]';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PADROES = {
  'autorização': /\b(?:Bearer|Basic)\s+[\w.~+/=-]{8,}/iu,
  'token JWT': /\beyJ[\w-]{5,}\.[\w-]+\.[\w-]+/u,
  'campo secreto': /(?:password|senha|secret|token|cookie|authorization|csc|api[_-]?key)["']?\s*[:=]\s*\S+/iu,
  'senha em endereço': /:\/\/[^\s/:@]+:[^\s/@]+@/u,
  'e-mail': /[\w.+-]+@[\w-]+\.[\w.-]+/u,
  'sequência longa': /[A-Za-z0-9+_=-]{32,}/u,
};

const CONFERENCIAS = ['toBe', 'toBeAttached', 'toBeChecked', 'toBeDisabled', 'toBeEnabled', 'toBeFocused', 'toBeHidden', 'toBeVisible', 'toBeInViewport', 'toBeEditable', 'toBeEmpty', 'toBeNull', 'toBeTruthy', 'toBeFalsy', 'toBeUndefined', 'toBeDefined', 'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toBeCloseTo', 'toContain', 'toContainText', 'toContainEqual', 'toEqual', 'toStrictEqual', 'toHaveAttribute', 'toHaveClass', 'toHaveCount', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty', 'toHaveLength', 'toHaveProperty', 'toHaveRole', 'toHaveText', 'toHaveTitle', 'toHaveURL', 'toHaveValue', 'toHaveValues', 'toHaveAccessibleName', 'toHaveScreenshot', 'toMatch', 'toMatchObject', 'toThrow', 'toPass'];
const ACOES = ['locator.click', 'locator.fill', 'locator.check', 'locator.uncheck', 'locator.press', 'locator.hover', 'locator.selectOption', 'locator.setInputFiles', 'locator.waitFor', 'locator.scrollIntoViewIfNeeded', 'page.goto', 'page.reload', 'page.goBack', 'page.click', 'page.fill', 'page.evaluate', 'page.waitForURL', 'page.waitForResponse', 'page.waitForRequest', 'page.waitForEvent', 'page.waitForFunction', 'page.waitForSelector', 'keyboard.press', 'browserContext.newPage', 'apiRequestContext.get', 'apiRequestContext.post'];

/** Linha de resumo aceita, uma a uma. Só `teste` é texto livre (o título, escrito no código). */
const LINHAS = [
  /^arquivo: e2e\/[\w./-]+\.ts$/u,
  /^linha: \d+$/u,
  /^teste: .{1,300}$/u,
  /^passo: (sem nome|[\w.]+)$/u,
  /^tipo: (tempo esgotado|conferência|erro)$/u,
  /^local: (sem linha|e2e\/[\w./-]+\.ts:\d+:\d+)$/u,
  /^fotos: \d+$/u,
];

/** Guarda em `segredos` o valor de todo campo secreto (senhas, chaves, tokens SINTÉTICOS da execução). */
export function registrarSegredos(dados, segredos, secreto = false) {
  if (typeof dados === 'string') {
    if (secreto && dados.length >= 6) segredos.add(dados);
  } else if (dados !== null && typeof dados === 'object') {
    for (const [chave, valor] of Object.entries(dados)) registrarSegredos(valor, segredos, secreto || CHAVE_SECRETA.test(chave));
  }
  return dados;
}

/** Tipos de segredo encontrados no texto (vazio = pode sair). Nunca devolve o valor. */
export function achados(texto, segredos = []) {
  const tipos = [...segredos].some((segredo) => texto.includes(segredo)) ? ['segredo da execução'] : [];
  for (const [tipo, padrao] of Object.entries(PADROES)) if (padrao.test(texto)) tipos.push(tipo);
  return tipos;
}

function problemaDoResumo(texto, segredos) {
  const linhas = texto.split('\n').filter((linha) => linha !== '');
  if (linhas.some((linha) => !LINHAS.some((aceita) => aceita.test(linha)))) return 'linha que não é um campo do resumo';
  const livres = linhas.filter((linha) => linha.startsWith('teste: ')).join('\n');
  return [...new Set([...achados(livres, segredos), ...achados(texto, segredos).filter((tipo) => tipo === 'segredo da execução')])].join(', ');
}

/** Confere a pasta antes do envio: o que não é permitido ou tem segredo é apagado e volta na lista de problemas. */
export function conferirPasta(pasta, segredos = []) {
  if (!existsSync(pasta)) return [];
  const problemas = [];
  for (const nome of readdirSync(pasta)) {
    const caminho = join(pasta, nome);
    let motivo = '';
    if (!PERMITIDO.test(nome) || !statSync(caminho).isFile()) motivo = 'tipo de arquivo que não pode subir';
    else if ([...segredos].some((segredo) => nome.includes(emNome(segredo)))) motivo = 'segredo da execução no nome';
    else if (nome.endsWith('.png')) motivo = readFileSync(caminho).subarray(0, 8).equals(PNG) ? '' : 'não é uma imagem PNG';
    else motivo = problemaDoResumo(readFileSync(caminho, 'utf8'), segredos);
    if (motivo) {
      rmSync(caminho, { recursive: true, force: true });
      problemas.push(`${nome}: ${motivo}`);
    }
  }
  return problemas;
}

const emNome = (texto) => texto.normalize('NFD').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');

/**
 * Roda dentro da página (não usa nada de fora). Verdadeiro quando há campo de segredo, assunto de segredo escrito na tela
 * (senha, chave, código, recuperação), um segredo da execução ou um quadro que não dá para ler. Na dúvida, sem foto.
 */
export function telaComSegredo(segredos) {
  const assunto = /senha|password|passkey|chave|c[oó]digo|recupera|token|segredo|secret|\bcsc\b|\bpin\b|qr ?code/iu;
  if (document.querySelector('iframe, frame, object, embed')) return true;
  const textos = [document.body.innerText];
  const raizes = [document];
  for (const raiz of raizes) {
    for (const element of Array.from(raiz.querySelectorAll('*'))) {
      if (element.shadowRoot) raizes.push(element.shadowRoot);
      if (raiz !== document) textos.push(element.textContent ?? '');
      for (const nome of ['aria-label', 'title', 'alt', 'placeholder', 'name', 'id']) {
        const valor = element.getAttribute(nome);
        if (valor && /^(input|textarea|select|img|canvas|svg)$/iu.test(element.tagName)) textos.push(valor);
      }
      const tipo = element.getAttribute('type') ?? '';
      if (tipo.toLowerCase() === 'password' || /password|one-time-code/iu.test(element.getAttribute('autocomplete') ?? '')) return true;
      if (typeof element.value === 'string') textos.push(element.value);
    }
  }
  return textos.some((texto) => assunto.test(texto) || segredos.some((segredo) => texto.includes(segredo)));
}

async function fotografar(page, segredos) {
  try {
    const secreta = () => page.evaluate(telaComSegredo, [...segredos]);
    if (await secreta()) return null;
    const foto = await page.screenshot({ animations: 'disabled', timeout: 5_000 });
    // A tela pode ter mudado enquanto a foto era tirada.
    return (await secreta()) ? null : foto;
  } catch {
    // Sem conseguir ler a tela (página caindo), não há foto.
    return null;
  }
}

async function fotografarTodas(context, segredos, fotos) {
  for (const page of context.pages()) {
    const foto = await fotografar(page, segredos);
    if (foto) fotos.push(foto);
  }
}

const SEM_COR = /\u001b\[[0-9;]*m/gu;

/** Os campos de um erro, cada um tirado de uma lista fixa ou de um arquivo que existe no código. Nada da mensagem passa. */
function camposDoErro(erro, raiz) {
  const mensagem = String(erro.message ?? erro.value ?? '').replace(SEM_COR, '');
  const conferencia = [...mensagem.matchAll(/expect\([a-z]*\)(?:\.not)?\.(to[A-Za-z]+)\b/gu)].map((achado) => achado[1]).find((nome) => CONFERENCIAS.includes(nome));
  const acao = ACOES.find((nome) => new RegExp(`^(?:\\w*Error: )?${nome.replace('.', '\\.')}:`, 'u').test(mensagem));
  let local = 'sem linha';
  for (const linha of String(erro.stack ?? '').replace(SEM_COR, '').split('\n')) {
    const achado = /^\s+at .*?[\\/](e2e(?:[\\/][\w.-]+)+\.ts):(\d+):(\d+)\)?$/u.exec(linha);
    const arquivo = achado?.[1].replace(/\\/gu, '/');
    if (arquivo && existsSync(join(raiz, arquivo))) {
      local = `${arquivo}:${achado[2]}:${achado[3]}`;
      break;
    }
  }
  const tipo = /Timeout|Test timeout/u.test(mensagem.split('\n')[0]) ? 'tempo esgotado' : conferencia ? 'conferência' : 'erro';
  return `passo: ${conferencia ? `expect.${conferencia}` : (acao ?? 'sem nome')}\ntipo: ${tipo}\nlocal: ${local}`;
}

/** Grava o resumo e as fotos na pasta que o CI envia. */
export function guardarParaEnvio(testInfo, fotos, { segredos = [], raiz = process.cwd() } = {}) {
  const titulo = [testInfo.project.name, ...testInfo.titlePath.slice(1)].filter(Boolean).join(' › ').replace(/\s+/gu, ' ').slice(0, 300);
  const limpo = achados(titulo, segredos).length === 0;
  const marca = createHash('sha256').update([testInfo.project.name, ...testInfo.titlePath].join(' › ')).digest('hex').slice(0, 8);
  const nome = limpo ? `${emNome(titulo).slice(0, 80)}-${marca}` : marca;
  const resumo = [
    `arquivo: ${relative(raiz, resolve(testInfo.file)).replace(/\\/gu, '/')}`,
    `linha: ${testInfo.line}`,
    `teste: ${limpo ? titulo : OCULTO}`,
    ...testInfo.errors.map((erro) => camposDoErro(erro, raiz)),
    `fotos: ${fotos.length}`,
    '',
  ].join('\n');
  const pasta = join(raiz, PASTA);
  mkdirSync(pasta, { recursive: true });
  writeFileSync(join(pasta, `${nome}.txt`), resumo);
  fotos.forEach((foto, indice) => writeFileSync(join(pasta, `${nome}-${indice + 1}.png`), foto));
}

/**
 * O que acontece em volta de cada jornada. No CI, ao reprovar, fotografa as páginas que podem ser fotografadas (inclusive as
 * de quem fechou antes) e grava o resumo; fora do CI, guarda o traço de quem reprovou no meio.
 */
export async function rodarJornada({ browser, testInfo, ci, segredos, gravarAbertos, gravados, raiz }, use) {
  const fotos = [];
  const abrir = browser.newContext;
  if (ci) {
    browser.newContext = async (options) => {
      const context = await abrir.call(browser, options);
      const fechar = context.close;
      context.close = async (motivo) => {
        await fotografarTodas(context, segredos, fotos);
        await fechar.call(context, motivo);
      };
      return context;
    };
  }
  await use();
  browser.newContext = abrir;
  await gravarAbertos(testInfo);
  const reprovou = testInfo.errors.length > 0;
  if (ci && reprovou) {
    for (const context of browser.contexts()) await fotografarTodas(context, segredos, fotos);
    guardarParaEnvio(testInfo, fotos, { segredos: [...segredos], raiz });
  }
  descartarTracos(gravados.splice(0), { reprovou, ci, segredos });
  segredos.clear();
}

/** Lê todas as entradas de um .zip (formato do traço do Playwright) e diz se alguma contém `needle`. */
export function zipContains(path, needle) {
  const zip = readFileSync(path);
  const target = Buffer.from(needle, 'utf8');
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error(`zip inválido: ${path}`);
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    if (data.includes(target)) return true;
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return false;
}

/** Traço gravado à parte: fica só na rodada local, quando o teste reprovou e nenhum segredo conhecido está dentro. */
export function descartarTracos(paths, { reprovou, ci, segredos = [] }) {
  for (const path of paths) {
    let fica = false;
    try {
      fica = reprovou && !ci && ![...segredos].some((segredo) => zipContains(path, segredo));
    } finally {
      if (!fica) rmSync(path, { force: true });
    }
  }
}

/** Conferência do traço de uma jornada: se ela reprovar, o arquivo é apagado antes de o erro subir. */
export function conferirOuApagar(path, conferir) {
  try {
    return conferir();
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}
