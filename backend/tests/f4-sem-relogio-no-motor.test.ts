import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F4-A6 (GOAL §10; ADR-0004 §2.1 e §2.8): o motor tributário nunca lê o relógio. Toda consulta recebe `factDate` e
 * `knownAt`; o "agora" só entra por relógio injetado e obrigatório, chamado pelo dono: `clock.now()`,
 * `this.clock.now()`, `this.now()`, `deps.now()` ou `dependencies.now()` (o padrão do repositório,
 * `now: () => Date = () => new Date()`, é recusado aqui: no motor o relógio não tem valor padrão).
 *
 * Vigia `backend/api/src/fiscal/{tax-rules,tax-engine,profile}` (vazias na A6: o teste passa e vigia a C1/C2/C3/C4).
 * Recusa, fora de comentário:
 * - em todas: `new Date(` (instante do relógio ou parse fora da função única de datas), `Date.now(`, `now()` que não
 *   seja método de um relógio injetado (inclui o `now()` do SQL), `businessToday()` sem argumentos (o padrão dele é
 *   `new Date()`), `CURRENT_DATE`, `CURRENT_TIMESTAMP`, `LOCALTIMESTAMP`, `LOCALTIME`, `statement_timestamp(`,
 *   `transaction_timestamp(` e `clock_timestamp(`;
 * - só em `tax-engine/` (ADR-0004 §2.8, "nenhum se ano ≥ 2027 no código"): `getFullYear`, `getUTCFullYear` e literal
 *   de ano 2020–2039.
 */

const BACKEND_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FISCAL_ROOT = join(BACKEND_ROOT, 'api', 'src', 'fiscal');
const WATCHED_DIRECTORIES = ['tax-rules', 'tax-engine', 'profile'] as const;
const SOURCE_EXTENSIONS = /\.(?:ts|mts|cts|js|mjs|cjs|sql)$/u;

type Finding = { rule: string; line: number; excerpt: string };

const CLOCK_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: 'new Date(', pattern: /\bnew\s+Date\s*\(/gu },
  { rule: 'Date.now(', pattern: /\bDate\s*\.\s*now\s*\(/gu },
  // `now(` que NÃO é método do relógio injetado: só `this.now(`, `deps.now(`, `dependencies.now(` e `<algo>clock.now(`.
  // Chamada solta `now()` é recusada (não dá para separar de `now()` do SQL dentro de texto): chame pelo dono.
  // (`Date.now(` tem regra própria e não conta duas vezes.)
  { rule: 'now()', pattern: /(?<!(?:\bthis|\bdeps|\bdependencies|clock|\bDate)\s*\.\s*)(?<![\w$])now\s*\(/giu },
  { rule: 'businessToday()', pattern: /\bbusinessToday\s*\(\s*\)/gu },
  { rule: 'CURRENT_DATE', pattern: /\bCURRENT_DATE\b/giu },
  { rule: 'CURRENT_TIMESTAMP', pattern: /\bCURRENT_TIMESTAMP\b/giu },
  { rule: 'LOCALTIMESTAMP', pattern: /\bLOCALTIMESTAMP\b/giu },
  { rule: 'LOCALTIME', pattern: /\bLOCALTIME\b/giu },
  { rule: 'statement_timestamp(', pattern: /\bstatement_timestamp\s*\(/giu },
  { rule: 'transaction_timestamp(', pattern: /\btransaction_timestamp\s*\(/giu },
  { rule: 'clock_timestamp(', pattern: /\bclock_timestamp\s*\(/giu },
];

const YEAR_RULES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: 'getFullYear', pattern: /\bget(?:UTC)?FullYear\b/gu },
  { rule: 'ano literal', pattern: /(?<![\w.$])20[2-3]\d(?![\w$])/gu },
];

/** Troca comentários (`//`, `/* *\/` e `--` do SQL) por espaços, mantendo as quebras de linha (número da linha certo). */
function stripComments(source: string, sql: boolean): string {
  let out = '';
  let index = 0;
  let quote: string | null = null;
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (quote) {
      out += char;
      if (char === '\\' && !sql) {
        out += next ?? '';
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    const lineComment = (char === '/' && next === '/' && !sql) || (char === '-' && next === '-' && sql);
    if (lineComment) {
      while (index < source.length && source[index] !== '\n') {
        out += ' ';
        index += 1;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(index, stop).replace(/[^\n]/gu, ' ');
      index = stop;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function scanSource(source: string, options: { sql: boolean; forbidYears: boolean }): Finding[] {
  const code = stripComments(source, options.sql);
  const rules = options.forbidYears ? [...CLOCK_RULES, ...YEAR_RULES] : CLOCK_RULES;
  const findings: Finding[] = [];
  for (const { rule, pattern } of rules) {
    for (const match of code.matchAll(pattern)) {
      const offset = match.index ?? 0;
      const line = code.slice(0, offset).split('\n').length;
      findings.push({ rule, line, excerpt: source.split('\n')[line - 1]!.trim().slice(0, 120) });
    }
  }
  return findings;
}

function listSources(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...listSources(path));
    else if (SOURCE_EXTENSIONS.test(entry)) files.push(path);
  }
  return files.sort();
}

describe('detector do relógio (autoteste com trechos SINTETICOS)', () => {
  const ts = (source: string, forbidYears = false) => scanSource(source, { sql: false, forbidYears }).map((f) => f.rule);
  const sql = (source: string) => scanSource(source, { sql: true, forbidYears: false }).map((f) => f.rule);

  it.each([
    ['const agora = new Date();', 'new Date('],
    ['const d = new Date(`${factDate}T00:00:00Z`);', 'new Date('],
    ['const t = Date.now();', 'Date.now('],
    ['const t = Date . now ();', 'Date.now('],
    ['const t = now();', 'now()'],
    ['const t = performance.now();', 'now()'],
    ['const t = this.timer.now();', 'now()'],
    ["const q = 'select pg_catalog.now()';", 'now()'],
    ['private readonly now: () => Date = () => new Date()', 'new Date('],
    ["await sql`select now()`;", 'now()'],
    ["const q = 'INSERT INTO r (recorded_at) VALUES (NOW())';", 'now()'],
    ['const hoje = businessToday();', 'businessToday()'],
    ["const q = 'select CURRENT_DATE';", 'CURRENT_DATE'],
    ["const q = 'select current_timestamp';", 'CURRENT_TIMESTAMP'],
    ["const q = 'select localtimestamp';", 'LOCALTIMESTAMP'],
    ["const q = 'select statement_timestamp()';", 'statement_timestamp('],
    ["const q = 'select transaction_timestamp()';", 'transaction_timestamp('],
    ["const q = 'select clock_timestamp()';", 'clock_timestamp('],
  ])('acusa %p', (source, rule) => {
    expect(ts(source)).toContain(rule);
  });

  it.each([
    ['const knownAt = clock.now();'],
    ['const knownAt = this.now();'],
    ['const knownAt = this.deps.now();'],
    ['const knownAt = dependencies.now();'],
    ['const knownAt = this.taxClock.now();'],
    ['const knownAt = this.clock.now();'],
    ['const knownAt = deps.clock.now();'],
    ['const knownAt = this.deps.clock . now();'],
    ['const hoje = businessToday(clock.now(), establishment.timeZone);'],
    ['// new Date() e Date.now() são proibidos aqui'],
    ['/* now() CURRENT_DATE */ const x = 1;'],
    ['const knownAtMs = input.knownAt.getTime();'],
    ['function snowfall() { return 1; }'],
    ['const nowValue = input.knownAt;'],
  ])('não acusa %p', (source) => {
    expect(ts(source)).toEqual([]);
  });

  it('comentário de SQL (`--`) não conta; código SQL conta', () => {
    expect(sql('-- now() é proibido\nselect 1;')).toEqual([]);
    expect(sql('select now();')).toEqual(['now()']);
    expect(sql("select 'a--b', now();")).toEqual(['now()']);
  });

  it('número da linha aponta o trecho certo', () => {
    const findings = scanSource('const a = 1;\n// Date.now()\nconst b = Date.now();\n', { sql: false, forbidYears: false });
    expect(findings).toEqual([{ rule: 'Date.now(', line: 3, excerpt: 'const b = Date.now();' }]);
  });

  it('em tax-engine também acusa ano no código (ADR-0004 §2.8)', () => {
    expect(ts('if (factDate >= "2027-01-01") return b;', true)).toContain('ano literal');
    expect(ts('if (year >= 2027) return b;', true)).toContain('ano literal');
    expect(ts('const y = d.getUTCFullYear();', true)).toContain('getFullYear');
    expect(ts('const y = d.getFullYear();', true)).toContain('getFullYear');
    expect(ts('// vigência de 2027 vem da regra', true)).toEqual([]);
    expect(ts('const ppm = 120270;', true)).toEqual([]);
    expect(ts('const PPM = 1_000_000;', true)).toEqual([]);
  });
});

/*
 * F4-FIX-O8 (item 9): `fiscal/origins/` (leitores da origem da nota: venda, PDV, contrato, pessoa, produto e o compositor)
 * também não lê o relógio para dados da nota — a vigência de tabela (ex.: o nome do país, `pais_bacen`) é a da DATA DO
 * FATO. Regras completas em todo arquivo; nos da emissão automática (`auto-issue.*`: consumidor do log contábil,
 * autorização e pendências), que carimbam o INSTANTE da gravação (`pg_catalog.now()` da linha, `this.now()` do repositório
 * em memória, conta com o relógio injetado), só as regras de DATA: `CURRENT_DATE`, `CURRENT_TIMESTAMP`, `LOCALTIME*`,
 * `*_timestamp(`, `Date.now(` e `businessToday()` sem argumento.
 */
const ORIGINS_ROOT = join(FISCAL_ROOT, 'origins');
const INSTANT_ONLY_RULES = new Set(['new Date(', 'now()']);
const FACT_DATE_RULES = CLOCK_RULES.filter(({ rule }) => !INSTANT_ONLY_RULES.has(rule));

function originsFindings(): string[] {
  const findings: string[] = [];
  for (const file of listSources(ORIGINS_ROOT)) {
    const bookkeeping = /(?:^|[\\/])auto-issue\.[^\\/]+$/u.test(file);
    const code = stripComments(readFileSync(file, 'utf8'), file.endsWith('.sql'));
    const source = readFileSync(file, 'utf8');
    for (const { rule, pattern } of bookkeeping ? FACT_DATE_RULES : CLOCK_RULES) {
      for (const match of code.matchAll(pattern)) {
        const line = code.slice(0, match.index ?? 0).split('\n').length;
        findings.push(`${relative(BACKEND_ROOT, file).replace(/\\/gu, '/')}:${line} [${rule}] ${source.split('\n')[line - 1]!.trim().slice(0, 120)}`);
      }
    }
  }
  return findings;
}

describe('F4-FIX-O8 item 9: nenhum relógio nos leitores da origem da nota (fiscal/origins)', () => {
  it('a pasta existe e tem arquivos (o vigia não passa vazio)', () => {
    expect(listSources(ORIGINS_ROOT).length).toBeGreaterThan(5);
  });

  it('backend/api/src/fiscal/origins não lê o relógio para dado da nota', () => {
    expect(originsFindings(), 'leia a vigência na data do fato (factDate); nada de CURRENT_DATE/now() do servidor').toEqual([]);
  });
});

describe('F4: nenhum relógio no motor tributário (tax-rules, tax-engine, profile)', () => {
  it.each(WATCHED_DIRECTORIES)('backend/api/src/fiscal/%s não lê o relógio', (directory) => {
    const findings: string[] = [];
    for (const file of listSources(join(FISCAL_ROOT, directory))) {
      const source = readFileSync(file, 'utf8');
      for (const finding of scanSource(source, { sql: file.endsWith('.sql'), forbidYears: directory === 'tax-engine' })) {
        findings.push(`${relative(BACKEND_ROOT, file).replace(/\\/gu, '/')}:${finding.line} [${finding.rule}] ${finding.excerpt}`);
      }
    }
    expect(findings, 'use o relógio injetado (clock.now()) e a data do fato (factDate); nada de relógio do servidor').toEqual([]);
  });
});
