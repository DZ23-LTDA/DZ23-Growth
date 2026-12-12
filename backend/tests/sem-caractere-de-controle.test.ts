import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F4-FIX-O8 (item 11): nenhum arquivo-fonte guarda caractere de controle literal (byte 0x00–0x08, 0x0B, 0x0C ou
 * 0x0E–0x1F; TAB, LF e CR são permitidos). Um ESC (0x1B) perdido num comentário já trocou `emissao_notas` por lixo
 * invisível no editor. Lê os BYTES do arquivo (Buffer), sem depender de editor nem de decodificação.
 *
 * Quando um teste PRECISA do caractere (sanitização, por exemplo), escreva o escape (`\u001b`, `\u0000`): o texto do
 * escape é ASCII comum e passa aqui.
 *
 * Vigia `.ts`/`.tsx`/`.sql`/`.md` de `backend/api/src`, `backend/shared/src`, `backend/tests` e `src/` (front, na raiz
 * do repositório). Ignora `node_modules`, `dist` e `coverage`.
 */

const BACKEND_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(BACKEND_ROOT, '..');
const WATCHED_DIRECTORIES = [
  join(BACKEND_ROOT, 'api', 'src'),
  join(BACKEND_ROOT, 'shared', 'src'),
  join(BACKEND_ROOT, 'tests'),
  join(REPO_ROOT, 'src'),
] as const;
const SOURCE_EXTENSIONS = /\.(?:ts|tsx|sql|md)$/u;
const IGNORED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage']);

/** Byte de controle proibido: 0x00–0x08, 0x0B, 0x0C, 0x0E–0x1F (fora TAB 0x09, LF 0x0A e CR 0x0D). */
function isForbiddenControlByte(byte: number): boolean {
  return byte <= 0x08 || byte === 0x0b || byte === 0x0c || (byte >= 0x0e && byte <= 0x1f);
}

type Finding = { line: number; byte: number };

function scanBytes(bytes: Uint8Array): Finding[] {
  const findings: Finding[] = [];
  let line = 1;
  for (const byte of bytes) {
    if (byte === 0x0a) line += 1;
    else if (isForbiddenControlByte(byte)) findings.push({ line, byte });
  }
  return findings;
}

function listSources(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    if (IGNORED_DIRECTORIES.has(entry)) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...listSources(path));
    else if (SOURCE_EXTENSIONS.test(entry)) files.push(path);
  }
  return files.sort();
}

const hex = (byte: number) => `0x${byte.toString(16).toUpperCase().padStart(2, '0')}`;

/**
 * FIX-O9 (item 23): escape de crase do PowerShell comido na edição (crase + n vira QUEBRA DE LINHA de verdade, não byte de controle):
 * `/** `null` = ...` virou `/** ` + quebra + `ull = ...`. Assinatura: abertura de JSDoc seguida só de espaço até o fim da linha.
 */
function scanEatenEscape(text: string): number[] {
  return text.split('\n').flatMap((line, index) => (/\/\*\*[ \t]+\r?$/u.test(line) ? [index + 1] : []));
}

describe('detector de caractere de controle (autoteste com bytes SINTETICOS)', () => {
  it.each([0x00, 0x01, 0x08, 0x0b, 0x0c, 0x0e, 0x1b, 0x1f])('acusa o byte %d', (byte) => {
    expect(scanBytes(Uint8Array.from([0x61, 0x0a, 0x62, byte, 0x63]))).toEqual([{ line: 2, byte }]);
  });

  it('não acusa TAB, LF, CR, texto comum, acento (UTF-8) nem o escape escrito como texto', () => {
    expect(scanBytes(Uint8Array.from([0x09, 0x0a, 0x0d, 0x20, 0x7e]))).toEqual([]);
    expect(scanBytes(Buffer.from('emissão de notas — ação', 'utf8'))).toEqual([]);
    expect(scanBytes(Buffer.from(String.raw`const esc = '\u001b'; const nul = '\u0000';`, 'utf8'))).toEqual([]);
  });

  it('o ESC literal (o defeito real) é acusado na linha certa', () => {
    const source = Buffer.from(`// linha 1\n// emissao${String.fromCharCode(0x1b)}notas\n`, 'utf8');
    expect(scanBytes(source)).toEqual([{ line: 2, byte: 0x1b }]);
  });
});

describe('FIX-O9 (23): escape comido (crase + n que virou quebra de linha num comentário)', () => {
  it('acusa a abertura de JSDoc com espaço no fim da linha e não acusa a abertura normal', () => {
    expect(scanEatenEscape('/** \null = a autorização já existe. */')).toEqual([1]);
    expect(scanEatenEscape('/**\n * texto\n */\n/** linha única */')).toEqual([]);
  });

  it('nenhum arquivo-fonte tem a assinatura', () => {
    const findings: string[] = [];
    for (const directory of WATCHED_DIRECTORIES) {
      for (const file of listSources(directory)) {
        for (const line of scanEatenEscape(readFileSync(file, 'utf8'))) findings.push(`${relative(REPO_ROOT, file).replace(/\\/gu, '/')}:${line}`);
      }
    }
    expect(findings, 'reescreva o comentário (provável crase + n comida pelo PowerShell)').toEqual([]);
  });
});

describe('nenhum arquivo-fonte guarda caractere de controle literal', () => {
  it('backend/api/src, backend/shared/src, backend/tests e src/ (front) estão limpos', () => {
    const findings: string[] = [];
    for (const directory of WATCHED_DIRECTORIES) {
      for (const file of listSources(directory)) {
        for (const finding of scanBytes(readFileSync(file))) {
          findings.push(`${relative(REPO_ROOT, file).replace(/\\/gu, '/')}:${finding.line} ${hex(finding.byte)}`);
        }
      }
    }
    expect(findings, 'troque o byte de controle pelo texto certo ou pelo escape (\\u001b)').toEqual([]);
  });
});
