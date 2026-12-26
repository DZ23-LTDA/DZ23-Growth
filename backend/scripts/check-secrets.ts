import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { CREDENTIAL_PATTERNS } from '../api/src/core/sensitive-text.js';

/**
 * Varredura de segredos versionados. Olha todo arquivo de texto do repositório (o que o git versiona
 * ou versionaria) e recusa arquivo de chave, certificado, `.env` real e cópia de banco. O achado traz
 * arquivo, linha e regra, nunca o valor.
 *
 * `--historico`: as linhas acrescentadas em todos os commits do ramo atual.
 */

type Finding = {
  file: string;
  line: number;
  rule: string;
  message: string;
};

const ignoredPathParts = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.git',
]);

const ignoredFiles = new Set([
  'package-lock.json',
]);

const binaryFilePattern = /\.(?:png|jpe?g|gif|webp|avif|ico|icns|woff2?|ttf|otf|eot|pdf|zip|gz|br|7z|tar|mp3|mp4|webm|wasm|xlsx?|docx?|exe|dll|node)$/iu;
const forbiddenFilePattern = /(?:(?:^|\/)\.env(?:\.[^/]+)?|\.(?:pem|key|pfx|p12|jks|keystore|dump|sql\.gz))$/iu;
const exampleFilePattern = /\.example$/iu;

const sensitiveKeyPattern = /(SECRET|PASSWORD|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|JWT)/iu;
const nonSecretJwtConfigKeys = new Set([
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'JWT_ALLOWED_ALGORITHMS',
  'JWT_CLOCK_TOLERANCE_SECONDS',
]);
const EXAMPLE_WORDS = String.raw`placeholder|replace-with|example|exemplo|dummy|test|fake|sint[eé]tic|simula|fict[ií]ci|localhost|<owner>|<repo>`;
const placeholderPattern = new RegExp(EXAMPLE_WORDS, 'iu');
/** Palavra de exemplo que abre o valor ("placeholder-senha", "test_token"). No meio de um valor sorteado ela não vale. */
const placeholderPrefixPattern = new RegExp(String.raw`^(?:${EXAMPLE_WORDS})(?:[a-z]*[-_.:/ ]|[a-z]*$)`, 'iu');
/** $VAR, $(comando) e <descrição>: o valor vem de fora do arquivo. */
const referencePattern = /^(?:\$[A-Za-z_({]|\$$|<[^>]*>$|\{\{)|\$\{/u;
const tokenPrefixPattern = /^(?:(?:sk|rk)_(?:test|live)_|APP_USR-\d+-\d+-|\$?[a-z]{2,6}[_.-])/iu;
/** Chave publicável: feita para ir no navegador. Só com o ambiente no nome; `pk_` sozinho não diz que é pública. */
const publishableKeyPattern = /^pk_(?:test|live)_/u;
const privateKeyPattern = /-----BEGIN [A-Z ]*PRIVATE KEY-----/u;
const assignmentPattern = /^\s*(?:export\s+)?([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|JWT)[A-Z0-9_]*)\s*=\s*['"]?([^'"\s#]+)['"]?/u;
/** Campo de segredo em qualquer caixa (código, JSON, YAML, .ini), com o valor entre aspas ou solto. Escolha (`x ? 'password' : y`) não é campo. */
const fieldPattern = /(?<!\?\s{0,3}["'])(secret|password|passwd|\bpwd|senha|credential|credencial|token|api[_-]?key|access[_-]?key|private[_-]?key)([\w-]{0,40})["']?\s{0,5}[:=]\s{0,5}(?:(["'`])([^"'`\s]{8,})\3|([^\s"'`,;&(){}<>[\]|]{8,})(?![([]))/giu;
/** `tokenHash`, `secret_name`: o campo fala do segredo, não o guarda. `secret_key` guarda. */
const aboutSecretPattern = /^[_-]?(?:hash|digest|fingerprint|prefix|id|name|file|path|url|type|version|label|field|pattern|rule)(?![a-z])/iu;
/** Campo de senha, sem nada depois do nome: aqui até a senha feita só de palavras conta. */
const passwordWordPattern = /^(?:password|passwd|pwd|senha)$/iu;
/** Senha de teste é fictícia por regra e quase sempre feita de palavras; a sorteada é acusada também lá. */
const testFilePattern = /(?:(?:^|\/)(?:tests?|e2e)\/.*|\.(?:test|spec)\.\w+)$/isu;
/** Onde o valor sem aspas é texto, e não o nome de uma variável do código. */
const configFilePattern = /(?:\.(?:ya?ml|ini|conf|cnf|toml|properties)|(?:^|\/)\.env.*)$/isu;
const authorizationPattern = /\b(?:Bearer|Basic)\s{1,5}([A-Za-z0-9._~+/=-]{16,})/giu;
const urlPasswordPattern = /:\/\/[^:/\s"'`]{1,100}:([^@/\s"'`]{1,200})@/u;
/** Senha de endereço que só existe em teste e em texto de ajuda. */
const exampleUrlPasswords = new Set(['p', 'pass', 'password', 'senha', 'naoimprima']);
/** Valores fictícios que precisam parecer reais, de teste e de exemplo (SHA-256, 16 primeiros). */
const acceptedFixtures = new Set([
  '5f9ae612130bcfde', '6fb7794a1db8f0bb', '0c644cdf7255c3de', '27972ba1e698c22c', '549c9390539efcfa', '5caae34c9a603420', '955ba83e7aca7a4c', 'dc8551e6c93b0216', 'e1866736ade16766',
  'e7ca59aa5568b23d', '2f5a6c9aa82cf562', 'c78dad257686de7a',
]);
/** Peneira barata antes das regras: quase nenhuma linha tem um trecho corrido deste tamanho ou o nome de um campo de segredo. */
const longRunPattern = /[\w$:=./+~-]{16}/;
const secretWordPattern = /secret|passw|pwd|senha|creden|token|key|bearer|basic/i;

export function shouldIgnorePath(path: string): boolean {
  const parts = path.split(/[\\/]+/u);
  return parts.some((part) => ignoredPathParts.has(part)) || ignoredFiles.has(parts.at(-1) ?? '');
}

export function shouldScanFile(path: string): boolean {
  return !shouldIgnorePath(path) && !binaryFilePattern.test(path);
}

async function walk(root: string, folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = resolve(folder, entry.name);
    if (shouldIgnorePath(relative(root, path))) return [];
    if (entry.isDirectory()) return walk(root, path);
    return entry.isFile() ? [relative(root, path).replace(/\\/gu, '/')] : [];
  }));
  return files.flat();
}

/** O que o git versiona mais o que ele versionaria; fora de um repositório, tudo o que está na pasta. */
async function listFiles(root: string): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)('git', ['ls-files', '-coz', '--exclude-standard'], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    return [...new Set(stdout.split('\0').filter((path) => path !== '' && !shouldIgnorePath(path)))];
  } catch {
    return walk(root, root);
  }
}

export function isAllowedPlaceholder(value: string): boolean {
  if (isExampleValue(value) || value.includes('…')) return true;
  // Sequência do teclado ou do alfabeto faz o exemplo só quando o resto do valor não é sorteado.
  const rest = value.replace(/a?bcdefgh[i-z]*|0123456789abcdef/giu, '');
  return rest !== value && !looksRandom(rest);
}

function isExampleValue(value: string): boolean {
  return placeholderPrefixPattern.test(value) || (placeholderPattern.test(value) && !looksRandom(value)) || referencePattern.test(value)
    || acceptedFixtures.has(createHash('sha256').update(value).digest('hex').slice(0, 16));
}

/**
 * Valor sorteado ou só palavras? Sorteado troca letra e número toda hora ou se parte em pedaços curtos;
 * nome de campo, classe de CSS e endereço de página são palavras inteiras com um ou outro número.
 */
function looksRandom(value: string): boolean {
  // O nome do produto tem número e abre muitos valores de exemplo: não conta.
  const text = value.replace(/dz23/giu, '');
  if (/^\d{4}-\d{2}-\d{2}T/u.test(text)) return false;
  const compact = text.replace(/[^A-Za-z0-9]/gu, '');
  if (!/[A-Za-z]/u.test(compact)) return false;
  const changes = [...text.matchAll(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/gu)].length;
  const pieces = text.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/gu) ?? [];
  return changes >= 3 || compact.length / pieces.length < 2.2;
}

/** Corpo do token, sem o prefixo do provedor (sk_test_ não faz dele um exemplo). Sequência de letras com prefixo de provedor é acusada. */
function isFakeToken(value: string): boolean {
  if (publishableKeyPattern.test(value)) return true;
  const body = value.replace(tokenPrefixPattern, '');
  const words = /[_-]/u.test(body) && !looksRandom(body);
  return words || isExampleValue(body) || !/\d/u.test(body) || !/[a-z]/iu.test(body) || body.startsWith('12345678');
}

/** Valor de um campo de segredo que parece mesmo um segredo. */
function isLiteralSecret(value: string, minimum = 12): boolean {
  return value.length >= minimum && looksRandom(value) && !isAllowedPlaceholder(value);
}

function hasLiteralSecret(file: string, line: string): boolean {
  return [...line.matchAll(fieldPattern)].some(([, word = '', rest = '', , quoted, bare]) => {
    if (aboutSecretPattern.test(rest)) return false;
    const value = quoted ?? bare ?? '';
    if (rest !== '' || !passwordWordPattern.test(word)) return isLiteralSecret(value);
    return isLiteralSecret(value, 8) || (isPasswordText(file, quoted, bare) && !isAllowedPlaceholder(value));
  }) || [...line.matchAll(authorizationPattern)].some(([, value = '']) => isLiteralSecret(value));
}

/** Senha de palavras ("cavalo-bateria"): texto entre aspas, ou solto em arquivo de configuração. */
function isPasswordText(file: string, quoted: string | undefined, bare: string | undefined): boolean {
  return !testFilePattern.test(file) && /[a-z]/iu.test(quoted ?? (configFilePattern.test(file) ? bare ?? '' : ''));
}
function inspectCredentials(file: string, line: string, lineNumber: number): Finding[] {
  const findings: Finding[] = [];
  if (line.includes('-----BEGIN') && privateKeyPattern.test(line)) {
    findings.push({ file, line: lineNumber, rule: 'private-key', message: 'Private keys must never be versioned.' });
  }
  if (!line.includes('eyJ') && !longRunPattern.test(line)) return findings;
  for (const rule of ['jwt-token', 'known-token']) {
    const found = CREDENTIAL_PATTERNS
      .filter((item) => item.rule === rule)
      .some(({ pattern }) => [...line.matchAll(pattern)].some(([value]) => !(rule === 'known-token' ? isFakeToken(value) : isAllowedPlaceholder(value))));
    if (found) {
      findings.push({
        file,
        line: lineNumber,
        rule,
        message: rule === 'jwt-token' ? 'JWT-like tokens must never be hardcoded.' : 'API tokens must never be hardcoded.',
      });
    }
  }
  return findings;
}

export function inspectLine(file: string, line: string, index: number): Finding[] {
  const lineNumber = index + 1;
  const findings = inspectCredentials(file, line, lineNumber);

  const [, key, value] = assignmentPattern.exec(line) ?? [];
  if (
    key
    && value
    && sensitiveKeyPattern.test(key)
    && !nonSecretJwtConfigKeys.has(key)
    // ..._FILE guarda o caminho do segredo, não o segredo.
    && !key.endsWith('_FILE')
    && !isAllowedPlaceholder(value)
  ) {
    findings.push({
      file,
      line: lineNumber,
      rule: 'sensitive-assignment',
      message: `${key} must use a placeholder in versioned files.`,
    });
  } else if (secretWordPattern.test(line) && hasLiteralSecret(file, line)) {
    findings.push({
      file,
      line: lineNumber,
      rule: 'sensitive-assignment',
      message: 'Sensitive fields must use a placeholder in versioned files.',
    });
  }

  const urlPassword = line.includes('://') ? urlPasswordPattern.exec(line) : null;
  if (urlPassword?.[1] && !exampleUrlPasswords.has(urlPassword[1]) && !isAllowedPlaceholder(urlPassword[1])) {
    findings.push({
      file,
      line: lineNumber,
      rule: 'url-password',
      message: 'URLs with embedded passwords must use placeholder values in versioned files.',
    });
  }

  return findings;
}

function inspectFileName(file: string): Finding[] {
  return forbiddenFilePattern.test(file) && !exampleFilePattern.test(file)
    ? [{ file, line: 0, rule: 'forbidden-file', message: 'Keys, certificates, real .env files and database dumps must never be versioned.' }]
    : [];
}

async function scanFile(root: string, file: string): Promise<Finding[]> {
  if (!shouldScanFile(file)) return [];
  let contents: string;
  try {
    contents = await readFile(resolve(root, file), 'utf8');
  } catch (error) {
    // Apagado na pasta, mas ainda no índice do git.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (contents.includes('\0')) return [];
  return contents.split(/\r?\n/u).flatMap((line, index) => inspectLine(file, line, index));
}

export async function scanForSecrets(root = resolve(process.cwd(), '..')): Promise<Finding[]> {
  const findings: Finding[] = [];
  const files = await listFiles(root);
  // Lê em grupos: o tempo é quase todo de disco.
  for (let start = 0; start < files.length; start += 64) {
    const group = await Promise.all(files.slice(start, start + 64).map(async (file) => [...inspectFileName(file), ...await scanFile(root, file)]));
    findings.push(...group.flat());
  }
  return findings;
}

/** Credencial em qualquer commit do ramo: quem clona o repositório recebe o histórico junto. */
export async function scanHistory(root = resolve(process.cwd(), '..')): Promise<Finding[]> {
  const git = spawn('git', ['log', '-p', '-U0', '--no-color', '--no-ext-diff', '--no-renames', '--format=commit %h', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  const finished = new Promise<number | null>((done, fail) => { git.once('close', done); git.once('error', fail); });
  const findings = new Map<string, Finding>();
  let commit = '';
  let file = '';
  for await (const line of createInterface({ input: git.stdout, crlfDelay: Number.POSITIVE_INFINITY })) {
    if (line.startsWith('commit ')) commit = line.slice(7);
    else if (line.startsWith('+++ ')) {
      file = line.slice(6);
      for (const finding of line.startsWith('+++ b/') ? inspectFileName(file) : []) findings.set(`${file}:${finding.rule}`, { ...finding, file: `${commit}:${file}` });
    } else if (line.startsWith('+') && shouldScanFile(file)) {
      for (const finding of inspectLine(file, line.slice(1), -1)) findings.set(`${file}:${finding.rule}`, { ...finding, file: `${commit}:${file}` });
    }
  }
  if (await finished !== 0) throw new Error('git log failed; history was not scanned.');
  return [...findings.values()];
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  const findings = process.argv.includes('--historico') ? await scanHistory() : await scanForSecrets();

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(`${finding.file}:${finding.line} [${finding.rule}] ${finding.message}`);
    }

    process.exit(1);
  }

  console.log('No versioned secrets detected.');
}
